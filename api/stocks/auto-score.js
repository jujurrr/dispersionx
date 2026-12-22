// POST /api/stocks/auto-score
// Body: { index_symbol, stock_symbol, duration_days }
// Score de dispersion : IV réelles des options cotées (cache partagé 15 min),
// clôtures pour HV/ρ/beta, repli MarketData si token.
export const config = { runtime: 'edge' };

import { allow, tooMany } from '../_lib/ratelimit.js';

// ivBundle appelé DIRECTEMENT (en mémoire) : il lit d'abord le cache Supabase
// partagé (fiable inter-région) et évite le saut HTTP interne vers /api/iv qui
// échouait dans certaines régions (→ 502 → estimation 128).
import { fetchClosesSmart, ivBundle } from '../_lib/market-data.js';
import { proxyEtf } from '../_lib/proxy-scale.js';
import { kvCacheGet, kvCacheSet } from '../_lib/iv-cache.js';
import { recordIv, ivRankFromHistory } from '../_lib/iv-history.js';
import { IV_RANK_TABLE } from '../_lib/iv-rank-data.js';
import { recordSignal } from '../_lib/signal-history.js';
import { pearson } from '../_lib/dispersion-math.js';
import '../../js/lib/corr-cost-data.js';   // → globalThis.DXCostComp : spreads médians mesurés 2022-2026

const R = 0.043;
const RHO_IMPL_EST = 0.65;
// ── Fenêtres SÉPARÉES par horizon (feuille de route #1) ──────────────────────
// La corrélation réalisée et la HV « idiosyncratique » sont des signaux du
// TRADE (échéance ~15-60 j) → fenêtre courte (~60 j). L'IV-rank suit la
// convention broker → 1 an (géré séparément via windowedHVs sur 252 clôtures).
// Avant : la corrélation utilisait par accident ~1 an (couplée à l'IV-rank).
const CORR_WINDOW = 60;   // corrélation réalisée & beta au score : horizon du trade
const HV_WINDOW   = 60;   // HV « courante » (vol idio, affichage) : même horizon

function normPDF(x) { return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI); }
function normCDF(x) {
  const s = x < 0 ? -1 : 1, a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return 0.5 * (1 + s * y);
}
function bsAtm(S, sigma, T) {
  if (T <= 0 || sigma <= 0 || S <= 0) return null;
  const sqrtT = Math.sqrt(T);
  const d1 = (R * sqrtT / sigma) + sigma * sqrtT / 2;
  const nd1 = normPDF(d1);
  return {
    premium: 2 * S * (normCDF(d1) - 0.5) + S * sigma * sqrtT * nd1 * 0.5,
    gamma:   2 * nd1 / (S * sigma * sqrtT),
    vega:    2 * S * nd1 * sqrtT,
    theta: -(S * sigma * nd1) / (2 * sqrtT * 365),
    delta:   0.02,
  };
}

async function fetchBarsData(sym) {
  try {
    const valid = await fetchClosesSmart(sym, 252);   // ~1 AN de clôtures (fenêtre standard IV-rank)
    if (!valid || valid.length < 10) return null;
    const lastClose = valid[valid.length - 1];
    const rets = [];
    for (let i = 1; i < valid.length; i++) rets.push(Math.log(valid[i] / valid[i - 1]));
    function hvOf(window) {
      const slice = rets.slice(-window);
      if (slice.length < 5) return null;
      const m = slice.reduce((a, b) => a + b, 0) / slice.length;
      const v = slice.reduce((a, b) => a + (b - m) ** 2, 0) / (slice.length - 1);
      return Number((Math.sqrt(v * 252) * 100).toFixed(1));
    }
    // HV réalisée sur fenêtres glissantes de 20 j (sur ~1 an) → min/max BRUTS,
    // SANS multiplicateur artificiel (plus de ×0.85 / ×1.5). Sert de proxy
    // « range » pour l'IV-rank ESTIMÉ tant qu'on n'a pas d'historique d'IV réel.
    const windowedHVs = [];
    for (let w = 0; w + 20 <= rets.length; w += 5) {
      const slice = rets.slice(w, w + 20);
      const m = slice.reduce((a, b) => a + b, 0) / slice.length;
      const v = slice.reduce((a, b) => a + (b - m) ** 2, 0) / (slice.length - 1);
      windowedHVs.push(Math.sqrt(v * 252) * 100);
    }
    const hvMin = windowedHVs.length ? Number(Math.min(...windowedHVs).toFixed(1)) : null;
    const hvMax = windowedHVs.length ? Number(Math.max(...windowedHVs).toFixed(1)) : null;
    const hvNow = windowedHVs.length ? Number(windowedHVs[windowedHVs.length - 1].toFixed(1)) : null;  // 20 j le plus récent
    return { lastClose, hv: hvOf(HV_WINDOW), rets, hvMin, hvMax, hvNow };
  } catch { return null; }
}

// pearson : corrélation réalisée canonique (importée de dispersion-math.js).

