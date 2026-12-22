// Problème n°1 — le Risk Lab se trompait de sens dans un krach.
//
// Dans « Sell-off corrélé », les straddles ACHETÉS perdaient 33 000 $ là où Black-Scholes donne un
// gain, et l'équilibre de corrélation était une constante. Ces tests confrontent le moteur à de vrais
// krachs (options cotées, 2020-2025), puis à des invariants qu'aucun modèle juste ne peut violer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../api/_lib/risk-engine.js';
import { bsStraddle } from '../api/_lib/bs.js';
import { browser, fixture, mount, source, SCORE_LIBS } from './_helpers.js';

const B = fixture('basket'), WEEKS = fixture('crash-weeks').weeks;
const T = Object.keys(B.names), col = (f) => Object.fromEntries(T.map(t => [t, f(B.names[t])]));
const real = (extra = {}) => E.buildRiskModel({
  tickers: T, priceMap: col(n => n.price), volMap: col(n => ({ iv_est: n.iv, sector: n.sector })), indexSym: 'SPX',
  indexPrice: B.index.price, indexIV: B.index.iv, duration: 30, anchor: { rho_impl: B.rho_impl, terms: B.terms }, ...extra,
});
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} attendu ${b}, obtenu ${a} (± ${tol})`);

/* ── 1. Les vrais krachs ─────────────────────────────────────────────────── */

// Chaque semaine où le S&P a perdu 4 % ou plus : P&L « réel » = chaque straddle réévalué au vrai cours et
// à la vraie IV d'arrivée. Le moteur, lui, ne reçoit que l'indice, la hausse moyenne d'IV et la ρ de la semaine.
const crash = WEEKS.map(w => {
  const names = Object.keys(w.names), [move, iv0, iv1] = w.index, left = (30 - w.days) / 365;
  const m = E.buildRiskModel({ tickers: names, priceMap: Object.fromEntries(names.map(t => [t, 100])), volMap: Object.fromEntries(names.map(t => [t, { iv_est: w.names[t][1] }])),
    indexSym: 'SPX', indexPrice: 100, indexIV: iv0, duration: 30, anchor: w });
  const reval = ([r, a, b]) => 100 * (E.blackStraddle(100 + r, 100, (b / 100) ** 2 * left) - E.blackStraddle(100, 100, (a / 100) ** 2 * 30 / 365));
  const comp = m.perTicker.reduce((s, c) => s + c.nContracts * reval(w.names[c.ticker]), 0), idx = -m.nIndex * reval(w.index);
  const z = names.map(t => w.names[t][0] / (w.names[t][1] * Math.sqrt(w.days / 365))), n = z.length, sum = z.reduce((a, b) => a + b, 0), sq = z.reduce((a, b) => a + b * b, 0);
  const p = { spot: move, dIVidx: iv1 - iv0, dIVcomp: m.perTicker.reduce((s, c) => s + c.nContracts * c.greeks.vega * (w.names[c.ticker][2] - w.names[c.ticker][1]), 0) / m.compVega,
    rho: Math.max(0, Math.min(1, (sum * sum - sq) / ((n - 1) * sq))), days: w.days };
  const r = E.scenarioPnL(m, p);
  return { week: w.week, real: { comp: comp / m.compVega, idx: idx / m.compVega }, engine: { comp: (r.dispPnL + r.vegaCompPnL) / m.compVega, idx: (r.idxPnL + r.vegaIdxPnL) / m.compVega } };
});

test('dans chacun des krachs réels, les straddles achetés gagnent et la jambe indice perd', () => {
  assert.ok(crash.length >= 12, 'février-mars 2020, 2022, 2024 et avril 2025 sont couverts');
  for (const c of crash) {
    assert.ok(c.real.comp > 0 && c.real.idx < 0, `${c.week} : la réalité elle-même`);
    assert.ok(c.engine.comp > 0, `${c.week} : le moteur fait gagner les straddles achetés (${c.engine.comp.toFixed(1)})`);
    assert.ok(c.engine.idx < 0, `${c.week} : la jambe vendue perd`);
  }
});

test('… et l’ampleur suit : moins de 3 points de vega d’écart en moyenne', () => {
  const gap = crash.reduce((s, c) => s + Math.abs(c.engine.comp - c.real.comp), 0) / crash.length;
  assert.ok(gap < 3, `écart moyen ${gap.toFixed(2)} pts (l’ancien moteur : une vingtaine et plus)`);
  for (const c of crash) near(c.engine.idx, c.real.idx, 0.01, c.week);   // une seule jambe : aucun aléa
});

test('« Sell-off corrélé » sur le dernier panier réel : le bon sens, jambe par jambe', () => {
  const m = real(), p = E.scenarioParams(E.SCENARIOS[0], m), r = E.scenarioPnL(m, p);
  assert.ok(r.dispPnL + r.vegaCompPnL > 0, 'les straddles achetés gagnent');
  assert.ok(r.idxPnL + r.vegaIdxPnL < 0, 'la jambe indice perd');
  for (const c of E.legAttribution(m, p).comps) assert.ok(c.value > 0, `${c.label} : ${c.value.toFixed(0)} $`);
});

/* ── 2. Invariants ───────────────────────────────────────────────────────── */

test('rien ne bouge, rien ne passe : P&L nul', () => {
  for (const deltaHedge of ['none', 'index', 'legs']) near(E.scenarioPnL({ ...real(), deltaHedge }, { spot: 0, days: 0 }).total, 0, 1e-6);
});

test('la décomposition et l’attribution par jambe redonnent toujours le total', () => {
  for (const deltaHedge of ['none', 'index', 'legs']) for (const p of [{ spot: -6, dIVidx: 18, dIVcomp: 8, rho: 0.9, days: 5 }, { spot: 3, dIVidx: -40, dIVcomp: -4, rho: 0.1, days: 30 }, { spot: 0, days: 12 }]) {
    const m = { ...real(), deltaHedge }, r = E.scenarioPnL(m, p), a = E.legAttribution(m, p);
    near(r.idxPnL + r.dispPnL + r.vegaIdxPnL + r.vegaCompPnL + r.deltaPnL, r.total, 1e-6);
    near(a.indexLeg.value + a.comps.reduce((s, c) => s + c.value, 0) + (a.hedgeLeg ? a.hedgeLeg.value : 0), r.total, 1e-6, deltaHedge);
  }
});

test('à l’échéance, la jambe indice vaut exactement prime − mouvement', () => {
  const m = real();
  for (const spot of [-8, -2, 0, 5]) near(E.scenarioPnL(m, { spot, days: 30 }).idxPnL, m.idxPrem - m.nIndex * 100 * m.indexPrice * Math.abs(spot) / 100, 1e-6);
});

test('la formule fermée est la moyenne d’une simulation du mouvement propre', () => {
  let seed = 42; const u = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const S = 100, K = 104, v = 0.09 * 10 / 365, left = 0.1225 * 20 / 365; let sum = 0; const N = 40000;
  for (let i = 0; i < N; i++) { const z = Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u()); sum += bsStraddle(S * Math.exp(z * Math.sqrt(v) - v / 2), K, Math.sqrt(left * 365 / 20), 20 / 365).value; }
  near(E.blackStraddle(S, K, v + left), sum / N, 0.06);
});

test('les grecs sont les dérivées du prix', () => {
  const g = E.straddleGreeks(100, 30, 30, 97), P = (S, iv, d) => E.straddleGreeks(S, iv, d, 97).premium;
  near(g.vega, (P(100, 30.5, 30) - P(100, 29.5, 30)), 0.01);
  near(g.theta, (P(100, 30, 29.5) - P(100, 30, 30.5)), 0.01);
  near(g.delta1pct, (P(100.5, 30, 30) - P(99.5, 30, 30)), 0.05);
});

test('la couverture annule la sensibilité aux petits mouvements', () => {
  // Cours éloignés des strikes d’entrée : la position a un vrai delta.
  const strategy = { nIndex: 10, indexPrice: B.index.price * 1.05, components: T.map(t => ({ ticker: t, nContracts: 6, price: B.names[t].price * 0.93 })) };
  const tilt = (deltaHedge) => { const m = { ...real({ strategy }), deltaHedge }; return Math.abs(E.scenarioPnL(m, { spot: 0.5 }).total - E.scenarioPnL(m, { spot: -0.5 }).total); };
  assert.ok(tilt('legs') < 0.05 * tilt('none'), `non couvert ${tilt('none').toFixed(0)} $, couvert ${tilt('legs').toFixed(0)} $`);
});

test('le point d’équilibre EST la corrélation implicite, et plus de corrélation coûte toujours plus', () => {
  const m = real();
  near(E.expectedPnL(m, m.rhoImpl), 0, 1e-6);
  let prev = Infinity;
  for (const rho of [0, 0.05, 0.1, 0.2, 0.4, 0.6, 0.9]) { const x = E.expectedPnL(m, rho); assert.ok(x < prev, `ρ ${rho}`); prev = x; }
});

test('sans ancre, aucun point d’équilibre inventé ; la corrélation de départ est mesurée', () => {
  assert.equal(E.expectedPnL(real({ anchor: null }), 0.3), null);
  assert.equal(real({ rhoReal: 0.27 }).rhoBase, 0.27);
  assert.equal(real().rhoBase, B.rho_impl);
  assert.doesNotMatch(source('js/screens/RiskLab.jsx') + source('api/_lib/risk-engine.js'), /rho\w*: 0\.(45|55)\b/);
});

test('une position vega-neutre l’est vraiment, en lots entiers', () => {
  const m = real();
  assert.ok(Math.abs(m.netVega / m.idxVega) < 0.1, `vega net ${(m.netVega / -m.idxVega * 100).toFixed(1)} %`);
  assert.ok(m.nIndex > 1, 'à un seul contrat, le plancher d’un lot par titre rend le panier fortement acheteur de vega');
});

test('titre sans cours : exclu et nommé, jamais 100 $ ; repris à l’entrée si la stratégie le connaît', () => {
  const priceMap = col(n => n.price); delete priceMap[T[0]];
  const m = real({ priceMap });
  assert.deepEqual(m.missing, [T[0]]);
  assert.ok(m.perTicker.every(t => t.ticker !== T[0]));
  const s = real({ priceMap, strategy: { nIndex: 1, components: T.map(t => ({ ticker: t, nContracts: 1, price: B.names[t].price, iv: B.names[t].iv })) } });
  assert.deepEqual([s.missing, s.fromEntry], [[], [T[0]]]);
  assert.equal(real({ indexIV: null }), null, 'sans IV d’indice, pas de modèle');
});

/* ── 3. Les écrans ───────────────────────────────────────────────────────── */

const strategy = { listId: 'L', index: 'SPX', indexEtf: 'SPY', indexPrice: B.index.price, duration: 30, builtAt: new Date().toISOString(), nIndex: real().nIndex, sizingMethod: 'vega_neutral', deltaHedge: 'none',
  components: real().perTicker.map(t => ({ ticker: t.ticker, nContracts: t.nContracts, price: t.price, iv: t.iv })), portfolio: {} };
const api = {
  getSnapshot: () => Promise.resolve({ etf: 'SPY', etf_price: B.index.price, iv_est: B.index.iv }),
  batchQuotes: (t) => Promise.resolve(t.map(ticker => ({ ticker, price: String(B.names[ticker].price) }))),
  getBatchVol: (t) => Promise.resolve({ results: t.map(ticker => ({ ticker, iv_est: B.names[ticker].iv, iv_src: 'alpaca', hv30: 25, beta: 1 })) }),
  getCorrelation: () => Promise.resolve({ rho_real: 0.27 }), getList: () => Promise.resolve({ items: [] }), getIndex: () => Promise.resolve(null),
  getComponents: () => Promise.resolve(T.map(ticker => ({ ticker, weight: B.names[ticker].weight, sector: B.names[ticker].sector }))),
  impliedCorrelation: () => Promise.resolve({ rho_impl: B.rho_impl, terms: B.terms }),
};
const PROXY = { DXProxy: { tradableIndex: (sn) => ({ etf: sn.etf, price: sn.etf_price }) } };

test('écran Risk Lab : le krach est décrit dans le bon sens, aux chiffres du moteur', async () => {
  const win = browser([...SCORE_LIBS, 'js/screens/DXChart.jsx', 'js/screens/RiskLab.jsx'], { api, win: PROXY });
  win.localStorage.setItem('dx-strategy-L', JSON.stringify(strategy));
  const s = await mount(win.RiskLab, { listId: 'L', onNav() {}, mode: 'Avancé', lists: [], pro: true });
  const { model } = await win.DXRisk.loadModel({ listId: 'L', strategy, indexSym: 'SPX' });
  const r = E.scenarioPnL(model, E.scenarioParams(E.SCENARIOS[0], model));
  assert.ok(s.text().includes('straddles achetés gagnent ' + win.DXRisk.fmtMoney(r.dispPnL + r.vegaCompPnL)));
  assert.match(s.text(), /jambe indice vendue perd −/);
  assert.ok(s.text().includes(`nul à la corrélation implicite (${B.rho_impl.toFixed(2)})`));
  assert.match(s.text(), /Corrélation de l'indice vendue moins cher/);   // 0,27 réalisée contre l’ancre du jour
  assert.match(s.text(), /Panier peu dispersé/);
  await s.unmount();
});

test('marché injoignable : le Risk Lab le dit, sans afficher de chiffre', async () => {
  const win = browser([...SCORE_LIBS, 'js/screens/RiskLab.jsx'], { api: { ...api, getSnapshot: () => Promise.resolve(null), batchQuotes: () => Promise.resolve([]), getBatchVol: () => Promise.resolve(null), getCorrelation: () => Promise.resolve(null) }, win: PROXY });
  const bare = { ...strategy, indexPrice: undefined, components: strategy.components.map(({ ticker, nContracts }) => ({ ticker, nContracts })) };
  win.localStorage.setItem('dx-strategy-L', JSON.stringify(bare));
  const s = await mount(win.RiskLab, { listId: 'L', onNav() {}, mode: 'Avancé', lists: [] });
  assert.match(s.text(), /indisponibles pour le moment/);
  assert.doesNotMatch(s.text(), /\$/);
  await s.unmount();
});

test('l’auto-chercheur affiche les mêmes scénarios que le Risk Lab', () => {
  const win = browser(['js/lib/corr-cost-data.js', 'js/screens/RiskLab.jsx', 'js/screens/OpportunityFinder.jsx'], { api, win: PROXY });
  const members = T.slice(0, 10), ctx = { index: 'SPX', indexEtf: 'SPY', indexPrice: B.index.price, indexIV: B.index.iv, price: col(n => n.price), ivAny: col(n => n.iv), hv: {}, beta: {}, sector: {}, anchor: { rho_impl: B.rho_impl, terms: B.terms } };
  const risk = win.oppRisk({ members, rhoReal: 0.2 }, ctx, 30), m = real({ tickers: members, rhoReal: 0.2 });
  assert.deepEqual(risk.scen.map(s => s.pnl), E.SCENARIOS.map(s => Math.round(E.scenarioPnL(m, E.scenarioParams(s, m)).total)));
  assert.equal(risk.nIndex, m.nIndex);
});
