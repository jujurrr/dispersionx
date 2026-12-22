// Problème n°3 — des données inventées présentées comme réelles.
//
// Checklist toujours cochée, sinusoïde en guise de volatilité historique, colonnes du Builder tirées d'un
// hachage du symbole, cours fabriqués à la moindre panne. Règle verrouillée ici : une donnée qu'on n'a
// pas vaut null, s'affiche comme telle, et se redemande.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import * as E from '../api/_lib/risk-engine.js';
import '../js/lib/premium.js';
import '../js/lib/trade-checklist.js';
import '../js/lib/corr-cost-data.js';
import { browser, fixture, mount, source, SCORE_LIBS } from './_helpers.js';

const B = fixture('basket'), T = Object.keys(B.names);
const files = (dir) => readdirSync(new URL('../' + dir, import.meta.url), { withFileTypes: true }).flatMap(f => (f.isDirectory() ? files(`${dir}/${f.name}`) : /\.jsx?$/.test(f.name) ? [`${dir}/${f.name}`] : []));
const code = (f) => source(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

/* ── 1. Plus aucun générateur de fausses données ─────────────────────────── */

test('le code servi ne contient plus de données de démonstration', () => {
  for (const f of [...files('js'), ...files('src')]) {
    assert.doesNotMatch(code(f), /DXMock|DXData|synthVol|fakeQuote|scoreFor\b|is_fallback/, f);
    assert.doesNotMatch(code(f), /Math\.(sin|cos)\(i \*/, `${f} : courbe fabriquée`);
  }
  const data = code('js/data.js');
  assert.doesNotMatch(data, /iv_est|hv30|price:|score:|rho/, 'js/data.js ne porte plus aucun chiffre de marché');
});

/* ── 2. Une panne donne « rien », et on redemande ────────────────────────── */

test('service injoignable : null ou vide, jamais un chiffre ; puis tout revient', async () => {
  let up = false; const asked = [];
  const win = browser(['js/data.js', 'js/api.js'], { win: { DXStore: { getRhoImpl: () => 0.16 } }, fetch: async (url) => {
    asked.push(url);
    if (!up) throw new Error('réseau coupé');
    return { ok: true, status: 200, json: async () => (/implied/.test(url) ? { rho_impl: 0.16 } : { scoring: { score_v2: 41, score: 41, score_model: 'V2' } }) };
  } });
  const A = win.DXApi;
  assert.equal(await A.getSnapshot('SPX'), null);
  assert.equal(await A.getComponents('SPX'), null);
  assert.equal((await A.batchQuotes(['KO'])).length, 0, 'KO valait 812 $ ici');
  assert.equal(await A.getCorrelation(['KO', 'XOM'], 'SPX'), null);
  assert.equal(await A.getBatchVol(['KO'], 'SPX'), null);
  assert.equal(await A.impliedCorrelation('SPX', ['KO', 'XOM'], [1, 1], 30), null);
  await assert.rejects(A.autoScore('SPX', 'KO', 30));
  up = true;   // l'échec n'a été mis en cache nulle part
  assert.equal((await A.autoScore('SPX', 'KO', 30)).scoring.score_v2, 41);
  assert.equal((await A.impliedCorrelation('SPX', ['KO', 'XOM'], [1, 1], 30)).rho_impl, 0.16);
});

test('un panier de plus de 20 titres arrive entier, avec sa vraie courbe de volatilité', async () => {
  const win = browser(['js/data.js', 'js/api.js'], { fetch: async (url, o) => {
    const t = JSON.parse(o.body).tickers;
    assert.ok(t.length <= 20);
    return { ok: true, json: async () => ({ results: t.map(ticker => ({ ticker, hv30: 20 })), basket_hv: [{ d: '2026-12-21', hv: t.length === 20 ? 30 : 60, n: t.length }] }) };
  } });
  const r = await win.DXApi.getBatchVol(Array.from({ length: 25 }, (_, i) => 'T' + i), 'SPX');
  assert.equal(r.results.length, 25);
  assert.equal(r.basket_hv[0].hv, (30 * 20 + 60 * 5) / 25, 'chaque lot pèse son nombre de titres');
});

test('listes d’exemple et listes d’invité : aucun score enregistré à leur place', () => {
  const L = browser(['js/data.js']).DXLocalLists, l = L.createList('x', 'SPX', '');
  L.addListItem(l.id, 'ZZZ', null);
  for (const list of L.lists) for (const i of list.items) assert.equal(i.score, undefined, `${i.ticker} : score ${i.score}`);
  // Un visiteur d'avant a encore les scores de démonstration dans son navigateur.
  const win = browser([]); win.localStorage.setItem('dx-lists', JSON.stringify([{ id: 'a', name: 'x', avg_score: 78, items: [{ ticker: 'NVDA', score: 84, score_data: null }] }]));
  const again = browser(['js/data.js'], { win: { localStorage: win.localStorage } }).DXLocalLists.lists[0];
  assert.deepEqual([again.avg_score, again.items[0].score, again.items[0].ticker], [undefined, undefined, 'NVDA']);
});

/* ── 3. Les écrans ───────────────────────────────────────────────────────── */

test('Volatility Lab : la courbe est la moyenne réelle des titres, les absents sont nommés', async () => {
  let drawn = null;
  const hist = Array.from({ length: 40 }, (_, i) => ({ d: `2026-11-${i}`, hv: 20 + i / 10, n: i < 5 ? 1 : 2 }));
  const win = browser(['js/screens/VolatilityLab.jsx'], { api: {
    getList: () => Promise.resolve({ name: 'L', index_symbol: 'SPX', items: ['KO', 'MC.PA', 'ZZZ'].map(ticker => ({ ticker })) }),
    getBatchVol: () => Promise.resolve({ basket_hv: hist, results: [
      { ticker: 'KO', hv30: 15.8, hv60: 18.2, hv90: 17.2, iv_est: 16.5, iv_src: 'alpaca', spread: 0.7, term: [{ dte: 30, iv: 16.5 }, { dte: 60, iv: 20.5 }] },
      { ticker: 'MC.PA', hv30: 23.9, hv60: 23.3, hv90: 24, iv_est: 26.8, iv_src: 'hv_estimate', spread: null, term: null }, { ticker: 'ZZZ', error: 'no_data' }] }),
  } });
  const real = win.React.createElement;
  win.React = { ...win.React, createElement: (c, p, ...k) => { if (p && p.refLine !== undefined && p.points) drawn = p.points; return real(c, p, ...k); } };
  const s = await mount(win.VolatilityLab, { moduleCtx: { listId: 'L' }, onModuleCtx() {}, lists: [], mode: 'Avancé' });
  assert.deepEqual([...drawn], hist.slice(5).map(p => p.hv), 'jours où tout le panier a coté');
  assert.match(s.text(), /absents des moyennes : ZZZ/);
  assert.match(s.text(), /≈ 26\.8/, 'IV estimée signalée');
  assert.match(s.text(), /17\.2%/, 'colonne HV 90 j remplie');
  await s.unmount();
});

const priced = (missing = []) => ({
  getList: () => Promise.resolve({ id: 'L', index_symbol: 'SPX', items: T.map(ticker => ({ ticker })) }),
  getSnapshot: () => Promise.resolve({ etf: 'SPY', etf_price: B.index.price, iv_est: B.index.iv }), getMarketCaps: () => Promise.resolve(null),
  batchQuotes: (t) => Promise.resolve(t.filter(x => !missing.includes(x)).map(ticker => ({ ticker, price: String(B.names[ticker].price) }))),
  getBatchVol: (t) => Promise.resolve({ results: t.map(ticker => ({ ticker, iv_est: B.names[ticker].iv, iv_src: 'alpaca' })) }),
  getIndex: () => Promise.resolve(null), impliedCorrelation: () => Promise.resolve({ rho_impl: B.rho_impl, terms: B.terms, per_name: [] }), saveStrategy() {},
  getComponents: () => Promise.resolve(T.map(ticker => ({ ticker, weight: B.names[ticker].weight, sector: B.names[ticker].sector }))),
});
const CONSTRUCTION = ['js/data.js', ...SCORE_LIBS, 'js/screens/RiskLab.jsx', 'js/screens/Construction.jsx'];

test('Construction : un titre sans cours est écarté et nommé, pas dimensionné à 100 $', async () => {
  const win = browser(CONSTRUCTION, { api: priced(['XOM']) });
  let saved = null; win.DXApi.saveStrategy = (id, s) => { saved = s; };
  const s = await mount(win.Construction, { listId: 'L', embedded: true, moduleCtx: {}, lists: [], onNav() {}, mode: 'Avancé' });
  assert.match(s.text(), /Absents du dimensionnement[^.]*XOM/);
  assert.ok(saved.components.length === T.length - 1 && saved.components.every(c => c.ticker !== 'XOM' && c.price === B.names[c.ticker].price));
  await s.unmount();
});

test('Construction : ni cours ni liste → rien à dimensionner, et rien d’enregistré', async () => {
  for (const [api, msg] of [[{ ...priced(), getSnapshot: () => Promise.resolve(null) }, /indisponibles pour le moment/], [{ ...priced(), getList: () => Promise.resolve({ index_symbol: 'SPX', items: [] }) }, /liste est vide/]]) {
    let saved = 0; const win = browser(CONSTRUCTION, { api: { ...api, saveStrategy: () => saved++ } });
    const s = await mount(win.Construction, { listId: 'L', embedded: true, moduleCtx: {}, lists: [], onNav() {}, mode: 'Avancé' });
    assert.match(s.text(), msg);
    assert.equal(saved, 0);
    await s.unmount();
  }
});

/* ── 4. La checklist ─────────────────────────────────────────────────────── */

const { buildChecklist } = globalThis.DXTradeChecklist, spreads = globalThis.DXCostComp, money = (n) => Math.round(n) + ' $';
const model = (extra = {}) => Object.assign(E.buildRiskModel({ tickers: T, indexSym: 'SPX', indexPrice: B.index.price, indexIV: B.index.iv, duration: 30, anchor: { rho_impl: 0.3, terms: B.terms }, rhoReal: 0.2, rhoIndex: 0.2,
  priceMap: Object.fromEntries(T.map(t => [t, B.names[t].price])), volMap: Object.fromEntries(T.map(t => [t, { iv_est: B.names[t].iv, sector: B.names[t].sector }])) }), { indexEtf: 'SPY', indexLabel: 'SPY (SPX)', ivEstimated: [] }, extra);
const strategy = { index: 'SPX', nIndex: 5, sizingMethod: 'vega_neutral', deltaHedge: 'index', expiry: '2027-01-15', components: T.map(ticker => ({ ticker })), portfolio: { netVega: 20, idxVega: 1500 } };
const review = (o) => buildChecklist({ strategy, model: model(), earnings: { events: [], failed: [] }, dte: 24, engine: E, spreads, money, ...o });
const all = (r) => [...r.data, ...r.construction, ...r.risk], find = (r, re) => all(r).find(c => re.test(c.label));

test('checklist sans stratégie : bloquante, sans un seul ✓', () => {
  for (const s of [null, { components: [] }]) {
    const r = review({ strategy: s, model: null });
    assert.deepEqual([r.summary.n_ok, r.summary.n_fail], [0, 1]);
  }
});

test('checklist : chaque ligne suit la mesure', () => {
  assert.equal(find(review(), /Prime de corrélation/).status, 'ok');
  assert.equal(find(review({ model: model({ rhoReal: 0.42 }) }), /Prime de corrélation du panier négative : −12\.0/).status, 'warn');
  assert.equal(find(review(), /Vega net : 1 %/).status, 'ok');
  assert.equal(find(review({ strategy: { ...strategy, portfolio: { netVega: 600, idxVega: 1500 } } }), /Vega net : 40 %/).status, 'warn');
  const er = review({ earnings: { events: [{ symbol: 'AAPL', date: '2027-01-08' }, { symbol: 'NVDA', date: '2027-02-20' }], failed: [] } });
  assert.match(find(er, /1 résultat d’entreprise/).detail, /AAPL le 08\/01/);
  assert.deepEqual(er.earningsBefore, ['AAPL'], 'celui de NVDA tombe après l’échéance');
  assert.equal(find(review({ dte: 0 }), /Échéance aujourd’hui/).status, 'fail');
  const past = review({ dte: 0, expired: true, model: null });
  assert.deepEqual(all(past).map(c => [c.status, c.label]), [['fail', 'Échéance dépassée']], 'échue : un seul motif, pas « cours indisponibles »');
  // Le gain espéré suit la corrélation de l'INDICE ; celle des titres du panier entre eux n'y change rien.
  const cost = (o) => find(review({ model: model(o) }), /coût d’exécution/i);
  assert.equal(cost({ rhoIndex: 0.55 }).status, 'warn');
  assert.equal(cost({ rhoReal: 0.9 }).detail, cost({ rhoReal: 0.1 }).detail);
  assert.notEqual(cost({ rhoIndex: 0.1 }).detail, cost({ rhoIndex: 0.2 }).detail);
  const so = review().selloff, m = model();
  assert.equal(so.pnl, E.scenarioPnL(m, E.scenarioParams(E.SCENARIOS[0], m)).total, 'même krach que le Risk Lab');
});

test('checklist : une donnée absente se vérifie à la main, elle ne se coche pas', () => {
  const r = review({ earnings: null, model: model({ rhoImpl: null }), spreads: {} });
  for (const re of [/Calendrier des résultats/, /Prime de corrélation non mesurable/, /Coût d’exécution non mesuré/]) assert.equal(find(r, re).status, 'manual');
  assert.equal(find(review({ earnings: { events: [], failed: ['KO', 'AAPL'] } }), /Calendrier/).status, 'manual', 'appel échoué ≠ aucun résultat');
  assert.equal(find(review({ model: null }), /Cours ou volatilité indisponibles/).status, 'fail');
  assert.equal(find(review({ model: model({ ivEstimated: ['MC.PA'] }) }), /Volatilité implicite estimée/).status, 'warn');
});

test('écran Checklist : un point bloquant empêche la mise en suivi', async () => {
  const win = browser(['js/data.js', 'js/lib/trade-checklist.js', 'js/lib/corr-cost-data.js', ...SCORE_LIBS, 'js/screens/RiskLab.jsx', 'js/screens/Checklist.jsx'], { api: { ...priced(), earningsCalendar: () => Promise.resolve({ events: [], failed: [] }), getCorrelation: () => Promise.resolve({ rho_real: 0.2 }) } });
  const s = await mount(win.Checklist, { listId: 'L', onNav() {}, addToast() {}, mode: 'Avancé', pro: true });
  assert.match(s.text(), /Aucune stratégie construite/);
  s.container.querySelectorAll('label > div').forEach(d => d.click());
  await s.settle();
  assert.equal([...s.container.querySelectorAll('button')].find(b => /Suivre cette stratégie/.test(b.textContent)).disabled, true);
  await s.unmount();
});
