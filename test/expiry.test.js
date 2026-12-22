// Échéances : une seule horloge pour le navigateur et le serveur, et un règlement unique à l'échéance.
// Contrôlé sur des dates réelles, puis sur de vraies clôtures (test/fixtures/closes.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browser, fixture, mount } from './_helpers.js';
import { repriceStrategy } from '../api/_lib/reprice.js';
import { bundleAt } from '../api/_lib/market-data.js';
import { bsStraddle } from '../api/_lib/bs.js';

const X = globalThis.DXExpiry, T = (iso) => Date.parse(iso);

/* ── 1. Les jours ─────────────────────────────────────────────────────────── */

test('jours restants : exacts, sans jour de trop, à toute heure', () => {
  // L'ancien calcul rendait 45 du 30 septembre au 13 novembre, et 1 le jour même de l'échéance.
  for (const h of ['00', '06', '13', '19', '23']) assert.equal(X.dteTo('2026-11-13', T(`2026-09-30T${h}:30:00-04:00`)), 44, h + ' h à New York');
  assert.equal(X.dteTo('2026-11-13', T('2026-11-13T15:00:00Z')), 0);
  assert.equal(X.dteTo('2026-11-13', T('2026-12-22T15:00:00Z')), 0, 'jamais négatif');
  // Passages à l'heure d'hiver et d'été entre les deux dates : aucun effet.
  assert.equal(X.dteTo('2026-11-02', T('2026-10-30T16:00:00Z')), 3);
  assert.equal(X.dteTo('2027-03-19', T('2027-03-12T16:00:00Z')), 7);
  assert.equal(X.dteTo('pas une date'), null);
});

test('le jour change à minuit à New York, pas à Paris', () => {
  assert.equal(X.dteTo('2027-01-22', T('2026-12-23T00:30:00+01:00')), 31, 'le 22 au soir à New York');
  assert.equal(X.dteTo('2027-01-22', T('2026-12-23T06:30:00+01:00')), 30);
});

test('échue à la clôture de New York, ni avant ni le lendemain', () => {
  assert.equal(X.isExpired('2026-11-13', T('2026-11-13T15:59:00-05:00')), false);
  assert.equal(X.isExpired('2026-11-13', T('2026-11-13T16:00:00-05:00')), true);
  assert.equal(X.isExpired('2026-07-17', T('2026-07-17T15:59:00-04:00')), false, 'heure d’été');
  assert.equal(X.isExpired('2026-11-27', T('2026-11-27T13:00:00-05:00')), true, 'clôture anticipée de Thanksgiving');
});

test('échéances proposées : des vendredis cotés, jamais un jour férié', () => {
  const now = T('2026-12-10T15:00:00Z'), opts = X.expiriesFor([15, 30, 45, 60], now);
  assert.deepEqual(opts.map(o => o.date), ['2026-12-24', '2027-01-08', '2027-01-22', '2027-02-05'], 'le 25 décembre est férié : échéance la veille');
  opts.forEach(o => assert.equal(o.dte, X.dteTo(o.date, now)));
  assert.deepEqual([X.isThirdFriday('2027-01-15'), X.isThirdFriday('2027-01-22')], [true, false]);
  assert.deepEqual([X.isThirdFriday('2027-06-18'), X.isThirdFriday('2027-06-17')], [false, true], '18 juin 2027 férié : mensuelle le 17');
  assert.deepEqual(X.optionsFromDates(['2026-12-04', '2026-12-18', '2027-01-15'], [15, 30, 45], now).map(o => o.date), ['2026-12-18', '2027-01-15'], 'dates passées et doublons écartés');
});

/* ── 2. Une position sur de vraies clôtures, du 30 septembre au 13 novembre 2026 ── */

