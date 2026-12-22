// Corrélation implicite : SOURCE UNIQUE du site (score, Dashboard, Correlation Lab, baromètre,
// backtest, alertes). Toujours tirée d'options réellement cotées, aujourd'hui comme dans le passé.
//
// Jusqu'au 22/12/2026, le baromètre et le backtest fabriquaient leur « implicite » en multipliant la
// volatilité RÉALISÉE par 1,30 (indice) et 1,08 (composants). La prime était donc positive par
// construction : sur des données aléatoires sans aucune prime, le backtest annonçait 95 % de
// réussite. Ne jamais réintroduire de volatilité réalisée dans ce fichier.

import '../../js/lib/premium.js';   // → globalThis.DXPremium : seuil et verdict de la prime
import { ivBundle, mapLimit } from './market-data.js';
import { kvCacheGet, kvCacheSet } from './iv-cache.js';
import { impliedCorrelation, vegaWeights, vegaShares, basketTerms } from './dispersion-math.js';
import { recordIv, readHistory } from './iv-history.js';
import { IMPLIED_CORR_DATA } from './implied-corr-data.js';
import { INDEX_DATA } from '../indices/[symbol]/components.js';

const MAX_NAMES = 50;               // borne les appels à la source (les gros poids dominent ρ_impl)
const TTL_MS = 15 * 60 * 1000;      // cache résultat 15 min (aligné sur le cache IV)
const MIN_COVERAGE = 0.4;           // en-dessous, l'estimation est trop biaisée → fail-safe

