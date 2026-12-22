// Moteur de risque d'une dispersion : SHORT straddle indice, LONG straddles composants. Maths PURES
// (aucun réseau), partagées par le Risk Lab, l'auto-chercheur et la checklist → un seul P&L sur tout
// le site.
//
// Chaque jambe est entièrement réévaluée en Black-Scholes, à strike fixe. L'ancien modèle donnait
// aux composants un « facteur de dispersion » linéaire en ρ, avec un équilibre et une corrélation de
// base écrits en dur (0,45) : dans un krach corrélé il faisait PERDRE les straddles achetés, alors
// qu'un straddle acheté gagne quand le titre s'effondre. C'est la jambe indice qui coûte.
//
// Modèle à un facteur, tous les titres corrélés à ρ entre eux (la convention de l'ancre Cboe) :
//     r_i = σ_i(√ρ·Z + √(1−ρ)·ε_i)   et   r_indice ≈ A·√ρ·Z   avec A = Σwσ de l'indice
//   → quand l'indice bouge de m, le titre i suit de β_i·m avec β_i = σ_i/A, plus un mouvement propre
//     de variance (1−ρ)σ_i²·t ;
//   → la valeur espérée d'un straddle face à ce mouvement propre est une formule de Black dont la
//     variance totale est « mouvement propre + variance restante » : exact, sans simulation.
// Si les titres réalisent leur volatilité implicite à la corrélation implicite, tout s'annule :
// c'est ce qui fait de ρ_impl le point d'équilibre (expectedPnL).

import { bsStraddle, normCdf } from './bs.js';
import { basketTerms } from './dispersion-math.js';

export const CONTRACT = 100;   // 1 contrat = 100 actions
const YEAR = 365, SIGMA_MIN = 0.02;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// Straddle dont le sous-jacent est lognormal à l'échéance : forward F, variance totale v.
export function blackStraddle(F, K, v) {
  if (!(v > 1e-12)) return Math.abs(F - K);
  const s = Math.sqrt(v), d1 = Math.log(F / K) / s + s / 2;
  return F * (2 * normCdf(d1) - 1) - K * (2 * normCdf(d1 - s) - 1);
}

// Grecs d'un straddle ACHETÉ, pour un contrat (strike = cours par défaut) :
//   premium $ · vega $/point d'IV · theta $/jour · gammaK : P&L gamma = gammaK·(ΔS/S)²
//   deltaSh en actions par action · delta1pct $ pour +1 % du sous-jacent.
export function straddleGreeks(S, ivPct, days, K = S) {
  const g = bsStraddle(S, K, Math.max(SIGMA_MIN, (ivPct || 0) / 100), Math.max(1, days || 30) / YEAR);
  if (!g) return null;
  return {
    premium: g.value * CONTRACT, vega: g.vega * 0.01 * CONTRACT, theta: g.thetaYr / YEAR * CONTRACT,
    gammaK: 0.5 * g.gamma * S * S * CONTRACT, deltaSh: g.delta, delta1pct: g.delta * S * 0.01 * CONTRACT,
  };
}

// Lots entiers d'une position vega-neutre. On n'achète pas 0,3 contrat : à 1 contrat d'indice, le
// plancher d'un lot par titre fait acheter plusieurs fois trop de vega. On prend le plus petit nombre
// de contrats d'indice qui laisse moins de 5 % de vega net, à défaut celui qui en laisse le moins.
export function vegaNeutralLots(idxVega, legs, maxIndex = 24) {
  let best = null;
  for (let n = 1; n <= maxIndex; n++) {
    const lots = legs.map(l => Math.max(1, Math.round(idxVega * n * l.w / l.vega)));
    const gap = Math.abs(lots.reduce((s, q, i) => s + q * legs[i].vega, 0) / (idxVega * n) - 1);
    if (!best || gap < best.gap) best = { nIndex: n, lots, gap };
    if (gap <= 0.05) break;
  }
  return best;
}

// Strike d'entrée utilisable ? Une vieille stratégie peut porter un niveau d'indice là où on cote l'ETF.
const strikeOf = (entry, S) => (entry > 0 && entry / S > 0.5 && entry / S < 2 ? entry : S);

/* Modèle de portefeuille.
     priceMap, volMap : cours et { iv_est, hv30, beta, sector } du jour. Un titre sans cours ou sans IV
       reprend ses valeurs d'entrée dans la stratégie (`fromEntry`) ; à défaut il est EXCLU et listé dans `missing`.
     anchor : réponse de /api/correlation/implied (rho_impl, terms) ou null ;
     rhoReal : corrélation réalisée mesurée des titres du panier entre eux, ou null ;
     rhoIndex : celle de l'indice (ses 20 plus gros poids), ou null. */