const S = fixture('closes').series;
const real = (k) => Object.entries(S[k]).map(([d, c]) => ({ d: `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4)}`, c }));
const closes = Object.fromEntries([['SPY', 'SPX'], ...['KO', 'JPM', 'XOM', 'NVDA', 'AMD', 'WMT'].map(t => [t, t])].map(([t, k]) => [t, real(k)]));
const on = (t, d) => closes[t].find(p => p.d === d).c, ENTRY = '2026-09-30', END = '2026-11-13';
const IV = { SPY: 16, KO: 17, JPM: 24, XOM: 26, NVDA: 42, AMD: 55, WMT: 22 };
const prem = (t, n) => bsStraddle(on(t, ENTRY), on(t, ENTRY), IV[t] / 100, 44 / 365).value * 100 * n;
const strat = (extra = {}) => ({
  index: 'SPX', indexEtf: 'SPY', indexPrice: on('SPY', ENTRY), nIndex: 20, builtAt: ENTRY + 'T18:00:00Z', expiry: END,
  duration: 45,   // enregistrée avec le jour de trop, comme toutes les stratégies d'avant
  sizingMethod: 'vega_neutral', deltaHedge: 'none', portfolio: { idxIV: IV.SPY, idxPrem: prem('SPY', 20), netVega: 40, idxVega: 900, netTheta: -30, netPremium: 100 },
  components: ['KO', 'JPM', 'XOM', 'NVDA', 'AMD', 'WMT'].map(t => ({ ticker: t, price: on(t, ENTRY), iv: IV[t], nContracts: 4, premium: prem(t, 4) })), ...extra,
});
const settled = { quote: async () => { throw new Error('aucune cote du jour n’est lue après l’échéance'); }, closes: async (t) => closes[t] || null };
const live = (d, f = (x) => x) => ({ closes: async (t) => closes[t].filter(p => p.d <= d), quote: async (t) => ({ spot: on(t, d), iv: f(IV[t]) }) });

test('ouverture : P&L nul, même pour une stratégie enregistrée avec un jour de trop', async () => {
  const v = await repriceStrategy(strat(), live(ENTRY), T(ENTRY + 'T18:05:00Z'));
  assert.equal(v.dte, 44);
  assert.deepEqual([v.total_pnl, ...v.legs.map(l => l.pnl)], Array(8).fill(0));
});

test('écran et serveur comptent les mêmes jours', () => {
  const { DXApi } = browser(['js/api.js']);
  for (const n of [1, 8, 29, 44]) {
    const expiry = new Date(Date.now() + n * 86400000).toISOString().slice(0, 10), s = { expiry, builtAt: new Date().toISOString(), duration: n + 1 };
    const surface = { symbol: 'SPY', spot: 500, exps: [{ exp: expiry, k: 500, iv: 20, strikeIv: 20 }, { exp: '2099-01-01', iv: 20 }] };
    assert.equal(DXApi.strategyMetrics(s).dte, X.dteTo(expiry));
    assert.equal(bundleAt('SPY', surface, 30).greeks.dte, X.dteTo(expiry));
  }
});

test('échue : réglée à la valeur intrinsèque des vraies clôtures, une fois pour toutes', async () => {
  const s = strat(), v = await repriceStrategy(s, settled, T('2026-12-22T15:00:00Z'));
  assert.deepEqual([v.expired, v.final, v.dte, v.asof, v.rebalance], [true, true, 0, '2026-11-13T21:00:00.000Z', null]);
  const byHand = -(Math.abs(on('SPY', END) - s.indexPrice) * 2000 - s.portfolio.idxPrem)
    + s.components.reduce((a, c) => a + Math.abs(on(c.ticker, END) - c.price) * 400 - c.premium, 0);
  assert.ok(Math.abs(v.total_pnl - byHand) < 0.05, `${v.total_pnl} contre ${byHand} à la main`);
  assert.ok(Math.abs(byHand) > 100, 'le cas testé n’est pas trivial');
  // Avant, le P&L suivait les cours du jour des mois après l'échéance.
  assert.equal((await repriceStrategy(s, settled, T('2027-06-01T15:00:00Z'))).total_pnl, v.total_pnl);
  // Le soir même : réglée, mais pas encore définitive (la clôture officielle peut bouger).
  const evening = await repriceStrategy(s, settled, T('2026-11-13T22:00:00Z'));
  assert.deepEqual([evening.expired, evening.final, evening.total_pnl], [true, false, v.total_pnl]);
});