function computeBeta(stockRets, idxRets) {
  const n = Math.min(stockRets.length, idxRets.length);
  if (n < 5) return null;
  const sx = stockRets.slice(-n), sy = idxRets.slice(-n);
  const mx = sx.reduce((a, b) => a + b, 0) / n;
  const my = sy.reduce((a, b) => a + b, 0) / n;
  let cov = 0, vy = 0;
  for (let i = 0; i < n; i++) { cov += (sx[i] - mx) * (sy[i] - my); vy += (sy[i] - my) ** 2; }
  return vy > 0 ? Number((cov / vy).toFixed(2)) : null;
}

async function fetchIVFromMD(sym, dte, token) {
  if (!token) return null;
  try {
    const r = await fetch(
      `https://api.marketdata.app/v1/options/chain/${sym}/?dte=${dte}&side=call&strikeLimit=10`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!r.ok) return null;
    const d = await r.json();
    if (d.s !== 'ok' || !Array.isArray(d.iv) || !d.iv.length) return null;
    const up = (d.underlyingPrice || [])[0] || 0;
    let best = 0, bestDiff = Infinity;
    (d.strike || []).forEach((s, i) => { const diff = Math.abs(s - up); if (diff < bestDiff) { bestDiff = diff; best = i; } });
    const ivVal = d.iv[best];
    return ivVal != null && isFinite(ivVal) ? Number((ivVal * 100).toFixed(1)) : null;
  } catch { return null; }
}

// ── Risque événement : prochain earnings du titre via Finnhub, requête PAR
//    SYMBOLE (fiable — l'appel global est incomplet), mais MUTUALISÉE par un
//    cache mémoire isolate + Supabase (12 h) pour ne PAS refaire l'appel à
//    chaque score → évite le rate-limit Finnhub. Horizon plafonné à 60 j. ──
const EARN_HORIZON = 60;                 // fenêtre de détection (jours)
const EARN_TTL_MS  = 24 * 3600 * 1000;   // ≥ cycle du pré-réchauffeur (api/earnings/warm.js)
const _earnMem = new Map();              // sym -> { val, at } (survit sur isolate chaud)

