// Historique d'IV ATM (Supabase) → vrai IV Rank 52 semaines façon broker.
// Une ligne par (symbol, date) : l'IV ATM réelle à 30 jours. Alimenté par le
// réchauffeur (api/warm.js) et opportunistiquement par le scoring. La base ne
// commence qu'en juillet 2026 : avant, la plage vient de iv-rank-data.js.
//
// Non-cassant : sans SUPABASE_URL + SUPABASE_SERVICE_KEY (ou sans la table
// public.iv_history), toutes les fonctions sont des no-op / retournent null →
// l'app retombe sur l'IV-rank ESTIMÉ (HV). Écritures via la clé service.

import { IV_RANGE_ASOF, IV_RANGE_DATA } from './iv-rank-data.js';

const BASE = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const KEY  = process.env.SUPABASE_SERVICE_KEY || '';
const enabled = !!(BASE && KEY);
const WEEK = 7 * 86400000;
const FULL_WEEKS = 44;   // 52 semaines, à quelques trous de relevé près

function ymd(ts = Date.now()) { return new Date(ts).toISOString().slice(0, 10); }

// Enregistre l'IV du jour (idempotent par symbole+date : upsert → une ligne/jour,
// dernière valeur du jour conservée). Best-effort : un échec ne casse rien.
// La table garde aussi la corrélation implicite des indices sous « RHO:SPX »… (implied-corr.js).
export async function recordIv(symbol, iv, d = ymd()) {
  if (!enabled || !(iv > 0)) return;
  try {
    await fetch(`${BASE}/rest/v1/iv_history`, {
      method: 'POST',
      headers: {
        apikey: KEY, Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates',   // upsert sur (symbol, d)
      },
      body: JSON.stringify({ symbol: String(symbol).toUpperCase(), d, iv: Number(iv) }),
      signal: AbortSignal.timeout(3000),
    });
  } catch { /* best-effort */ }
}

// Points enregistrés depuis `since` (AAAA-MM-JJ), chronologiques : [{ d, iv }]. null si indisponible.
export async function readHistory(symbol, since) {
  if (!enabled) return null;
  try {
    const r = await fetch(
      `${BASE}/rest/v1/iv_history?symbol=eq.${encodeURIComponent(String(symbol).toUpperCase())}&d=gte.${since}&select=d,iv&order=d.asc`,
      { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(3500) }
    );
    if (!r.ok) return null;
    const rows = await r.json();
    return (Array.isArray(rows) ? rows : []).map(x => ({ d: String(x.d), iv: Number(x.iv) })).filter(x => x.iv > 0);
  } catch { return null; }
}

// Plage de l'historique d'options depuis `from` (ms) : { min, max, weeks }, ou null si rien ne tombe dans la fenêtre.
function pastRange(symbol, from) {
  const data = IV_RANGE_DATA[symbol], back = Math.floor((Date.parse(IV_RANGE_ASOF) - from) / WEEK);
  if (!data || back < 0) return null;
  const [lo, hi, depth] = data.split('|'), at = (steps) => { let v = null; for (const p of steps.split(',')) { const [w, x] = p.split(':'); if (+w > back) break; v = +x; } return v; };
  const min = at(lo), max = at(hi);
  return min == null ? null : { min, max, weeks: Math.min(back, +depth) - lo.split(':')[0] + 1 };
}

/* IV Rank sur 52 semaines GLISSANTES, sur l'IV à 30 jours :
     rank       = (IV du jour − minimum) / (maximum − minimum) × 100
     percentile = part des semaines où l'IV était PLUS BASSE qu'aujourd'hui (≠ rank)
   Les relevés de la base sont ramenés à leur médiane hebdomadaire : même pas que l'historique
   d'options, et un relevé isolé pris à une autre échéance ne devient pas un extrême.
   `weeks` dit combien de semaines sont couvertes. Avant, dès 60 relevés, cinq mois de base étaient
   présentés comme « 52 semaines » : 19 points d'écart médian avec le vrai rang.
   → { rank, percentile, min, max, weeks, full } ou null. Percentile null tant que la base seule ne
   couvre pas l'année : il se compte sur les relevés, il ne se déduit pas d'une plage. */
export async function ivRank52(symbol, iv30, now = Date.now()) {
  if (!(iv30 > 0)) return null;
  const sym = String(symbol).toUpperCase(), from = now - 52 * WEEK, byWeek = new Map();
  for (const r of (await readHistory(sym, ymd(from))) || []) {
    const k = Math.floor(Date.parse(r.d) / WEEK);
    byWeek.set(k, [...(byWeek.get(k) || []), r.iv]);
  }
  const own = [...byWeek.values()].map(a => { a.sort((x, y) => x - y); return (a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2; });
  const past = pastRange(sym, from), all = [iv30, ...own, ...(past ? [past.min, past.max] : [])];
  if (all.length === 1) return null;
  const min = Math.min(...all), max = Math.max(...all), weeks = Math.min(52, own.length + (past ? past.weeks : 0));
  return {
    rank: max > min ? Math.round((iv30 - min) / (max - min) * 100) : 50,
    percentile: own.length >= FULL_WEEKS ? Math.round(own.filter(v => v < iv30).length / own.length * 100) : null,
    min: Number(min.toFixed(1)), max: Number(max.toFixed(1)), weeks, full: weeks >= FULL_WEEKS,
  };
}