test('clôture d’échéance introuvable : aucun résultat plutôt qu’un résultat partiel', async () => {
  // Une semaine après l'échéance, la source n'a toujours pas ses derniers jours : trop tôt pour conclure à un retrait.
  const gap = { ...settled, closes: async (t) => (t === 'AMD' ? closes.AMD.filter(p => p.d < '2026-11-13') : closes[t]) };
  const v = await repriceStrategy(strat(), gap, T('2026-11-20T15:00:00Z'));
  assert.deepEqual([v.total_pnl, v.total_pnl_dyn, v.final, v.coverage], [null, null, false, { priced: 6, total: 7 }]);
});

test('titre racheté et retiré de la cote : réglé à son dernier cours, avant comme après l’échéance', async () => {
  // Vraies clôtures de Walmart, coupées au 20 octobre comme si le titre avait quitté la bourse ce jour-là.
  const cut = (t, to = '9999') => closes[t].filter(p => p.d <= to && (t !== 'WMT' || p.d <= '2026-10-20')), s = strat({ deltaHedge: 'index', hedgeUnits: 0 });
  const value = Math.abs(on('WMT', '2026-10-20') - on('WMT', ENTRY)) * 400, wmt = (v) => v.legs.find(l => l.symbol === 'WMT');
  const done = await repriceStrategy(s, { ...settled, closes: async (t) => cut(t) }, T('2026-12-22T15:00:00Z'));
  assert.deepEqual([done.final, done.coverage.priced, wmt(done).delisted], [true, 7, '2026-10-20']); assert.ok(Math.abs(wmt(done).current_prem - value) < 0.02);
  const open = await repriceStrategy(s, { closes: async (t) => cut(t, '2026-11-06'), quote: async (t) => (t === 'WMT' ? null : { spot: on(t, '2026-11-06'), iv: IV[t] }) }, T('2026-11-06T21:30:00Z'));
  assert.equal(open.expired, false); assert.ok(Math.abs(wmt(open).current_prem - value) < 0.02 && wmt(open).covered, 'plus de valeur temps : ses options n’existent plus');
  // Trois jours sans cotation ne font pas un retrait de la cote.
  const pause = await repriceStrategy(s, { closes: async (t) => cut(t, '2026-10-23'), quote: async (t) => (t === 'WMT' ? null : { spot: on(t, '2026-10-23'), iv: IV[t] }) }, T('2026-10-23T21:30:00Z'));
  assert.deepEqual([wmt(pause).delisted, wmt(pause).covered], [null, false]);
});

/* ── 3. La couverture ─────────────────────────────────────────────────────── */

test('couverture « par sous-jacent » : celle de la jambe indice compte aussi', async () => {
  const s = strat({ deltaHedge: 'legs', hedgeUnits: 0.6 });
  s.components[3].hedgeShares = -25;
  const v = await repriceStrategy(s, settled, T('2026-12-22T15:00:00Z')), move = (t) => on(t, END) - on(t, ENTRY);
  assert.ok(Math.abs(v.hedge_pnl - (60 * move('SPY') - 25 * move('NVDA'))) < 0.02, 'indice (0,6 lot = 60 parts) + NVDA');
  const open = await repriceStrategy(s, live('2026-10-15'), T('2026-10-15T18:00:00Z')), idx = open.rebalance.legs.find(l => l.side === 'index');
  const d = bsStraddle(on('SPY', '2026-10-15'), s.indexPrice, 0.16, 29 / 365).delta;
  assert.equal(idx.shares, Math.round(2000 * d - 60), 'ordre conseillé : net de la couverture déjà en place');
});