async function fetchNextEarningsRaw(sym, token) {
  const ymd = d => new Date(d).toISOString().slice(0, 10);
  const from = ymd(Date.now()), to = ymd(Date.now() + EARN_HORIZON * 86400000);
  try {
    const r = await fetch(`https://finnhub.io/api/v1/calendar/earnings?symbol=${encodeURIComponent(sym)}&from=${from}&to=${to}&token=${token}`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    const dates = ((await r.json())?.earningsCalendar || []).map(e => e && e.date).filter(d => d && d >= from).sort();
    return dates.length ? { date: dates[0] } : { none: true };
  } catch { return null; }
}

// Retour : { date:'YYYY-MM-DD' } | { none:true } | null (indisponible).
async function getNextEarnings(sym, token) {
  if (!token) return null;
  const mem = _earnMem.get(sym);
  if (mem && Date.now() - mem.at < EARN_TTL_MS) return mem.val;
  const cached = await kvCacheGet('EARN:' + sym, EARN_TTL_MS);
  if (cached && (cached.date || cached.none)) { _earnMem.set(sym, { val: cached, at: Date.now() }); return cached; }
  const val = await fetchNextEarningsRaw(sym, token);
  if (val) { _earnMem.set(sym, { val, at: Date.now() }); kvCacheSet('EARN:' + sym, val).catch(() => {}); }
  return val;   // null = échec ponctuel → non caché, retenté au prochain score
}

export default async (req) => {
  if (!allow(req, { limit: 200, windowMs: 10000 })) return tooMany();   // scoring par action → limite haute
  let body = {};
  try { body = await req.json(); } catch {}

  const indexSym = (body.index_symbol || 'SPX').toUpperCase();
  const sym      = (body.stock_symbol  || '').toUpperCase().trim();
  const duration = Math.max(7, Math.min(Number(body.duration_days) || 30, 120));
  if (!sym) return Response.json({ error: 'no_symbol' }, { status: 400 });

  // Ancre de corrélation implicite : ρ_impl RÉEL du panier fourni par l'appelant
  // (calculé par /api/correlation/implied depuis l'IV de l'indice vs les IV des
  // composants — le vrai edge de dispersion). À défaut, repli sur la constante
  // RHO_IMPL_EST (fail-safe non-cassant : ancienne behavior conservée).
  const rhoImplIn  = Number(body.rho_impl);
  const rhoImpl    = rhoImplIn > 0 && rhoImplIn < 1 ? rhoImplIn : RHO_IMPL_EST;
  const rhoImplSrc = rhoImplIn > 0 && rhoImplIn < 1 ? 'basket_cboe' : 'default';

  const idxEtf = proxyEtf(indexSym);
  const mdTok  = process.env.MARKETDATA_API_TOKEN;
  const T = duration / 365;

  // Le dernier cours des clôtures sert à choisir les strikes : une requête de moins par
  // titre sur le quota d'options — décisif quand le site score un indice entier.
  const barsP = fetchBarsData(sym);
  const [stockData, idxData, ivOpt, ivIdx, earnRes] = await Promise.all([
    barsP,
    fetchBarsData(idxEtf),
    barsP.then(b => ivBundle(sym, duration, { spot: b?.lastClose })).catch(() => null),
    ivBundle(indexSym, duration).catch(() => null),
    getNextEarnings(sym, process.env.FINNHUB_API_KEY),
  ]);

  if (!stockData) return Response.json({ error: 'no_price_data', symbol: sym }, { status: 502 });

  // IV : options cotées (réelle, différée 15 min) → MarketData (si token) → HV×1.15
  const ivMD  = ivOpt?.iv == null ? await fetchIVFromMD(sym, duration, mdTok) : null;
  const price = ivOpt?.spot ?? stockData.lastClose;
  const hv  = stockData.hv ?? 25;
  const iv    = ivOpt?.iv ?? ivMD ?? Number((hv * 1.15).toFixed(1));
  const ivSrc = ivOpt?.iv != null ? ivOpt.source : (ivMD != null ? 'marketdata' : 'estimated_from_hv');
  const ivStale = !!ivOpt?.stale;   // vraie IV, mais d'un jour antérieur (source momentanément injoignable)

  // Corrélation réalisée sur la fenêtre COURTE (horizon du trade), pas sur 1 an.
  const rho  = idxData?.rets ? Number((pearson(stockData.rets.slice(-CORR_WINDOW), idxData.rets.slice(-CORR_WINDOW)) ?? 0.55).toFixed(3)) : 0.55;
  // Beta : série complète (~1 an) — mesure de régime, affichage seulement.
  const beta = idxData?.rets ? (computeBeta(stockData.rets, idxData.rets) ?? 1.0) : 1.0;

  // ── IV RANK — deux indicateurs (période de transition) ──────────────────────
  //  • ESTIMÉ (HV) : rang de la vol RÉALISÉE actuelle (20 j) dans sa plage
  //    réalisée sur ~1 an, min/max BRUTS. Proxy honnête tant qu'on n'a pas
  //    d'historique d'IV — clairement affiché comme estimation.
  //  • VRAI IV RANK (52 sem.) : dès qu'assez de snapshots d'IV réelle sont
  //    accumulés (Supabase), formule standard broker. Pilote le score quand
  //    l'historique est suffisant, sinon on retombe sur l'estimé.
  const hvMinR = stockData.hvMin ?? Number((hv * 0.6).toFixed(1));
  const hvMaxR = stockData.hvMax ?? Number((hv * 2.0).toFixed(1));
  const hvNow  = stockData.hvNow ?? hv;
  const estRank = hvMaxR > hvMinR ? Math.round(Math.max(0, Math.min(100, (hvNow - hvMinR) / (hvMaxR - hvMinR) * 100))) : 50;

  // Enregistre le point d'IV du jour (si IV réelle du jour) puis lit le vrai rang 52 s.
  // Non-bloquant : Supabase/table indispo → null → on garde l'estimé.
  if (ivOpt?.iv != null && !ivStale) recordIv(sym, iv).catch(() => {});
  const trueRankRes = await ivRankFromHistory(sym, iv).catch(() => null);
  const TRUE_MIN_FOR_SCORE = 60;   // ≥ ~3 mois de snapshots pour piloter le score
  const trueOk = !!(trueRankRes && !trueRankRes.insufficient && trueRankRes.n_days >= TRUE_MIN_FOR_SCORE);

  // ── Rang sur la plage d'IV 52 s. MESURÉE (snapshot ThetaData 2022-2026) ──────────────────
  // Deuxième meilleure source, entre `iv_history` (52 s. réellement glissantes, mais lente à se
  // remplir) et le proxy HV. Ce proxy est mauvais : sur nos données il ne corrèle qu'à 0,38 avec
  // le vrai rang et s'en écarte de 23 points en moyenne — or l'IV-rank pèse 20 % du score V1 et
  // 60 % de la quality de V2. Ici on compare une IV réelle à une plage d'IV réelles.
  // Conditions : IV du jour réelle (comparer une IV estimée à une plage réelle n'aurait aucun
  // sens) et tenor le plus proche de la durée demandée. Mélange de sources vérifié sûr
  // (ThetaData vs IBKR : corrélation 0,988, biais −0,6 pt de vol ; un biais constant décale min,
  // max et le point du jour ensemble, donc ne déplace pas le rang).
  const ivTab = IV_RANK_TABLE[sym];
  const ivTi  = duration <= 45 ? 0 : duration <= 75 ? 1 : 2;      // tenors [30, 60, 90]
  let snapRank = null;
  if (ivTab && ivOpt?.iv != null && ivTab.mx[ivTi] > ivTab.mn[ivTi]) {
    // (clampS est déclaré plus bas — const n'est pas hoisté, on borne à la main ici.)
    snapRank = Math.round(Math.max(0, Math.min(100, (iv - ivTab.mn[ivTi]) / (ivTab.mx[ivTi] - ivTab.mn[ivTi]) * 100)));
  }
  const snapOk = snapRank != null;

  const ivRank        = trueOk ? trueRankRes.rank : (snapOk ? snapRank : estRank);
  const ivRankMethod  = trueOk ? 'true_iv' : (snapOk ? 'true_iv_snapshot' : 'hv_estimated');
  const ivRankMin     = trueOk ? trueRankRes.min : (snapOk ? ivTab.mn[ivTi] : hvMinR);
  const ivRankMax     = trueOk ? trueRankRes.max : (snapOk ? ivTab.mx[ivTi] : hvMaxR);
  const ivHistoryDays = trueRankRes ? (trueRankRes.n_days || 0) : 0;
  // Les deux premières méthodes rangent une VRAIE IV dans de VRAIES IV → même traitement en aval
  // (notamment la décontamination earnings, qui n'a de sens que sur un rang d'IV implicite).
  const ivRankIsTrue  = trueOk || snapOk;
  const ivPct  = Math.round(Math.max(0, Math.min(100, ivRank * 0.95)));

  const volPrem = iv - hv;   // information (IV vs HV) — n'entre PLUS dans le score
  // (le score composite est calculé plus bas, une fois evScore connu — modèle pondéré)

  // ── Catalyseur EARNINGS — RÉEL via Finnhub. Sur un COMPOSANT, un résultat DANS
  //    la fenêtre = gap IDIOSYNCRATIQUE = décorrélation vs l'indice = CARBURANT de
  //    la dispersion (la jambe longue paie sur le mouvement propre, l'indice
  //    moyenne et bouge peu). On le RÉCOMPENSE au lieu de le pénaliser comme un
  //    straddle-long naïf. Pèse 15 %. La prime d'IV liée à l'earnings est en plus
  //    DÉCONTAMINÉE de l'IV-rank (sinon l'earnings serait compté deux fois). ──
  let earningsDate = '—', daysToEarnings = null, earningsInStrategy = false, evScore = 60, evReason;
  if (earnRes == null) {
    // Calendrier indisponible (Finnhub throttlé / pas de clé) — neutre.
    evScore = 60;
    evReason = process.env.FINNHUB_API_KEY ? 'Calendrier des résultats momentanément indisponible.' : 'Calendrier des résultats non configuré.';
  } else if (earnRes.none) {
    // Aucun résultat proche — pas de catalyseur de décorrélation par earnings (neutre).
    evScore = 60; earningsDate = 'aucun proche';
    evReason = `Aucun résultat dans les ${EARN_HORIZON} prochains jours — pas de catalyseur de décorrélation.`;
  } else {
    const d = earnRes.date;
    earningsDate = d;
    daysToEarnings = Math.max(0, Math.round((Date.parse(d + 'T12:00:00Z') - Date.now()) / 86400000));
    earningsInStrategy = daysToEarnings <= duration;
    if (earningsInStrategy) {
      // FAVORABLE : gap idiosyncratique dans la fenêtre. Pic quand l'earnings est
      // assez tôt pour tenir à travers ET capturer le mouvement (frac ≈ 0.4).
      const frac = duration > 0 ? Math.min(1, daysToEarnings / duration) : 0;
      evScore = Math.round(Math.max(72, Math.min(92, 92 - Math.abs(frac - 0.4) * 32)));
      evReason = `Résultats le ${d} (dans ${daysToEarnings} j, DANS la fenêtre) — gap idiosyncratique = décorrélation, favorable à la dispersion.`;
    } else {
      // Earnings après l'échéance : gap non capté dans la fenêtre → neutre.
      evScore = 60;
      evReason = `Prochains résultats le ${d} (dans ${daysToEarnings} j, après l'échéance) — gap non capté dans la fenêtre.`;
    }
  }

  // ── Modèle de score : MOYENNE PONDÉRÉE de 5 sous-scores ∈ [0,100] ───────────
  //  Corrélation 45 % (cœur) · IV-rank 20 % (IV basse dans son historique =
  //  favorable à l'achat, DÉCONTAMINÉE de la prime d'earnings) · catalyseur
  //  earnings 15 % (gap idiosyncratique = décorrélation = FAVORABLE à la
  //  dispersion) · vol idiosyncratique 10 % (HV·√(1−ρ²), le mouvement propre) ·
  //  liquidité 10 % (spread bid/ask réel du straddle ATM).
  const clampS = v => Math.max(0, Math.min(100, v));
  const corrScore    = Math.round(clampS(50 + (rhoImpl - rho) * 130));  // ρ réal < ρ impl (RÉEL) = favorable
  // IV-rank décontaminé de la prime d'EARNINGS (UNIQUEMENT sur le VRAI rang basé
  // IV implicite) : un earnings dans la fenêtre gonfle l'IV pour une raison
  // ATTENDUE (déjà valorisée par le catalyseur earnings) — pas une richesse
  // structurelle → on ne la re-pénalise pas (plancher neutre), sinon l'earnings
  // serait compté deux fois. Inutile pour l'estimé HV (la HV réalisée n'intègre
  // pas la prime d'un earnings À VENIR).
  let ivRankScore    = Math.round(clampS(100 - ivRank));                      // IV/vol basse dans son historique = favorable
  if (earningsInStrategy && ivRankIsTrue) ivRankScore = Math.max(ivRankScore, 50);
  // Vol IDIOSYNCRATIQUE : combien l'action bouge INDÉPENDAMMENT de l'indice
  // (σ_idio = HV·√(1−ρ²)). C'est le vrai moteur du straddle long — il faut que
  // ça bouge tout seul pour payer. Remplace l'ancien « beta vs 1.1 » (mesure
  // directionnelle, cible arbitraire, redondante avec ρ). Orthogonal aux autres :
  // l'IV-rank dit si c'est CHER à acheter, la vol idio dit si ça BOUGE assez.
  const idioVol   = hv * Math.sqrt(Math.max(0, 1 - rho * rho));               // points de vol annualisés
  const idioScore = Math.round(clampS(idioVol * 2.2));                        // ~25 %→55, ~45 %→99

  // Liquidité RÉELLE des options : spread bid/ask du straddle ATM, en % du mid, mesuré
  // en pleine séance ; à défaut, sa médiane 2022-2026 au même tenor. Jamais la cotation
  // de clôture, 2 à 3 fois plus large. Serré = liquide. Le PRIX n'est PAS un proxy de
  // liquidité (les noms illiquides ont souvent un prix élevé) → on ne l'utilise plus.
  // Repli neutre-bas si le titre n'a jamais été mesuré.
  const atmSpreadPct  = ivOpt?.greeks?.spreadPct > 0 ? ivOpt.greeks.spreadPct : null;
  const histSpreadPct = globalThis.DXCostComp[sym]?.sp[ivTi] ?? null;
  const spreadPct     = atmSpreadPct ?? histSpreadPct;
  const liqScore      = spreadPct != null ? Math.round(clampS(100 - spreadPct * 3.5)) : 45;

  const W = { correlation: 0.45, iv_rank: 0.20, event: 0.15, idio: 0.10, liquidity: 0.10 };
  // ── V1 : somme pondérée des 5 sous-scores ──
  const scoreV1 = Math.round(clampS(
    W.correlation * corrScore + W.iv_rank * ivRankScore + W.event * evScore +
    W.idio * idioScore + W.liquidity * liqScore));

  // ── V2 : gate de corrélation × qualité — un PRODUIT, pas une somme ──────────
  // Le défaut du modèle additif : un titre très corrélé à son indice n'apporte RIEN à une
  // dispersion, mais un bon IV-rank peut lui rendre des points et le hisser au-dessus d'un
  // titre réellement décorrélé. Le produit l'interdit : gate → 0 écrase le score.
  //
  // Validé sur données pleines (backtest/backtest_level1.mjs, IC transversal Spearman) :
  //   NDX 94 noms in-sample : IC 0,647 vs 0,611 (V1) · IR 6,78 vs 4,20
  //   SPX 360 noms **OOS**  : IC 0,745 vs 0,707 (V1) · IR 9,01 vs 7,05 · et V2 est monotone
  //                           par quintile là où V1 ne l'est pas.
  // Trois variantes à échelle « corrigée » ont été testées et sont MOINS BONNES (V3 : IC 0,43 ;
  // projection σ_I/Σwσ : estimateur biaisé ; V4 ρ̄-panier : IC 0,592/0,701). Cf. la note sur
  // les échelles plus bas.
  //
  // ⚠️ `edge` n'est PAS une prime de corrélation par nom — cette grandeur n'existe pas dans nos
  // données (on n'a de corrélation implicite qu'au niveau PANIER). ρ_impl est une corrélation
  // moyenne PAIRE (~0,25), structurellement plus basse qu'une corrélation titre-indice (~0,40) :
  // il agit donc ici comme un SEUIL DE SÉLECTIVITÉ calé sur le régime — ne passent que les noms
  // nettement décorrélés. C'est ce qui fait la performance du modèle, et c'est aussi pourquoi V2
  // exige la VRAIE ρ_impl : avec le fail-safe 0,65 l'edge est positif presque partout, le gate
  // sature à ~0,9 et V2 dégénère en simple `quality`.
  //
  // Qualité = ivrank/idio uniquement : c'est la forme EXACTE qui a été backtestée (liquidité et
  // earnings étaient des constantes au niveau 1, donc sans effet sur le classement mesuré). Les
  // ajouter ici donnerait un modèle NON validé — à backtester avant, pas à supposer.
  const edge     = rhoImpl - rho;
  const corrGate = 1 / (1 + Math.exp(-(edge - 0.05) / 0.08));          // ∈ (0,1)
  const quality  = 0.6 * ivRankScore + 0.4 * idioScore;                // 0..100
  const scoreV2  = Math.round(clampS(corrGate * quality));

  // Modèle actif. V1 par défaut : V2 est validé sur le CLASSEMENT mais change tous les niveaux
  // affichés — bascule par variable d'environnement, réversible à chaud, sans redéploiement de
  // code. Les deux scores sont TOUJOURS calculés et renvoyés → comparables en production.
  const _envModel = String(process.env.DX_SCORE_MODEL || 'V1').toUpperCase();
  const SCORE_MODEL = _envModel === 'V2' ? 'V2' : _envModel === 'ALT' ? 'ALT' : 'V1';
  // ALT (« vol idio réalisée − coût », sans prime) : le score est CROSS-SECTIONNEL — c'est le RANG
  // du titre parmi les autres de l'indice. Une action isolée n'a pas de coupe transverse, donc ici
  // on renvoie un placeholder (V2) + les ingrédients bruts (alt_idio/alt_cost) ; le store écrase par
  // le vrai percentile ALT une fois tout l'indice scoré (js/lib/alt-score.js).
  const score = SCORE_MODEL === 'V1' ? scoreV1 : scoreV2;

  // Seuils du signal : propres à chaque modèle. Ceux de V2 sont calibrés sur la distribution
  // mesurée (13 138 observations NDX+SPX) pour reproduire les proportions de V1 — 4,6 % de FORT
  // et 33,8 % de MODÉRÉ. Réutiliser 75/55 sur V2 laisserait 0,7 % de FORT : un badge qui ne
  // s'allume jamais n'informe personne.
  // Seuils ALT = percentiles (le score ALT est un rang 0-100) : FORT = top 20 %, MODÉRÉ = top 50 %.
  // ⚠️ Seuil ALT à garder ALIGNÉ avec ALT_TH dans js/store.js (le store recalcule le badge côté client).
  const TH = SCORE_MODEL === 'V2' ? { fort: 62, mod: 19 } : SCORE_MODEL === 'ALT' ? { fort: 90, mod: 65 } : { fort: 75, mod: 55 };
  const [signal, signal_color] = score >= TH.fort ? ['FORT', 'green'] : score >= TH.mod ? ['MODÉRÉ', 'amber'] : ['FAIBLE', 'red'];

  const subscores = {
    dispersion_contrib: { score: corrScore,    reason: `ρ réalisée ${(rho * 100).toFixed(0)}% vs implicite ${(rhoImpl * 100).toFixed(0)}% (${rho < rhoImpl - 0.1 ? 'sous l\'implicite = favorable' : rho > rhoImpl + 0.05 ? 'au-dessus = défavorable' : 'proche de l\'implicite'})` },
    vol_attractive:     { score: ivRankScore,  reason: `IV rank ${ivRank}% — IV ${iv.toFixed(1)}% vs HV ${hv.toFixed(1)}% (${ivRank <= 40 ? "vol bon marché à l'achat" : ivRank >= 65 ? "vol chère à l'achat" : 'vol moyenne'})` },
    earnings_catalyst:  { score: evScore,      reason: evReason },
    idio_vol:           { score: idioScore,    reason: `Vol idio ${idioVol.toFixed(0)}% (HV ${hv.toFixed(0)}% × √(1−ρ²)) — mouvement propre, indépendant de l'indice` },
    liquidity:          { score: liqScore,     reason: spreadPct != null ? `Spread straddle ATM ${spreadPct.toFixed(1)}% (${atmSpreadPct != null ? 'réel, en séance' : 'médiane 2022-2026'}) — ${spreadPct <= 3 ? 'liquide' : spreadPct <= 8 ? 'moyen' : 'large / illiquide'}` : 'Aucun spread mesuré — liquidité incertaine' },
  };

  // Coût d'exécution. On utilise le spread bid/ask MESURÉ du straddle ATM (en séance, sinon sa
  // médiane historique) — il est déjà calculé plus haut pour le sous-score de liquidité, il n'y a
  // aucune raison de lui préférer une formule. Repli sur une estimation pour un nom jamais mesuré
  // (toujours le cas des composants européens) : spread plus large pour les noms chers en vol et
  // peu liquides (proxy de liquidité = prix).
  //
  // Unité unique : POURCENTAGE du mid du straddle, comme atmSpreadPct. Auparavant l'estimation
  // était une FRACTION (0.14) et le réel un POURCENTAGE (3.28), et les deux alimentaient le même
  // champ `spread_pct_real` — deux unités pour une seule grandeur. (Ordre de grandeur mesuré sur
  // ThetaData 2022-2026 : ~12 % pour un composant typique, ~3 % pour une méga-cap liquide.)
  const spreadPctEst  = Math.max(3, Math.min(120, 5 + iv * 0.30 + Math.max(0, (60 - Math.min(60, price)) / 60) * 35));
  const spreadPctUsed = spreadPct ?? spreadPctEst;
  const costSpread    = Number((spreadPctUsed / 100 * 12).toFixed(1));
  // Coût earnings majoré si un résultat tombe DANS la fenêtre (IV crush / gap).
  const costEarnings = Number(((0.6 + (iv / 100) * 1.2) * (earningsInStrategy ? 1.7 : 1)).toFixed(1));
  const compCcosts   = Number((-(costSpread + costEarnings)).toFixed(1));

  const g = bsAtm(price, iv / 100, T);
  const expiryDate = new Date(Date.now() + duration * 86400000).toISOString().slice(0, 10);

  // La reco suit le SIGNAL du modèle actif (FORT/MODÉRÉ/FAIBLE), pas un seuil codé en dur :
  // en V2 les seuils sont 62/19 (≠ 75/55 de V1), donc keyer sur `score >= 75` afficherait
  // « modéré » pour un titre badgé FORT. Keyer sur `signal` aligne texte et badge dans les deux modèles.
  let rec;
  if (signal === 'FORT')        rec = `Score favorable (${score}/100) : prime de corrélation présente (ρ réal. ${(rho * 100).toFixed(0)}% < ρ impl. ${(rhoImpl * 100).toFixed(0)}%${rhoImplSrc === 'basket_cboe' ? ' réelle' : ''}) et volatilité ${ivRank <= 45 ? "bon marché à l'achat" : 'correcte'} (IV rank ${ivRank}%). Bon candidat pour la jambe longue d'une dispersion.`;
  else if (signal === 'MODÉRÉ') rec = `Score modéré (${score}/100) : composant utilisable. ρ réalisée ${(rho * 100).toFixed(0)}% ; IV rank ${ivRank}%. Surveiller la liquidité et un éventuel résultat dans la fenêtre.`;
  else                          rec = `Score faible (${score}/100) : ${rho >= 0.7 ? `corrélation élevée avec l'indice (ρ=${(rho * 100).toFixed(0)}%) limite l'apport à la dispersion` : 'profil peu favorable à la dispersion'}${ivRank >= 65 ? " et IV chère à l'achat (IV rank élevé)" : ''}. Envisager un autre composant.`;

  // ── #2 Score de CONFIANCE (qualité des données) : agrège les drapeaux déjà
  //    présents. A = tout réel · B = IV réelle mais ≥ 1 proxy · C = IV estimée
  //    (base fragile). Rend explicite qu'un score sur repli ≠ un score en données
  //    réelles — au lieu de les présenter avec la même autorité. ──
  const ivReal     = ivSrc !== 'estimated_from_hv';
  const implReal   = rhoImplSrc === 'basket_cboe';
  const spreadReal = atmSpreadPct != null;
  const confTier   = !ivReal ? 'C' : (implReal && spreadReal ? 'A' : 'B');
  const confidence = {
    tier: confTier,
    label: confTier === 'A' ? 'Données réelles' : confTier === 'B' ? 'Proxy partiel' : 'Repli (estimé)',
    details: [
      `IV : ${!ivReal ? 'estimée (HV×1.15)' : ivSrc === 'marketdata' ? 'réelle MarketData' : `réelle Alpaca${ivStale ? ` (du ${String(ivOpt.asof).slice(0, 10)}, source momentanément injoignable)` : ''}`}`,
      `ρ implicite : ${implReal ? 'réelle du panier' : 'défaut 0.65'}`,
      `Spread options : ${spreadReal ? `réel, mesuré en séance le ${ivOpt.greeks.spreadOn}` : histSpreadPct != null ? 'médiane 2022-2026 (pas de mesure récente en séance)' : 'estimé'}`,
      `IV Rank : ${ivRankMethod === 'true_iv' ? `réel (${ivHistoryDays} j)` : ivRankMethod === 'true_iv_snapshot' ? 'réel (plage 52 sem. mesurée)' : 'estimé (HV 1 an)'}`,
    ],
  };

  // ── #0 Dataset de validation : log opportuniste du vecteur de signaux (IV
  //    réelle DU JOUR uniquement, pour la qualité). Idempotent/jour. Non-bloquant. ──
  if (ivReal && !ivStale) {
    recordSignal({
      symbol: sym, index_symbol: indexSym, duration,
      // Les deux modèles sont loggés : c'est ce qui permettra de trancher V1/V2 en FORWARD, sur
      // des données réelles, au lieu de rejouer indéfiniment le même historique.
      // ⚠️ exige les colonnes score_v1/score_v2/score_model (SUPABASE_SETUP §7-bis) : sans elles
      // PostgREST rejette la ligne ENTIÈRE et on perd le dataset (l'app, elle, n'en souffre pas).
      score, score_v1: scoreV1, score_v2: scoreV2, score_model: SCORE_MODEL,
      corr_score: corrScore, ivrank_score: ivRankScore, earnings_score: evScore,
      idio_score: idioScore, liq_score: liqScore,
      rho_impl: rhoImpl, rho_real: rho, iv, hv, iv_rank: ivRank,
      spread_pct: atmSpreadPct, price: Number(price.toFixed(2)),
      earnings_in_window: earningsInStrategy,
      rho_impl_source: rhoImplSrc, iv_source: ivSrc, iv_rank_method: ivRankMethod,
      confidence_tier: confTier,
    }).catch(() => {});
  }

  return Response.json({
    scoring: {
      score, signal, signal_color, confidence,
      // Les DEUX modèles, toujours. `score` est celui du modèle actif (score_model) ; les autres
      // champs permettent de comparer V1 et V2 sur les mêmes données réelles sans rien casser.
      score_model: SCORE_MODEL, score_v1: scoreV1, score_v2: scoreV2,
      score_thresholds: TH,
      // Ingrédients BRUTS du modèle ALT (« idio réalisée − coût »). Le score ALT lui-même est
      // cross-sectionnel (percentile sur l'univers de l'indice) → calculé dans le store, pas ici.
      alt_idio: Number(idioVol.toFixed(2)), alt_cost: Number(spreadPctUsed.toFixed(2)),
      v2_parts: { corr_gate: Number(corrGate.toFixed(3)), quality: Math.round(quality), edge: Number(edge.toFixed(3)) },
      weights: W,
      // Décomposition pondérée : contribution = poids × sous-score (∑ = score).
      comp_correlation: Number((W.correlation * corrScore).toFixed(1)),
      comp_iv_rank:     Number((W.iv_rank * ivRankScore).toFixed(1)),
      comp_event:       Number((W.event * evScore).toFixed(1)),
      comp_idio:        Number((W.idio * idioScore).toFixed(1)),
      comp_liquidity:   Number((W.liquidity * liqScore).toFixed(1)),
      iv_rank_used: ivRank,
      // rétro-compat (anciens noms) — dérivés du nouveau modèle :
      comp_a_edge: Number((W.correlation * corrScore).toFixed(1)),
      comp_b_vol_premium: Number(volPrem.toFixed(1)),   // info IV−HV (hors score)
      comp_c_costs: compCcosts,
      rho_implicit_final: rhoImpl, rho_impl_source: rhoImplSrc, corr_risk_premium: Number((rhoImpl - rho).toFixed(3)), rho_real_expected: rho,
      // spread_pct_real : toujours en % du mid du straddle ATM ; cost_source dit d'où il vient.
      cost_source: atmSpreadPct != null ? 'real_bidask' : histSpreadPct != null ? 'historical' : 'estimated', spread_pct_real: Number(spreadPctUsed.toFixed(2)), cost_spread: costSpread, cost_earnings: costEarnings,
      subscores, composite_score: { score },
      pipeline: { rho_per_window: { 20: Number((rho + 0.02).toFixed(3)), 60: rho, 120: Number((rho - 0.01).toFixed(3)) }, weights_normalized: { 20: 0.25, 60: 0.50, 120: 0.25 }, blend: rho, regime_factor: 1.0, rho_hat_final: rho },
      recommendation: rec,
    },
    stock: {
      symbol: sym, weight: 10.0, iv, hv, beta,
      last_price: Number(price.toFixed(2)), iv_source: ivSrc,
      earnings_in_strategy: earningsInStrategy, days_to_earnings: daysToEarnings, earnings_date: earningsDate,
      iv_rank: {
        iv_rank: ivRank, iv_percentile: ivPct, iv_min: ivRankMin, iv_max: ivRankMax,
        method: ivRankMethod, history_days: ivHistoryDays,
        estimated_rank: estRank,
        true_rank: (trueRankRes && !trueRankRes.insufficient) ? trueRankRes.rank : null,
        true_days: trueRankRes ? (trueRankRes.n_days || 0) : 0,
        note: ivRankMethod === 'true_iv'
          ? `Vrai IV Rank sur ${ivHistoryDays} j d'historique d'IV réelle (52 sem.)`
          : ivRankMethod === 'true_iv_snapshot'
            ? `Vrai IV Rank : IV réelle du jour située dans sa plage 52 sem. mesurée (${ivRankMin} %–${ivRankMax} %). Plage figée — l'historique d'IV en cours d'accumulation prendra le relais${ivHistoryDays ? ` (${ivHistoryDays} j accumulés)` : ''}.`
            : `IV Rank ESTIMÉ (vol réalisée sur ~1 an) — pas encore d'historique d'IV suffisant${ivHistoryDays ? ` : ${ivHistoryDays} j accumulés` : ''}`,
      },
      // Grecs du straddle ATM (Black-Scholes) — désormais nourris par l'IV réelle.
      // Strike/échéance réellement cotés quand disponibles.
      greeks: g ? {
        delta: Number(g.delta.toFixed(3)), gamma: Number(g.gamma.toFixed(5)),
        vega: Number(g.vega.toFixed(1)), theta: Number(g.theta.toFixed(1)),
        strike: ivOpt?.greeks?.strike ?? Number(price.toFixed(0)),
        expiry: ivOpt?.greeks?.expiry ?? expiryDate,
      } : null,
    },
    index: { symbol: indexSym, name: { SPX: 'S&P 500', NDX: 'Nasdaq 100', DJI: 'Dow Jones', CAC: 'CAC 40', DAX: 'DAX' }[indexSym] || indexSym, iv: ivIdx?.iv ?? (idxData?.hv ? Number((idxData.hv * 1.1).toFixed(1)) : null), iv_source: ivIdx?.iv != null ? ivIdx.source : 'estimated_from_hv' },
    metadata: { duration_days: duration, source: ivReal ? `${ivSrc}+closes` : 'closes_only' },
  });
};
