// Prime de corrélation : UN verdict, le même sur tous les écrans, dans le baromètre et pour les alertes.
// « Favorable » commençait à 2 points dans une liste, 3 dans le Correlation Lab, 5 sur le Dashboard et
// 6 sur les jauges. Contrôlé écran par écran, avec la prime réelle du Nasdaq le 22/12/2026 (+4,3 points).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { browser, mount, source, SCORE_LIBS } from './_helpers.js';
import '../js/lib/premium.js';
import '../js/lib/trade-checklist.js';
import { correlationVerdict } from '../api/_lib/implied-corr.js';

const { verdict, COST_PTS } = globalThis.DXPremium;
const PRIMES = [[-9.8, 'Défavorable'], [0, 'Défavorable'], [0.4, 'Neutre'], [2.9, 'Neutre'], [3, 'Favorable'], [4.3, 'Favorable'], [12, 'Favorable']];
const REAL = 0.3, implied = (p) => REAL + p / 100;

const COMPS = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'TSLA', 'AVGO', 'COST', 'NFLX', 'AMD', 'PEP'].map(ticker => ({ ticker, weight: 5 }));
const api = (p) => ({
  getIndices: async () => [{ symbol: 'NDX' }], getIndex: async () => ({ symbol: 'NDX' }), getSnapshot: async () => ({ iv_est: 18 }), getComponents: async () => COMPS,
  batchQuotes: async () => [], getListAudit: async () => [], getList: async () => ({ id: 'L1', name: 'x', index_symbol: 'NDX', items: [{ ticker: 'AAPL' }, { ticker: 'MSFT' }] }),
  impliedCorrelation: async () => ({ rho_impl: implied(p) }), getCorrelation: async () => ({ rho_real: REAL }),
  autoScore: async () => ({ scoring: { score_model: 'V1', score_v1: 50, score: 50, alt_idio: 1, alt_cost: 1 }, stock: { iv: 30, hv: 28, beta: 1 } }), localStrategies: () => [],
});

test('seuil unique, jugé sur le chiffre affiché', () => {
  for (const [p, label] of PRIMES) assert.equal(verdict(p).label, label, p + ' pts');
  assert.equal(verdict(2.96).label, 'Favorable', 's’affiche « +3,0 »'); assert.equal(verdict(0.04).label, 'Défavorable', 's’affiche « 0,0 »');
  assert.equal(verdict(null), null); assert.equal(verdict(NaN), null);
});

test('jauge, liste et Dashboard : même verdict pour la même prime', async () => {
  for (const [p, label] of PRIMES) {
    const lab = browser(['js/lib/corr-baseline-data.js', 'js/screens/CorrelationLab.jsx'], { api: {} });
    const gauge = await mount(lab.PrimeGauge, { implied: implied(p), realized: REAL });
    assert.match(gauge.text(), new RegExp(label + '(?!.*(Favorable|Neutre))'), `jauge à ${p}`); await gauge.unmount();

    const lists = browser([...SCORE_LIBS, 'js/screens/ListDetail.jsx'], { api: api(p) });
    const list = await mount(lists.ListDetail, { listId: 'L1', onNav() {}, addToast() {}, mode: 'Avancé', duration: 30 }); await list.settle(20);
    assert.match(list.text(), new RegExp(label + ' — '), `liste à ${p}`); await list.unmount();

    const dash = browser([...SCORE_LIBS, 'js/screens/Dashboard.jsx'], { api: api(p), fetch: async () => Response.json({ iv: 18, iv_atm: 18, hv30: 15 }), win: { DXIndices: [{ symbol: 'SPX', name: 'S&P 500' }] } });
    const ui = await mount(dash.Dashboard, { onNav() {}, lists: [], mode: 'Avancé', moduleCtx: {} }); await ui.settle(40);
    const want = { Favorable: 'Favorable', Neutre: 'Mitigé', Défavorable: 'Prudence' }[label];   // marché calme : IV 18 %
    assert.match(ui.text(), new RegExp('S&P 500' + want), `régime à ${p}`);
    assert.match(ui.text(), new RegExp('Signal global SPX: ' + want), `signal à ${p} : la même lecture que le régime`);
    if (label === 'Neutre') assert.match(ui.text(), /prime de corrélation est mince/); await ui.unmount();
  }
});