test('couverture rejouée chaque soir : égale à une simulation indépendante', async () => {
  const s = strat({ deltaHedge: 'index', hedgeUnits: 0 }), v = await repriceStrategy(s, settled, T('2026-12-22T15:00:00Z'));
  const legs = [['SPY', -2000, s.indexPrice], ...s.components.map(c => [c.ticker, 400, c.price])];
  const N = (x) => { let a = 0; for (let t = -8; t < x; t += 0.001) a += Math.exp(-t * t / 2) * 0.001; return a / Math.sqrt(2 * Math.PI); };
  const shares = (d, spot) => -legs.reduce((a, [t, q, K]) => {
    const S0 = d ? on(t, d) : K, days = d ? (T(END) - T(d)) / 86400000 : 44, sd = IV[t] / 100 * Math.sqrt(days / 365);
    return a + q * S0 * (2 * N(Math.log(S0 / K) / sd + sd / 2) - 1);
  }, 0) / spot;
  let hedge = 0, S0 = s.indexPrice, H = shares(null, S0);
  for (const { d, c } of closes.SPY.filter(p => p.d >= ENTRY && p.d <= END)) { hedge += H * (c - S0); S0 = c; if (d < END) H = shares(d, c); }
  assert.ok(Math.abs(v.hedge_pnl_dyn - hedge) < Math.max(5, Math.abs(hedge) * 0.01), `${v.hedge_pnl_dyn} contre ${hedge.toFixed(0)}`);
});

test('bon sens : un straddle acheté et couvert chaque soir gagne si le titre bouge plus que son IV', async () => {
  const c = closes.NVDA.filter(p => p.d >= ENTRY && p.d <= END).map((p, i, a) => (i ? Math.log(p.c / a[i - 1].c) : null)).slice(1);
  const realized = Math.sqrt(c.reduce((a, x) => a + x * x, 0) / c.length * 252) * 100;
  const pnl = async (iv) => {
    const K = on('NVDA', ENTRY), one = { ticker: 'NVDA', price: K, iv, nContracts: 10, premium: bsStraddle(K, K, iv / 100, 44 / 365).value * 1000 };
    const v = await repriceStrategy(strat({ deltaHedge: 'legs', nIndex: 1, components: [one] }), settled, T('2026-12-22T15:00:00Z')), leg = v.legs[1];
    const idx = await repriceStrategy(strat({ deltaHedge: 'legs', nIndex: 1, components: [] }), settled, T('2026-12-22T15:00:00Z'));
    return leg.pnl + v.hedge_pnl_dyn - idx.hedge_pnl_dyn;
  };
  assert.ok(await pnl(realized * 0.6) > 0, 'payé moins cher que la volatilité réalisée');
  assert.ok(await pnl(realized * 1.6) < 0, 'payé plus cher');
});

/* ── 4. Cours d'entrée qui ne colle pas au marché ────────────────────────── */

test('titre européen, titre divisé ou ancien prix de repli : la jambe suit le titre en pourcentage', async () => {
  const mc = real('MC.PA'), base = on('SPY', ENTRY), S1 = mc.find(p => p.d === END).c / mc.find(p => p.d === ENTRY).c;
  const run = async (c, series) => (await repriceStrategy(strat({ components: [c] }), { ...settled, closes: async (t) => (t === 'SPY' ? closes.SPY : series) }, T('2026-12-22T15:00:00Z'))).legs[1];
  const local = mc.find(p => p.d === ENTRY).c, value = (K) => Math.abs(S1 - 1) * K * 100;
  const euro = await run({ ticker: 'MC.PA', price: local * 1.17, priceLocal: local, iv: 28, nContracts: 1, premium: 900 }, mc);
  assert.ok(Math.abs(euro.current_prem - value(local * 1.17)) < 0.05 && !euro.rescaled, 'cours en euros, strike en dollars');
  const split = await run({ ticker: 'X', price: local * 10, iv: 28, nContracts: 1, premium: 9000 }, mc);
  assert.ok(Math.abs(split.current_prem - value(local * 10)) < 0.5 && split.rescaled, 'divisé par 10 depuis : même gain en % du strike');
  assert.ok(Math.abs(base - closes.SPY.find(p => p.d === ENTRY).c) < 1e-9);
});

/* ── 5. Les écrans ────────────────────────────────────────────────────────── */

const position = (id, extra = {}) => ({ id, name: 'Test ' + id, status: 'open', committed_at: ENTRY + 'T18:10:00Z', strategy: strat({ deltaHedge: 'index', hedgeUnits: 0 }),
  snapshots: [{ taken_at: '2026-10-05T20:00:00Z', total_pnl: -777, dte: 39, mtm: true }, { taken_at: '2026-12-01T20:00:00Z', total_pnl: 99999, dte: 0, mtm: true }], ...extra });
