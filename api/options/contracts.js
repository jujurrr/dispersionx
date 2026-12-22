// GET /api/options/contracts?symbols=SPY,AAPL,MSFT&expiry=20260821
// Résout, pour chaque symbole, un contrat d'option RÉELLEMENT LISTÉ :
//   • l'échéance listée la plus proche de `expiry` (idéalement identique — la
//     mensuelle standard existe pour toute action optionnable) ;
//   • le strike ATM réel (le plus proche du spot) coté à cette échéance.
// Source : surface ATM du site (échéances ≤ 200 j ; mêmes contrats listés qu'IBKR
// pour les options US). Sert à l'export IBKR What-If : on n'écrit dans le CSV que
// des contrats qui existent vraiment → plus de lignes rejetées par TWS.
//
// Réponse : { expiry, contracts: { SYM: { expiry:'YYYYMMDD', strike, spot } | null } }
// Un symbole absent (option non listée aux US, ex. SAP.DE) ou indisponible
// → null : le client retombe alors sur le strike standard.
export const config = { runtime: 'edge' };

import { allow, tooMany } from '../_lib/ratelimit.js';
import { cleanSymbols } from '../_lib/symbols.js';

import { fetchSurface } from '../_lib/market-data.js';

function exp8ToMs(e8) {
  const s = String(e8 || '');
  if (!/^\d{8}$/.test(s)) return NaN;
  return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
}

// Surface ATM → Map exp8 -> { expMs, strike } (échéances cotées + strike ATM de chacune).
export function expMapOf(surface) {
  return new Map(((surface && surface.exps) || []).map(e => [e.exp.replace(/-/g, ''), { expMs: Date.parse(e.exp), strike: e.k }]));
}

// Résout un contrat pour UN symbole : échéance listée la plus proche de la cible
// + strike ATM réel. `targetExp8` peut être une échéance imposée (commune).
function resolveFromMap(map, spot, targetExp8) {
  if (!map || !map.size) return null;
  let chosen = map.has(targetExp8) ? targetExp8 : null;
  if (!chosen) {
    const tMs = exp8ToMs(targetExp8);
    let bestD = Infinity;
    for (const [e8, e] of map) { const d = Math.abs(e.expMs - tMs); if (d < bestD) { bestD = d; chosen = e8; } }
  }
  return { expiry: chosen, strike: map.get(chosen).strike, spot: Number(spot.toFixed(2)), exactExpiry: map.has(targetExp8) };
}
export function resolveOne(surface, targetExp8) {
  if (!surface || !surface.spot) return null;
  return resolveFromMap(expMapOf(surface), Number(surface.spot), targetExp8);
}

// Échéance cotée par TOUS les symboles (intersection des exp8), la plus proche
// de la cible → une SEULE date valable pour toute la stratégie. null si aucune.
export function commonExpiryOf(maps, targetExp8) {
  const valid = (maps || []).filter(m => m && m.size);
  if (!valid.length) return null;
  let inter = null;
  for (const m of valid) {
    const keys = new Set(m.keys());
    inter = inter == null ? keys : new Set([...inter].filter(k => keys.has(k)));
    if (!inter.size) return null;
  }
  const tMs = exp8ToMs(targetExp8);
  let best = null, bestD = Infinity;
  for (const e8 of inter) {
    const d = isNaN(tMs) ? 0 : Math.abs(exp8ToMs(e8) - tMs);
    if (d < bestD) { bestD = d; best = e8; }
  }
  return best;
}

// LISTE (triée) des échéances cotées par TOUS les symboles (intersection).
// Sert à proposer, dès la construction, des échéances valables pour tous.
export function commonExpiriesOf(maps) {
  const valid = (maps || []).filter(m => m && m.size);
  if (!valid.length) return [];
  let inter = null;
  for (const m of valid) {
    const keys = new Set(m.keys());
    inter = inter == null ? keys : new Set([...inter].filter(k => keys.has(k)));
    if (!inter.size) return [];
  }
  return [...inter].sort();
}

// Cap de temps par symbole → l'endpoint reste borné même si la source traîne.
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise(res => setTimeout(() => res(null), ms))]);
}

export default async (req) => {
  if (!allow(req, { limit: 120, windowMs: 10000 })) return tooMany();
  const q = new URL(req.url).searchParams;
  const uniq = cleanSymbols((q.get('symbols') || '').split(','), 30);   // normalise + valide + déduplique + plafonne
  const expiry = (q.get('expiry') || '').trim();
  if (!uniq.length) return Response.json({ error: 'no_symbols' }, { status: 400 });

  // 1) Surface de chaque symbole (best-effort, bornée en temps).
  const info = {};   // sym -> { map, spot } | null
  await Promise.all(uniq.map(async sym => {
    try {
      const surface = await withTimeout(fetchSurface(sym), 9000);
      info[sym] = (surface && surface.spot) ? { map: expMapOf(surface), spot: Number(surface.spot) } : null;
    } catch { info[sym] = null; }
  }));

  // 2) Échéances COMMUNES à tous les symboles cotés (intersection). `common` =
  //    la plus proche de la cible (pour l'export) ; `commonExpiries` = la liste
  //    complète (pour proposer les échéances à la construction).
  const mapsList = Object.values(info).filter(Boolean).map(x => x.map);
  const commonExpiries = commonExpiriesOf(mapsList);
  const common = commonExpiryOf(mapsList, expiry);

  // 3) Par symbole : strike ATM à l'échéance commune ; repli per-symbole sinon.
  const contracts = {};
  for (const sym of uniq) {
    const x = info[sym];
    if (!x || !x.map.size) { contracts[sym] = null; continue; }
    if (common && x.map.has(common)) {
      contracts[sym] = { expiry: common, strike: x.map.get(common).strike, spot: Number(x.spot.toFixed(2)) };
    } else {
      contracts[sym] = resolveFromMap(x.map, x.spot, expiry);
    }
  }

  return Response.json({ expiry, commonExpiry: common || null, commonExpiries, contracts }, {
    headers: {
      'Cache-Control': 'public, s-maxage=900, stale-while-revalidate=3600',
      'Netlify-CDN-Cache-Control': 'public, s-maxage=900, stale-while-revalidate=3600',
    },
  });
};
