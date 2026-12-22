// Problème n°2 — le backtest et le baromètre trouvaient toujours une prime de corrélation.
//
// Leur corrélation « implicite » était la volatilité PASSÉE multipliée par 1,30. Sur des cours tirés au
// hasard, sans aucune prime, le backtest annonçait 95 % de réussite. Ici les vrais services tournent sur
// des cours fabriqués dont on CONNAÎT la prime : ils doivent retrouver zéro quand il n'y en a pas, et le
// bon chiffre quand il y en a une. L'implicite, elle, est l'historique réel d'options.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, source } from './_helpers.js';

process.env.SUPABASE_URL = 'https://supabase.test'; process.env.SUPABASE_SERVICE_KEY = 'service';   // lus à l'import
process.env.ALERTS_KEY = 'cle'; process.env.RESEND_API_KEY = 'r'; process.env.ALERTS_FROM = 'a@b.c';
delete process.env.ALPACA_API_KEY_ID;
const { SURFACE_V } = await import('../api/_lib/market-data.js');
const { impliedCorrHistory, basketImpliedCorr, indexAnchor, correlationVerdict, realizedBasket } = await import('../api/_lib/implied-corr.js');
const { INDEX_DATA } = await import('../api/indices/[symbol]/components.js');
const backtest = (await import('../api/backtest/dispersion.js')).default, barometer = (await import('../api/correlation/barometer.js')).default;
const matrix = (await import('../api/correlation/matrix.js')).default, alerts = (await import('../api/alerts/run.js')).default;