const site = (positions, reply, extra = {}) => {
  let calls = 0;
  const win = browser(['js/api.js', 'js/screens/MonitorList.jsx', 'js/screens/PositionDetail.jsx'], { fetch: async (url, o) => {
    if (!String(url).includes('/monitor/reprice')) throw new Error('hors ligne');
    calls++; return Response.json(await reply(JSON.parse(o.body).strategy));
  }, win: extra });
  win.localStorage.setItem('dx-positions', JSON.stringify(positions));
  return { win, calls: () => calls, stored: () => JSON.parse(win.localStorage.getItem('dx-positions')) };
};
const reprice = (s) => repriceStrategy(s, settled, T('2026-12-22T15:00:00Z'));

test('Suivi : une position échue est réglée une seule fois, et rangée à part', async () => {
  const w = site([position('loc-1')], reprice), want = (await reprice(position('x').strategy)).total_pnl_dyn;
  const ui = await mount(w.win.MonitorList, { pro: true, onNav() {} }); await ui.settle(40);
  assert.match(ui.text(), /Positions expirées/); assert.doesNotMatch(ui.text(), /Positions ouvertes|−777|99[\s  ]?999/);
  assert.match(ui.text(), /Expirée.*expirée le 13 nov\. 2026.*résultat final/);
  const finals = w.stored()[0].snapshots.filter(x => x.final);
  assert.deepEqual([finals.length, finals[0].total_pnl_dyn, finals[0].taken_at], [1, want, '2026-11-13T21:00:00.000Z']);
  await ui.unmount();
  const again = await mount(w.win.MonitorList, { pro: true, onNav() {} }); await again.settle(20);
  assert.equal(w.calls(), 1, 'le règlement enregistré n’est plus recalculé'); await again.unmount();
  // La fiche annonce le même résultat que la liste.
  const row = (await w.win.DXApi.getPositions()).positions[0];
  assert.deepEqual([row.final, row.last_pnl], [true, want]);
});

test('compte connecté : même règlement, écrit une seule fois dans la base', async () => {
  const rows = [position('u-1'), position('u-2'), position('u-3', { status: 'closed' })], writes = [];
  const positions = { list: async () => rows, get: async (id) => rows.find(r => r.id === id), addSnapshot: async (id, x) => { writes.push([id, x.final]); const r = rows.find(y => y.id === id); r.snapshots = [...r.snapshots, x]; } };
  const w = site([], reprice, { DXCloud: { enabled: true, pro: true, positions } });
  for (let visit = 0; visit < 2; visit++) { const ui = await mount(w.win.MonitorList, { pro: true, onNav() {} }); await ui.settle(40); assert.match(ui.text(), /Positions expirées \(2\)/); assert.match(ui.text(), /Positions fermées \(1\)/); await ui.unmount(); }
  assert.deepEqual(writes, [['u-1', true], ['u-2', true]], 'une écriture par position échue, aucune pour celle que l’utilisateur a fermée');
});

test('fiche d’une position échue : résultat final, ni « en direct » ni ordre conseillé', async () => {
  const w = site([position('loc-2')], reprice), ui = await mount(w.win.PositionDetail, { positionId: 'loc-2', onNav() {} }); await ui.settle(40);
  const t = ui.text();
  assert.match(t, /Position réglée le 13 nov\. 2026/); assert.match(t, /Résultat final/); assert.match(t, /Jambes réglées: 7\/7/);
  assert.doesNotMatch(t, /En direct|Rééquilibrage|DTE restant|Snapshot|suspectes/);
  assert.doesNotMatch(t, /99[\s  ]?999/, 'un relevé pris après l’échéance ne compte pas');
  assert.equal(w.stored()[0].snapshots.filter(x => x.final).length, 1); await ui.unmount();
});

test('fiche : un titre retiré de la cote est signalé, et la position se règle quand même', async () => {
  const w = site([position('loc-5')], (s) => repriceStrategy(s, { ...settled, closes: async (t) => (t === 'WMT' ? closes.WMT.filter(p => p.d <= '2026-10-20') : closes[t]) }, T('2026-12-22T15:00:00Z')));
  const ui = await mount(w.win.PositionDetail, { positionId: 'loc-5', onNav() {} }); await ui.settle(40);
  assert.match(ui.text(), /WMTretiré de la cote/); assert.match(ui.text(), /Jambes réglées: 7\/7/); assert.equal(w.stored()[0].snapshots.filter(x => x.final).length, 1); await ui.unmount();
});