test('Dashboard : une prime suffisante en marché nerveux n’est pas « favorable »', async () => {
  for (const [iv, want] of [[25, 'Mitigé'], [34, 'Prudence']]) {
    const dash = browser([...SCORE_LIBS, 'js/screens/Dashboard.jsx'], { api: api(8), fetch: async () => Response.json({ iv, iv_atm: iv, hv30: 15 }), win: { DXIndices: [{ symbol: 'SPX', name: 'S&P 500' }] } });
    const ui = await mount(dash.Dashboard, { onNav() {}, lists: [], mode: 'Avancé', moduleCtx: {} }); await ui.settle(40);
    assert.match(ui.text(), new RegExp('S&P 500' + want)); assert.match(ui.text(), new RegExp('Signal global SPX: ' + want)); await ui.unmount();
  }
});

test('Dashboard en ALT : les indices ont un rang, jamais un « FORT » à côté d’une prime négative', async () => {
  const a = { ...api(-12), autoScore: async (ix) => ({ scoring: { score_model: 'ALT', alt_idio: ix === 'NDX' ? 40 : 20, alt_cost: 5 }, stock: { iv: 30, hv: 28, beta: 1 } }) };
  const dash = browser([...SCORE_LIBS, 'js/screens/Dashboard.jsx'], { api: a, fetch: async () => Response.json({ iv: 18, iv_atm: 18, hv30: 15 }), win: { DXIndices: [{ symbol: 'SPX', name: 'S&P 500' }, { symbol: 'NDX', name: 'Nasdaq' }] } });
  const ui = await mount(dash.Dashboard, { onNav() {}, lists: [], mode: 'Avancé', moduleCtx: {} }); await ui.settle(60);
  const rows = [...ui.container.querySelectorAll('tbody tr')].map(r => r.textContent);
  assert.match(rows[0], /^NDX.*-12 pts.*1 \/ 2/); assert.match(rows[1], /^SPX.*2 \/ 2/); assert.doesNotMatch(rows.join(), /FORT|MODÉRÉ|FAIBLE|90/);
  await ui.unmount();
});

test('baromètre : la phrase et la jauge vont toujours dans le même sens', () => {
  for (const [p] of PRIMES) for (const percentile of [5, 30, 50, 85, 99]) {
    const s = correlationVerdict({ percentile, prime: p });
    assert.equal(s.tone, verdict(p).tone);
    assert.equal(/favorable/.test(s.verdict), p >= COST_PTS && percentile >= 70);
  }
  // Le Nasdaq du 22/12/2026 : +4,3 points au 30e percentile. L'ancienne phrase disait « peu de prime à vendre »
  // pendant que le Dashboard affichait « Favorable ».
  assert.match(correlationVerdict({ percentile: 30, prime: 4.3 }).verdict, /^Prime positive, mais corrélation basse/);
});

test('checklist : une prime trop mince n’obtient pas de ✓', () => {
  const E = { SCENARIOS: [{}], scenarioParams: () => ({ spot: -5, days: 5, dIVidx: 0, dIVcomp: 0 }), scenarioPnL: () => ({ total: -100 }), expectedPnL: () => 100 };
  const run = (p) => globalThis.DXTradeChecklist.buildChecklist({ strategy: { components: [{ ticker: 'AAPL' }] }, dte: 30, engine: E, spreads: {}, money: String,
    model: { missing: [], fromEntry: [], ivEstimated: [], indexIV: 15, avgIV: 25, rhoImpl: implied(p), rhoReal: REAL, rhoIndex: REAL, duration: 30, idxPrem: 1, compPrem: 1, compVega: 1, netDelta: 0, perTicker: [{ ticker: 'AAPL', sector: 'Tech', greeks: { vega: 1, premium: 1 }, nContracts: 1 }] } })
    .construction.find(c => /Prime de corrélation/.test(c.label));
  assert.deepEqual(PRIMES.map(([p]) => run(p).status), ['warn', 'warn', 'warn', 'warn', 'ok', 'ok', 'ok']);
  assert.match(run(1.2).detail, /ne paie pas les frais/);
});

test('aucun écran ne redéfinit son propre seuil', () => {
  for (const f of readdirSync(new URL('../js/screens/', import.meta.url))) {
    assert.doesNotMatch(source('js/screens/' + f), /\b(prime|premium|basketPrime)\s*(>=?|<=?)\s*[1-9]/i, f);
  }
});
