// Problème n°5 — la fiche de score se contredisait.
//
// Le site classe avec le modèle ALT, mais la recommandation était rédigée avec le score V2 : AMD, premier
// du classement, s'ouvrait sur « Score faible (0/100)… Envisager un autre composant ». Et chaque tableau
// avait ses propres seuils de couleur. Score, badge, couleur et texte sortent désormais du même endroit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../js/lib/score-model.js';
import '../js/lib/corr-cost-data.js';
import { browser, fixture, mount, source, SCORE_LIBS } from './_helpers.js';

const M = globalThis.DXScoreModel, COST = globalThis.DXCostComp, NDX = fixture('ndx-alt').names;
const RHO_IMPL = 0.3;   // ancre du Nasdaq, fin 2026
// Réponses du serveur reconstruites sur les titres RÉELS du Nasdaq 100 (HV et corrélation du jour, coût mesuré).
const names = Object.keys(NDX).filter(t => COST[t]?.sp?.[0] > 0);
const answer = (t, model = 'ALT') => {
  const [hv, rho] = NDX[t], idio = hv * Math.sqrt(1 - rho * rho), cost = COST[t].sp[0];
  const v2 = Math.round(1 / (1 + Math.exp(-(RHO_IMPL - rho - 0.05) / 0.08)) * (0.6 * 50 + 0.4 * Math.min(100, idio * 2.2))), v1 = Math.round(Math.max(0, Math.min(100, 50 + (RHO_IMPL - rho) * 130)) * 0.45 + 30);
  return { scoring: { score_model: model, score_v1: v1, score_v2: v2, score: model === 'ALT' ? null : model === 'V2' ? v2 : v1, alt_idio: idio, alt_cost: cost, rho_real_expected: rho, rho_implicit_final: RHO_IMPL, rho_impl_source: 'basket_cboe', subscores: {} },
    stock: { iv: hv, hv, beta: 1, iv_source: 'alpaca', iv_rank: { iv_rank: 50, iv_percentile: null } }, index: {} };
};
const load = (extra = {}, files = []) => browser(['js/lib/corr-cost-data.js', ...SCORE_LIBS, ...files], { api: {
  getIndex: () => Promise.resolve({ symbol: 'NDX' }), getSnapshot: () => Promise.resolve(null), batchQuotes: () => Promise.resolve([]),
  getComponents: () => Promise.resolve(names.map(ticker => ({ ticker, weight: 1 }))), impliedCorrelation: () => Promise.resolve({ rho_impl: RHO_IMPL }),
  autoScore: (i, t) => Promise.resolve(answer(t)), ...extra } });

const DISCOURAGE = /Envisager un autre|mieux placés|trop peu/, ENCOURAGE = /Bon candidat|parmi les meilleurs/;

test('le texte ne contredit jamais le badge, pour tout score et tout modèle', () => {
  for (const model of ['V1', 'V2', 'ALT']) for (let score = 0; score <= 100; score++) for (const rho of [0.1, 0.5, 0.8]) {
    const s = M.signalOf(score, model), txt = M.recommendation({ model, score, rho, rhoImpl: 0.16, rhoImplReal: true, ivRank: 40, idio: 30, cost: 5 });
    assert.ok(txt.includes(`${score}/100`), txt);
    if (s === 'FORT') { assert.match(txt, ENCOURAGE); assert.doesNotMatch(txt, DISCOURAGE); }
    if (s === 'FAIBLE') { assert.match(txt, DISCOURAGE); assert.doesNotMatch(txt, ENCOURAGE); }
    assert.equal(M.toneOf(score, model).fg, { FORT: 'var(--pos-bright)', MODÉRÉ: 'var(--warn)', FAIBLE: 'var(--neg-bright)' }[s]);
  }
});

test('le même nombre se lit avec les seuils de SON modèle', () => {
  assert.deepEqual(['V1', 'V2', 'ALT'].map(m => M.signalOf(72, m)), ['MODÉRÉ', 'FORT', 'MODÉRÉ']);
  assert.equal(M.recommendation({ model: 'ALT', score: null }), null);
});

test('Nasdaq réel, vue ALT : les premiers du classement sont recommandés, V2 n’y change rien', async () => {
  const { DXStore: S } = load();
  await S.loadIndex('NDX'); await S.scoreIndex('NDX', 30);
  const rows = names.map(t => S.scoreOf('NDX', t)).sort((a, b) => b.score - a.score), top = rows.slice(0, 8);
  assert.ok(rows.length > 60);
  for (const r of top) { assert.equal(r.signal, 'FORT'); assert.match(r.recommendation, ENCOURAGE); assert.doesNotMatch(r.recommendation, DISCOURAGE); }
  // Le cas signalé existe bien dans ces données : bien classé par ALT, presque nul en V2.
  assert.ok(rows.filter(r => r.signal !== 'FAIBLE').some(r => r.result.scoring.score_v2 < 19), 'désaccord ALT / V2 présent');
  // Changer de vue change tout ensemble : score, badge et texte.
  const t = names.find(x => S.scoreOf('NDX', x).signal === 'FORT' && answer(x).scoring.score_v2 < 19) || names.find(x => answer(x).scoring.score_v2 < 19);
  S.setViewModel('V2');
  const v2 = S.scoreOf('NDX', t);
  assert.deepEqual([v2.score, v2.signal, v2.model], [answer(t).scoring.score_v2, 'FAIBLE', 'V2']);
  assert.match(v2.recommendation, DISCOURAGE);
});