test('soir de l’échéance : résultat affiché comme provisoire, rien d’enregistré', async () => {
  const w = site([position('loc-4')], (s) => repriceStrategy(s, settled, T('2026-11-13T22:00:00Z'))), ui = await mount(w.win.PositionDetail, { positionId: 'loc-4', onNav() {} }); await ui.settle(40);
  assert.match(ui.text(), /Résultat provisoire/); assert.doesNotMatch(ui.text(), /ne bouge plus/); assert.equal(w.stored()[0].snapshots.some(x => x.final), false); await ui.unmount();
});

test('règlement impossible : l’écran le dit, sans ressortir un ancien relevé', async () => {
  const w = site([position('loc-3')], (s) => repriceStrategy(s, { ...settled, closes: async (t) => (t === 'KO' ? null : closes[t]) }));
  const ui = await mount(w.win.PositionDetail, { positionId: 'loc-3', onNav() {} }); await ui.settle(40);
  assert.match(ui.text(), /règlement indisponible.*introuvable pour 1 jambe/); assert.match(ui.text(), /Résultat final \(vs entrée\): —.*Jambes réglées: 6\/7/); assert.doesNotMatch(ui.text(), /Position réglée/);
  assert.equal(w.stored()[0].snapshots.some(x => x.final), false); await ui.unmount();
  const list = await mount(w.win.MonitorList, { pro: true, onNav() {} }); await list.settle(40);
  assert.match(list.text(), /Règlement indisponible/); await list.unmount();
});

test('stratégie échue : ni grecs, ni alerte, ni place dans les totaux', async () => {
  const win = browser(['js/api.js', 'js/screens/StrategyMonitor.jsx']), { DXApi } = win;
  const gone = DXApi.strategyMetrics(strat());
  assert.deepEqual([gone.expired, gone.status, gone.alert, gone.netVega + 0, gone.netTheta + 0, gone.total], [true, 'expirée', null, 0, 0, 44]);
  const soon = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10), now = { ...strat(), builtAt: new Date().toISOString(), expiry: soon };
  win.localStorage.setItem('dx-strategy-a', JSON.stringify({ ...strat(), listId: 'a' }));
  win.localStorage.setItem('dx-strategy-b', JSON.stringify({ ...now, listId: 'b' }));
  const ui = await mount(win.StrategyMonitor, { lists: [], onNav() {} });
  assert.match(ui.text(), /Stratégies en cours: 1 · 1 expirée/); assert.match(ui.text(), /Vega net cumulé: \+40/); assert.match(ui.text(), /Alertes actives: 0/);
  await ui.unmount();
});

test('Risk Lab et checklist : une stratégie échue se reconstruit, elle ne s’analyse pas', async () => {
  let calls = 0; const api = new Proxy({}, { get: (_, k) => (k === 'getList' ? async () => ({ id: 'a', name: 'x', index_symbol: 'SPX', items: [] }) : async () => { calls++; return null; }) });
  const win = browser(['js/lib/trade-checklist.js', 'js/screens/RiskLab.jsx', 'js/screens/Checklist.jsx'], { api });
  win.localStorage.setItem('dx-strategy-a', JSON.stringify({ ...strat(), listId: 'a' }));
  const risk = await mount(win.RiskLab, { listId: 'a', onNav() {}, mode: 'Avancé', lists: [], moduleCtx: {}, pro: true }); await risk.settle(20);
  assert.match(risk.text(), /a expiré le 13 nov\. 2026 : reconstruisez-la/); await risk.unmount();
  calls = 0;
  const check = await mount(win.Checklist, { listId: 'a', onNav() {}, addToast() {}, pro: true }); await check.settle(20);
  assert.match(check.text(), /0 OK · 0 avertissement\(s\) · 1 bloquant\(s\)/); assert.match(check.text(), /Échéance dépassée/);
  assert.equal(calls, 0, 'aucun appel de marché pour une stratégie échue'); await check.unmount();
});