export function buildRiskModel({ tickers, weightMap = {}, priceMap = {}, volMap = {}, indexSym, indexPrice, indexIV, duration, strategy = null, anchor = null, rhoReal = null, rhoIndex = null }) {
  if (!(indexPrice > 0) || !(indexIV > 0)) return null;
  const entryOf = new Map(((strategy && strategy.components) || []).map(c => [c.ticker, c]));
  const missing = [], fromEntry = [], rows = [];
  for (const t of tickers) {
    const v = volMap[t] || {}, e = entryOf.get(t) || {};
    const price = priceMap[t] > 0 ? priceMap[t] : e.price, iv = v.iv_est > 0 ? v.iv_est : e.iv;
    if (!(price > 0) || !(iv > 0)) { missing.push(t); continue; }
    if (!(priceMap[t] > 0 && v.iv_est > 0)) fromEntry.push(t);
    rows.push({ ticker: t, price, strike: strikeOf(e.price, price), iv, hv: v.hv30 ?? e.hv ?? null, beta: v.beta ?? e.beta ?? null,
      sector: v.sector || e.sector || 'Autre', lots: e.nContracts || null, w: weightMap[t] > 0 ? weightMap[t] : null });
  }
  if (!rows.length) return null;

  const idxStrike = strikeOf(strategy && strategy.indexPrice, indexPrice);
  const idxG = straddleGreeks(indexPrice, indexIV, duration, idxStrike);
  // Poids inconnu : celui du plus petit titre connu (équipondéré si aucun).
  const wMin = Math.min(...rows.map(r => r.w ?? Infinity)), wOf = (r) => r.w ?? (isFinite(wMin) ? wMin : 1);
  const wSum = rows.reduce((s, r) => s + wOf(r), 0);
  const greeks = rows.map(r => straddleGreeks(r.price, r.iv, duration, r.strike));
  const fit = strategy ? null : vegaNeutralLots(idxG.vega, rows.map((r, i) => ({ w: wOf(r) / wSum, vega: greeks[i].vega })));
  const nIndex = strategy ? strategy.nIndex || 1 : fit.nIndex;
  const perTicker = rows.map((r, i) => ({
    ticker: r.ticker, price: r.price, strike: r.strike, iv: r.iv, hv: r.hv, beta: r.beta, sector: r.sector,
    weight: wOf(r) / wSum * 100, greeks: greeks[i],
    nContracts: r.lots || (fit ? fit.lots[i] : Math.max(1, Math.round(idxG.vega * nIndex * wOf(r) / wSum / greeks[i].vega))),
  }));

  const sum = (f) => perTicker.reduce((s, t) => s + f(t), 0);
  // A et B de l'indice complet (ancre). Sans ancre : le panier lui-même, en régime de grand indice (B = 0).
  const own = basketTerms(perTicker.map(t => ({ w: t.nContracts * t.greeks.vega, sigma: t.iv / 100 })));
  const terms = (anchor && anchor.terms) || { a: own ? own.a : perTicker[0].iv / 100, b: 0 };
  for (const t of perTicker) t.indexBeta = t.iv / 100 / terms.a;
  const rhoImpl = anchor && anchor.rho_impl > 0 ? anchor.rho_impl : null;
  const compVega = sum(t => t.greeks.vega * t.nContracts), idxVega = -idxG.vega * nIndex;
  const compTheta = sum(t => t.greeks.theta * t.nContracts), idxTheta = -idxG.theta * nIndex;   // short → theta positif
  const compDelta = sum(t => t.greeks.delta1pct * t.nContracts), idxDelta = -idxG.delta1pct * nIndex;
  const compPrem = sum(t => t.greeks.premium * t.nContracts), idxPrem = idxG.premium * nIndex;
  return {
    indexSym, indexPrice, indexIV, idxStrike, duration, nIndex, idxG, perTicker, missing, fromEntry,
    compVega, idxVega, netVega: compVega + idxVega,
    compTheta, idxTheta, netTheta: compTheta + idxTheta,
    compDelta, idxDelta, netDelta: compDelta + idxDelta,
    deltaHedge: (strategy && strategy.deltaHedge) || 'none',
    compPrem, idxPrem, netPremium: idxPrem - compPrem,
    avgIV: sum(t => t.iv) / perTicker.length,
    // Mouvement de l'indice, en %, qui consomme toute la prime de sa jambe à l'échéance.
    beIdx: idxG.premium / CONTRACT / indexPrice * 100,
    terms, rhoImpl, rhoReal, rhoIndex,
    // Corrélation de départ des simulations : mesurée sur le panier, sinon implicite ; sinon celle
    // que l'IV de l'indice et celles du panier impliquent. Jamais une constante.
    rhoBase: clamp(rhoReal ?? rhoImpl ?? (indexIV / 100 / terms.a) ** 2, 0.01, 0.95),
    hasStrategy: !!strategy,
  };
}