test('ALT sans classement : « en cours », jamais le score d’un autre modèle à la place', () => {
  const { DXStore: S } = load({}); S.setViewModel('ALT');
  const x = S.scoreOf('NDX', 'AMD', 30, answer('AMD'));
  assert.deepEqual([x.score, x.signal, x.recommendation], [null, null, null]);
});

test('titre hors indice : classé face à l’indice, sans déplacer les autres', async () => {
  const { DXStore: S } = load();
  await S.loadIndex('NDX'); await S.scoreIndex('NDX', 30);
  const before = S.getScores('NDX', 30), best = answer(names[0]), worst = answer(names[0]);
  Object.assign(best.scoring, { alt_idio: 500, alt_cost: 0.1 }); Object.assign(worst.scoring, { alt_idio: 1, alt_cost: 90 });
  assert.deepEqual([S.scoreOf('NDX', 'XXX', 30, best).score, S.scoreOf('NDX', 'YYY', 30, worst).score], [100, 0]);
  assert.deepEqual({ ...S.getScores('NDX', 30) }, { ...before });
});

test('la fiche, le tableau et la moyenne d’une liste disent la même chose', async () => {
  const win = load({ createList() {}, addListItem() {} }, ['js/screens/ScoreModal.jsx']), S = win.DXStore;
  await S.loadIndex('NDX'); await S.scoreIndex('NDX', 30);
  const t = names.reduce((a, b) => (S.scoreOf('NDX', a).score > S.scoreOf('NDX', b).score ? a : b)), shown = S.scoreOf('NDX', t);
  const s = await mount(win.ScoreModal, { indexSymbol: 'NDX', stockTicker: t, duration: 30, lists: [], onClose() {}, mode: 'Avancé' });
  assert.equal(shown.score, 100);
  assert.ok(s.text().includes('100FORT') && s.text().includes(shown.recommendation));
  assert.doesNotMatch(s.text(), /Score faible|Envisager un autre composant/);
  assert.match(s.text(), /IV Percentile—/, 'percentile non mesuré : tiret, pas « rang × 0,95 »');
  assert.equal(S.listScore({ index_symbol: 'NDX', items: [{ ticker: t }] }), 100);
  await s.unmount();
});

test('aucun écran n’a plus ses propres seuils de score', () => {
  for (const f of ['Home', 'Lists', 'ListDetail', 'IndexDetail', 'Dashboard', 'Shell', 'Builder']) assert.doesNotMatch(source(`js/screens/${f}.jsx`), /(sc|score|avg_score|avgScore|displayScore|s) >=? (75|70|60|55|50) \?/, f);
  // Le tableau des Docs dit la même chose que le code.
  for (const m of ['V1', 'V2', 'ALT']) { const { fort, mod } = M.thresholds(m); assert.match(source('js/screens/Docs.jsx'), new RegExp(`model: '${m} [^}]*fort: '≥ ${fort}', mod: '≥ ${mod}'`)); }
  assert.match(source('api/stocks/auto-score.js'), /DXScoreModel/);
  assert.match(source('js/store.js'), /window\.DXScoreModel/);
});

test('serveur en ALT : ni score ni conseil pour une action isolée, mais ses ingrédients', async () => {
  process.env.DX_SCORE_MODEL = 'ALT';
  const DATA = fixture('closes').series, iso = (d) => `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4)}`;
  globalThis.fetch = async (url) => { const sym = decodeURIComponent(new URL(url).pathname.split('/').pop()), s = DATA[sym === '^GSPC' ? 'SPX' : sym]; if (!s || !url.includes('yahoo')) return new Response('{}', { status: 404 });
    const k = Object.keys(s).sort(); return new Response(JSON.stringify({ chart: { result: [{ meta: { gmtoffset: 0 }, timestamp: k.map(d => Date.parse(iso(d)) / 1000), indicators: { quote: [{ close: k.map(d => s[d]) }] } }] } })); };
  const h = (await import('../api/stocks/auto-score.js')).default;
  const { scoring: s, stock } = await (await h(new Request('https://x.test', { method: 'POST', body: JSON.stringify({ index_symbol: 'SPX', stock_symbol: 'AMD', duration_days: 30, rho_impl: 0.16 }) }))).json();
  assert.deepEqual([s.score, s.signal, s.recommendation, s.score_model], [null, null, null, 'ALT']);
  assert.ok(s.alt_idio > 0 && s.alt_cost > 0 && s.score_v2 != null);
  assert.equal(stock.iv_rank.iv_percentile, null);
  // Grecs du straddle affiché, pour un contrat : theta négatif, vega et gamma positifs, delta calculé.
  assert.ok(stock.greeks.theta < 0 && stock.greeks.vega > 0 && stock.greeks.gamma > 0 && stock.greeks.delta !== 0.02);
  delete process.env.DX_SCORE_MODEL;
});