// Les poids font partie de la clé : le même panier équipondéré donne une autre corrélation.
function hashPanel(pairs) {
  let h = 0; const s = pairs.map(p => p.ticker + ':' + Number(p.w).toFixed(3)).sort().join(',');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// Composition officielle de l'indice, si `tickers` est bien le panier COMPLET. Sert à n'historiser
// que la vraie corrélation de l'indice, avec NOS poids : un visiteur ne peut pas la fausser.
function officialPanel(index, tickers) {
  const rows = INDEX_DATA[index];
  if (!rows || rows.length !== tickers.length) return null;
  const set = new Set(tickers);
  return rows.every(r => set.has(r[0])) ? rows : null;
}

// Corrélation implicite d'un panier (formule Cboe sur les IV ATM de l'indice et des composants).
export async function basketImpliedCorr({ index, tickers, weights = [], duration = 30 }) {
  if (!tickers || tickers.length < 2) return { rho_impl: null, method: 'too_few_names', n: tickers ? tickers.length : 0 };
  const official = officialPanel(index, tickers);
  let pairs = official ? official.map(r => ({ ticker: r[0], w: r[1] }))
    : tickers.map((t, i) => ({ ticker: t, w: Number(weights[i]) > 0 ? Number(weights[i]) : null }));
  if (!pairs.some(p => p.w != null)) pairs.forEach(p => { p.w = 1; });    // équipondéré si poids absents
  else pairs.forEach(p => { if (p.w == null) p.w = 0; });                 // poids manquant isolé → 0
  const totalW = pairs.reduce((s, p) => s + p.w, 0) || 1;
  // Dominée par les plus gros poids : on borne à MAX_NAMES (la queue Σw²σ² est négligeable).
  const used = pairs.slice().sort((a, b) => b.w - a.w).slice(0, MAX_NAMES);

  const cacheKey = `IMPCORR2:${index}:${duration}:${hashPanel(used)}`;
  const cached = await kvCacheGet(cacheKey, TTL_MS);
  if (cached && cached.rho_impl !== undefined) return { ...cached, cached: true };

  const [idxBundle, perRaw] = await Promise.all([
    ivBundle(index, duration).catch(() => null),
    mapLimit(used, 8, async (p) => {
      const b = await ivBundle(p.ticker, duration).catch(() => null);
      return { ticker: p.ticker, w: p.w, iv: b?.iv ?? null, vega: b?.greeks?.vega ?? null, spot: b?.spot ?? null };
    }),
  ]);

  const sigmaI = idxBundle?.iv > 0 ? idxBundle.iv / 100 : null;
  const names = perRaw.filter(p => p.iv > 0).map(p => ({ ticker: p.ticker, w: p.w, sigma: p.iv / 100, vega: p.vega, spot: p.spot }));
  const coverage = names.reduce((s, p) => s + p.w, 0) / totalW;

  let rhoNotional = null, rhoVega = null, terms = null;
  if (sigmaI && names.length >= 2 && coverage >= MIN_COVERAGE) {
    rhoNotional = impliedCorrelation(sigmaI, names);           // pondération capi (standard Cboe)
    const vw = vegaWeights(names);
    if (vw) rhoVega = impliedCorrelation(sigmaI, vw);          // pondération vega (telle que tradée)
    terms = basketTerms(rhoVega != null ? vw : names);
  }
  const rho_impl = rhoVega ?? rhoNotional;                     // l'ancre
  const shares = vegaShares(names) || {};
  const result = {
    rho_impl, rho_impl_notional: rhoNotional, rho_impl_vega: rhoVega,
    method: rho_impl == null
      ? (sigmaI == null ? 'no_index_iv' : coverage < MIN_COVERAGE ? 'low_coverage' : 'uncomputable')
      : (rhoVega != null ? 'cboe_vega_weighted' : 'cboe_notional'),
    coverage: Number(coverage.toFixed(2)), n_covered: names.length, n_total: pairs.length,
    sigma_index: sigmaI != null ? Number((sigmaI * 100).toFixed(1)) : null,
    // Termes du panier (cf. basketTerms) : le Risk Lab en déduit la vol d'indice pour toute corrélation.
    terms: rho_impl != null ? terms : null,
    duration,
    per_name: names.map(n => ({
      ticker: n.ticker, iv: Number((n.sigma * 100).toFixed(1)), vega: n.vega,
      vega_share: shares[n.ticker] != null ? Number(shares[n.ticker].toFixed(4)) : null,
    })),
  };
  if (rho_impl != null) {
    kvCacheSet(cacheKey, result).catch(() => {});
    // Relevé du jour de la corrélation de l'INDICE → l'historique réel se prolonge tout seul.
    if (official && duration === 30 && !idxBundle.stale && idxBundle.asof) {
      recordIv('RHO:' + index, Number(rho_impl.toFixed(4)), String(idxBundle.asof).slice(0, 10)).catch(() => {});
    }
  }
  return result;
}

// Ancre d'un indice sur son panier officiel complet (le chiffre du Dashboard et du score).
export function indexAnchor(index, duration = 30) {
  const rows = INDEX_DATA[index];
  return rows ? basketImpliedCorr({ index, tickers: rows.map(r => r[0]), weights: rows.map(r => r[1]), duration }) : Promise.resolve(null);
}

// Panier sur lequel se mesure la corrélation RÉALISÉE d'un indice : ses 20 plus gros poids.
// Miroir navigateur : DXStore.realizedBasket (js/store.js).
export const REALIZED_NAMES = 20;
export const REALIZED_WINDOW = 60;   // séances
export function realizedBasket(index) {
  return (INDEX_DATA[index] || []).slice().sort((a, b) => b[1] - a[1]).slice(0, REALIZED_NAMES).map(r => r[0]);
}

const WEEK_MS = 7 * 86400000;
const FIRST_RECORD = '2026-12-23';   // les relevés d'avant utilisaient d'anciennes compositions d'indices (Nasdaq : 0,29 au lieu de 0,24)
const parse = (s) => s.split(' ').map(p => ({ d: `${p.slice(0, 4)}-${p.slice(4, 6)}-${p.slice(6, 8)}`, rho: Number(p.slice(9)) }));

// Historique RÉEL de l'ancre : [{ d, rho, real }] hebdomadaire, ou null si l'indice n'en a pas (CAC et DAX :
// leurs composants n'ont pas d'options cotées aux États-Unis). Base 2020-2026, avec les titres et les poids
// de chaque époque, prolongée par les relevés quotidiens (ramenés à un par semaine, pour que chaque époque
// pèse autant). `real` : corrélation réalisée des 60 séances précédentes, absente des relevés récents.
export async function impliedCorrHistory(index, tenor = 30) {
  const base = IMPLIED_CORR_DATA[index];
  if (!base) return null;
  const out = parse(base[tenor <= 45 ? 30 : 60]), real = new Map(parse(base.real).map(p => [p.d, p.rho]));
  for (const p of out) if (real.has(p.d)) p.real = real.get(p.d);
  if (tenor <= 45) {
    for (const r of (await readHistory('RHO:' + index, FIRST_RECORD)) || []) {
      if (Date.parse(r.d) - Date.parse(out.at(-1).d) >= WEEK_MS) out.push({ d: r.d, rho: r.iv });
    }
  }
  return out;
}

export const percentileOf = (v, list) => Math.round(list.filter(x => x <= v).length / list.length * 100);

// Phrase du baromètre. Le verdict vient de la PRIME (js/lib/premium.js) ; le percentile dit seulement si
// la corrélation est chère. Elle peut l'être ET se réaliser encore plus haut : rien à encaisser.
export function correlationVerdict({ percentile, prime }) {
  const { key, tone } = globalThis.DXPremium.verdict(prime), high = percentile >= 70;
  const verdict = key === 'defavorable'
    ? high ? 'Corrélation chère, mais elle se réalise encore plus haut — pas de prime à encaisser' : 'Pas de prime — la corrélation réalisée dépasse l’implicite'
    : key === 'neutre' ? 'Prime mince — trop peu pour payer les frais d’exécution'
    : high ? 'Corrélation chère et prime positive — contexte favorable à une dispersion'
    : percentile >= 40 ? 'Prime positive, corrélation dans sa norme'
    : 'Prime positive, mais corrélation basse — elle a de la marge pour remonter';
  return { tone, verdict };
}