// P&L de chaque jambe par rapport à AUJOURD'HUI, dans `days` jours :
//   spot % (indice) · dIVidx, dIVcomp points d'IV · rho réalisée d'ici là · days jours écoulés.
// Pour chacune : [effet du cours et du temps, effet du choc d'IV, couverture en delta].
function legs(model, p) {
  const t = clamp(p.days || 0, 0, model.duration) / YEAR, total = model.duration / YEAR, left = total - t;
  const spot = p.spot || 0, idio = 1 - clamp(p.rho ?? model.rhoBase, 0, 1), hedge = model.deltaHedge || 'none';
  const leg = (S, K, ivPct, dIV, move, ownVar, lots, delta1pct) => {
    const s = ivPct / 100, F = S * move, q = lots * CONTRACT;
    const moved = blackStraddle(F, K, ownVar + s * s * left);
    const shocked = dIV ? blackStraddle(F, K, ownVar + Math.max(SIGMA_MIN, s + dIV / 100) ** 2 * left) : moved;
    return [q * (moved - blackStraddle(S, K, s * s * total)), q * (shocked - moved),
      hedge === 'legs' ? -lots * delta1pct * (move - 1) * 100 : 0];
  };
  const idx = leg(model.indexPrice, model.idxStrike, model.indexIV, p.dIVidx, 1 + spot / 100, 0, -model.nIndex, model.idxG.delta1pct);
  const comps = model.perTicker.map(c => leg(c.price, c.strike, c.iv, p.dIVcomp, (1 + spot / 100) ** c.indexBeta,
    idio * (c.iv / 100) ** 2 * t, c.nContracts, c.greeks.delta1pct));
  return { idx, comps, etfHedge: hedge === 'index' ? -model.netDelta * spot : 0 };
}

// P&L d'un scénario et sa décomposition (somme exacte = total). `deltaPnL` = gain ou perte de la
// couverture ; le delta non couvert est déjà dans le P&L des jambes.
export function scenarioPnL(model, p) {
  const { idx, comps, etfHedge } = legs(model, p);
  const col = (k) => comps.reduce((s, c) => s + c[k], 0);
  const idxPnL = idx[0], vegaIdxPnL = idx[1], dispPnL = col(0), vegaCompPnL = col(1), deltaPnL = idx[2] + col(2) + etfHedge;
  return { idxPnL, dispPnL, vegaIdxPnL, vegaCompPnL, vegaPnL: vegaIdxPnL + vegaCompPnL, deltaPnL,
    total: idxPnL + dispPnL + vegaIdxPnL + vegaCompPnL + deltaPnL };
}

// Le même P&L, jambe par jambe (somme = scenarioPnL.total).
export function legAttribution(model, p) {
  const { idx, comps, etfHedge } = legs(model, p), tot = (l) => l[0] + l[1] + l[2];
  return {
    indexLeg: { label: (model.indexLabel || model.indexSym) + ' (short)', logo: null, sector: 'Indice', value: tot(idx) },
    comps: model.perTicker.map((t, i) => ({ label: t.ticker, logo: t.ticker, sector: t.sector, value: tot(comps[i]) })),
    hedgeLeg: model.deltaHedge === 'index' ? { label: 'Couverture Δ', logo: null, sector: 'Couverture', value: etfHedge } : null,
  };
}

// P&L ESPÉRÉ dans `days` jours si chaque titre réalise sa volatilité implicite et que la corrélation
// moyenne de l'INDICE vaut `rho`. Les composants sont alors neutres : tout vient de l'indice, qui bouge
// plus ou moins que ce qu'on a vendu. Nul à la corrélation implicite. null sans ancre d'indice.
// ⚠️ `rho` est celle de l'indice (model.rhoIndex), pas celle des titres du panier entre eux
// (model.rhoReal) : quatre valeurs technologiques très liées ne rendent pas l'indice plus volatil.
export function expectedPnL(model, rho, days = model.duration) {
  if (model.rhoImpl == null) return null;
  const { a, b } = model.terms, g = (r) => b + r * (a * a - b), v = (model.indexIV / 100) ** 2, t = days / YEAR;
  const K = model.idxStrike, S = model.indexPrice, total = model.duration / YEAR;
  return -model.nIndex * CONTRACT * (blackStraddle(S, K, v * g(rho) / g(model.rhoImpl) * t + v * (total - t)) - blackStraddle(S, K, v * total));
}

// Scénarios de référence du site. Sans `days`, on se place à mi-vie.
export const SCENARIOS = [
  { name: 'Sell-off corrélé',    risk: 'critique', tone: 'neg',  params: { spot: -6, dIVidx: 18, dIVcomp: 8, rho: 0.92, days: 5 } },
  { name: 'Dispersion réalisée', risk: 'faible',   tone: 'pos',  params: { spot: 1.5, dIVidx: -3, dIVcomp: 4, rho: 0.25 } },
  { name: 'Marché calme',        risk: 'modéré',   tone: 'warn', params: { spot: 0, dIVidx: -3, dIVcomp: -3, rho: 0.74 } },
];
export const scenarioParams = (s, model) => ({ ...s.params, days: Math.min(model.duration, s.params.days ?? Math.round(model.duration / 2)) });