const DAY = 86400000, B = fixture('basket'), iso = (t) => new Date(t).toISOString().slice(0, 10);
const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
const post = async (h, body) => (await h(new Request('https://site.test/api', { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': String(Math.random()) } }))).json();

// Cours de `names` dont la corrélation de paires vaut rhoAt(date), jour après jour (modèle à un facteur).
function market(names, rhoAt, seed = 7) {
  const u = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648, gauss = () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
  const days = []; for (let t = Date.now() - 1900 * DAY; t < Date.now(); t += DAY) if (new Date(t).getUTCDay() % 6) days.push(iso(t));
  const px = Object.fromEntries(names.map(n => [n, 100])), out = Object.fromEntries(names.map(n => [n, []]));
  for (const d of days) {
    const rho = Math.max(0, Math.min(0.95, rhoAt(d))), z = gauss();
    for (const n of names) { px[n] *= Math.exp(0.018 * (Math.sqrt(rho) * z + Math.sqrt(1 - rho) * gauss())); out[n].push([d, px[n]]); }
  }
  return out;
}
// Réseau simulé : cours, surfaces d'options (données réelles du 10/07/2026), écritures en base.
function network({ prices = {}, surfaces = {}, rows = [], onAlert } = {}) {
  const writes = [], mails = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url), p = u.searchParams;
    if (u.host === 'supabase.test') {
      const table = u.pathname.split('/').pop();
      if (opts.method === 'POST' || opts.method === 'PATCH') { writes.push({ table, ...JSON.parse(opts.body) }); return json({}, 201); }
      if (table === 'alerts') return json(rows);
      const s = surfaces[(p.get('symbol') || '').replace('eq.ATM:', '')];
      return json(s && table === 'iv_cache' ? [{ payload: s, fetched_at: new Date().toISOString() }] : []);
    }
    if (u.host === 'api.resend.com') { mails.push(JSON.parse(opts.body)); return json({}); }
    if (u.host === 'site.test') return json(await onAlert(JSON.parse(opts.body)));
    const s = u.host.includes('yahoo') && prices[decodeURIComponent(u.pathname.split('/').pop())];
    return s ? json({ chart: { result: [{ meta: { gmtoffset: 0 }, timestamp: s.map(x => Date.parse(x[0]) / 1000), indicators: { quote: [{ close: s.map(x => x[1]) }] } }] } }) : json({}, 404);
  };
  return { writes, mails };
}

/* ── 1. L'historique implicite est réel ──────────────────────────────────── */

test('l’historique implicite raconte ce qui s’est vraiment passé', async () => {
  network();
  const h = await impliedCorrHistory('SPX'), at = (d) => h.filter(p => p.d <= d).at(-1).rho;
  assert.ok(h.length > 300 && h[0].d === '2020-01-03');
  assert.ok(at('2020-03-20') > 0.5, 'krach du Covid : corrélation au plus haut');
  assert.ok(at('2024-07-12') < 0.1, 'été 2024 : plus bas historique');
  assert.ok(at('2024-08-09') > at('2024-07-12') + 0.1, 'choc du 5 août 2024');
  assert.ok(at('2025-04-11') > 0.35, 'choc des droits de douane');
  assert.equal(await impliedCorrHistory('CAC'), null, 'sans options sur ses composants, pas d’historique inventé');
});

test('aucune volatilité réalisée n’entre dans une corrélation « implicite »', () => {
  for (const f of ['api/_lib/implied-corr.js', 'api/correlation/barometer.js', 'api/correlation/matrix.js', 'api/backtest/dispersion.js']) {
    const code = source(f).replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /1\.3\b|1\.30|1\.08|\^VIX|hv/i, f);
  }
});

/* ── 2. Le backtest mesure la prime qui existe, et rien d'autre ──────────── */

const imp = {};
for (const i of ['SPX', 'NDX']) { network(); const h = await impliedCorrHistory(i); let k = 0; imp[i] = (d) => { if (h[k].d > d) k = 0; while (k < h.length - 1 && h[k + 1].d <= d) k++; return h[k].rho; }; }
let serial = 0;
async function run(index, shift, horizon = 30) {
  const names = Array.from({ length: 10 }, () => 'T' + String.fromCharCode(65 + serial % 26, 65 + (serial++ / 26 | 0)));
  network({ prices: market(names, d => imp[index](d) + shift, 11 + serial) });
  return post(backtest, { tickers: names, index, horizon });
}

test('cours sans prime : le backtest n’en trouve pas', async () => {
  for (const index of ['SPX', 'NDX']) {
    const { stats, n_windows } = await run(index, 0);
    assert.ok(n_windows >= 40, `${n_windows} entrées`);
    assert.ok(Math.abs(stats.avg_edge) < 4, `${index} : ${stats.avg_edge} ± ${stats.margin} pts`);
    assert.ok(stats.hit_rate > 25 && stats.hit_rate < 75, `${index} : ${stats.hit_rate} % de réussite (95 % avant)`);
  }
});

test('cours avec une prime de 12 points : il la retrouve, dans les deux sens', async () => {
  const pos = (await run('NDX', -0.12)).stats, neg = (await run('NDX', 0.12)).stats;
  assert.ok(Math.abs(pos.avg_edge - 12) < 5 && pos.avg_edge > pos.margin, `+12 attendus, ${pos.avg_edge}`);
  assert.ok(Math.abs(neg.avg_edge + 12) < 5 && neg.avg_edge < -neg.margin, `−12 attendus, ${neg.avg_edge}`);
});

test('entrées sans recouvrement, sans regard sur l’avenir, hors de la période de sélection', async () => {
  const r = await run('NDX', 0), h = await impliedCorrHistory('NDX');
  for (let i = 1; i < r.windows.length; i++) assert.ok(Date.parse(r.windows[i].date) - Date.parse(r.windows[i - 1].date) >= 28 * DAY);
  for (const w of r.windows.filter(x => x.pct != null)) { const past = h.filter(p => p.d < w.date).map(p => p.rho); assert.equal(w.pct, Math.round(past.filter(x => x <= w.rho_impl).length / past.length * 100)); }
  assert.ok(Date.now() - Date.parse(r.windows.at(-1).date) > 100 * DAY, 'les 60 séances qui ont servi à choisir le panier sont exclues');
  assert.equal((await post(backtest, { tickers: ['MC.PA', 'BNP.PA'], index: 'CAC' })).unavailable, true);
});

/* ── 3. Une seule corrélation implicite, et un verdict qui regarde la prime ── */

const expiry = iso(Date.now() + 30 * DAY);
const surface = (symbol, spot, iv) => ({ v: SURFACE_V, symbol, spot, asof: new Date().toISOString(), exps: [{ exp: expiry, k: spot, iv, strikeIv: iv, vega: spot * 0.00114, spreadPct: null }] });
const SURF = { SPY: surface('SPY', B.index.price, B.index.iv), ...Object.fromEntries(Object.entries(B.names).map(([t, n]) => [t, surface(t, n.price, n.iv)])) };

test('Dashboard, score et baromètre affichent la même ancre', async () => {
  network({ surfaces: SURF, prices: market(realizedBasket('SPX'), () => 0.3) });
  const anchor = await indexAnchor('SPX'), baro = await post(barometer, { index: 'SPX' });
  assert.ok(anchor.rho_impl > 0.04 && anchor.rho_impl < 0.4, `ancre ${anchor.rho_impl}`);
  assert.equal(baro.current.impl, Number(anchor.rho_impl.toFixed(3)));
  assert.ok(Math.abs(baro.current.prime - (baro.current.impl - baro.current.real) * 100) < 0.11);
  const h = await impliedCorrHistory('SPX');
  assert.equal(baro.current.percentile, Math.round(h.filter(p => p.rho <= anchor.rho_impl).length / h.length * 100));
});

test('prime négative : jamais de verdict favorable, même au 99e percentile', () => {
  for (const percentile of [5, 50, 96, 99]) {
    const v = correlationVerdict({ percentile, prime: -13 });
    assert.equal(v.tone, 'neg');
    assert.doesNotMatch(v.verdict, /favorable|attractive/i);
  }
  assert.match(correlationVerdict({ percentile: 85, prime: 6 }).verdict, /favorable/);
});

test('l’ancre du jour n’est historisée que sur le panier officiel, avec nos poids', async () => {
  const rows = INDEX_DATA.SPX, wait = () => new Promise(r => setTimeout(r, 20));
  let { writes } = network({ surfaces: SURF });
  await basketImpliedCorr({ index: 'SPX', tickers: rows.slice(0, 20).map(r => r[0]), weights: rows.slice(0, 20).map(r => r[1]) }); await wait();
  await basketImpliedCorr({ index: 'SPX', tickers: rows.map(r => r[0]), weights: rows.map(r => r[1]), duration: 60 }); await wait();
  assert.equal(writes.filter(w => w.table === 'iv_history').length, 0);
  // Un visiteur qui envoie des poids fantaisistes ne peut pas fausser l'historique de tous.
  const fake = await basketImpliedCorr({ index: 'SPX', tickers: rows.map(r => r[0]), weights: rows.map((_, i) => (i === 3 ? 1e6 : 1)) }); await wait();
  const rec = writes.filter(w => w.table === 'iv_history');
  assert.deepEqual([rec.length, rec[0].symbol, rec[0].iv], [1, 'RHO:SPX', Number(fake.rho_impl.toFixed(4))]);
  assert.equal(fake.rho_impl, (await indexAnchor('SPX')).rho_impl);
});

test('Correlation Lab : l’historique affiché n’a d’implicite que là où un relevé existe', async () => {
  const names = ['QA', 'QB', 'QC', 'QD'];
  network({ prices: market(names, () => 0.4) });
  const r = await post(matrix, { tickers: names, index: 'NDX', days: 60, history: true }), h = await impliedCorrHistory('NDX');
  assert.ok(Math.abs(r.rho_real - 0.4) < 0.15);
  assert.equal(r.rho_impl, undefined, 'plus d’implicite fabriquée par ce service');
  for (const p of r.history) if (p.impl != null) assert.ok(h.some(x => x.rho === p.impl && x.d <= p.d && Date.parse(p.d) - Date.parse(x.d) <= 9 * DAY));
});

/* ── 4. Les alertes par e-mail ───────────────────────────────────────────── */

test('alerte : e-mail seulement si la corrélation est chère ET la prime paie les frais', async () => {
  const row = { id: 1, user_id: 'u', email: 'x@y.z', index_symbol: 'SPX', threshold: 80, triggered_at: null };
  const go = async (x) => { const current = { ...x, ...correlationVerdict(x) }, n = network({ rows: [row], onAlert: () => ({ current }) }); const r = await (await alerts(new Request('https://site.test/api/alerts/run?key=cle'))).json(); return { ...n, ...r }; };
  assert.equal((await go({ percentile: 96, prime: -13 })).mails.length, 0, 'le cas réel du 22/12/2026 : 96e percentile affiché, prime de −13 points');
  assert.equal((await go({ percentile: 90, prime: 1.5 })).mails.length, 0, 'prime trop mince : l’écran dit « Neutre », pas d’e-mail');
  const hit = await go({ percentile: 88, prime: 7.4 });
  assert.equal(hit.fired, 1);
  assert.match(hit.mails[0].html, /7\.4 points/);
});
