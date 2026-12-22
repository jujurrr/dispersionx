// IV Rank : 52 semaines, réellement. Dès 60 relevés en base, cinq mois d'historique étaient présentés comme
// « 52 semaines », et le percentile valait le rang × 0,95. Les plages d'avant juillet 2026 sont celles des
// vraies options (iv-rank-data.js) ; seuls les relevés de la base sont simulés.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, source } from './_helpers.js';

process.env.SUPABASE_URL = 'https://supabase.test'; process.env.SUPABASE_SERVICE_KEY = 'service';   // lus à l'import
delete process.env.ALPACA_API_KEY_ID;
const { ivRank52 } = await import('../api/_lib/iv-history.js');
const { IV_RANGE_DATA, IV_RANGE_ASOF } = await import('../api/_lib/iv-rank-data.js');
const { SURFACE_V } = await import('../api/_lib/market-data.js');
const score = (await import('../api/stocks/auto-score.js')).default;

const DAY = 86400000, T = (d) => Date.parse(d), iso = (t) => new Date(t).toISOString().slice(0, 10);
const every = (from, to, step, f) => { const out = []; for (let t = T(from), i = 0; t <= T(to); t += step * DAY, i++) out.push({ d: iso(t), iv: f(i, iso(t)) }); return out; };
const base = (rows, extra = () => null) => { globalThis.fetch = async (url, o = {}) => {
  url = String(url);
  if (o.method === 'POST') return Response.json({}, { status: 201 });
  if (url.includes('/iv_history')) { const since = url.match(/gte\.([\d-]+)/)[1]; return Response.json(rows.filter(r => r.d >= since)); }
  return extra(url) || Response.json([], { status: url.includes('supabase') ? 200 : 404 });
}; };
const steps = (sym) => IV_RANGE_DATA[sym].split('|').slice(0, 2).map(s => s.split(',').map(p => p.split(':').map(Number)));
const ASOF = T(IV_RANGE_ASOF);

test('cinq mois de relevés ne font pas un rang « 52 semaines »', async () => {
  // JPMorgan : 20 à 24,5 % d'IV depuis juillet, mais 36,2 % en mars 2026.
  base(every('2026-07-20', '2026-12-22', 1, i => 20 + (i % 10) / 2));
  const now = T('2026-12-22'), r = await ivRank52('JPM', 24.3, now);
  const back = Math.floor((ASOF - (now - 364 * DAY)) / (7 * DAY)), [lo, hi] = steps('JPM');
  const min = Math.min(20, ...lo.filter(p => p[0] <= back).map(p => p[1])), max = Math.max(...hi.filter(p => p[0] <= back).map(p => p[1]));
  assert.equal(max, 36.2);
  assert.ok(Math.abs(r.rank - (24.3 - min) / (max - min) * 100) < 3, `rang ${r.rank}`);
  assert.ok(r.rank < 40, 'l’ancien calcul donnait 95 %');
  assert.ok(r.full && r.weeks >= 50, `${r.weeks} semaines couvertes`);
  assert.equal(r.percentile, null, 'un percentile se compte sur un an de relevés, il ne se déduit pas du rang');
});

test('la fenêtre glisse : un pic de plus d’un an sort de la plage', async () => {
  const [, hi] = steps('JPM'), peak = ASOF - hi.at(-1)[0] * 7 * DAY;   // semaine du maximum
  base(every('2026-07-20', '2027-06-30', 7, () => 25));
  const before = await ivRank52('JPM', 25, peak + 51 * 7 * DAY), after = await ivRank52('JPM', 25, peak + 54 * 7 * DAY);
  assert.equal(before.max, hi.at(-1)[1]); assert.ok(after.max < before.max, `${before.max} → ${after.max}`);
});

test('plage publiée : minimum décroissant, maximum croissant, en remontant le temps', () => {
  const names = Object.keys(IV_RANGE_DATA); assert.ok(names.length > 480);
  for (const s of names) { const [lo, hi] = steps(s);
    for (let i = 1; i < lo.length; i++) assert.ok(lo[i][0] > lo[i - 1][0] && lo[i][1] <= lo[i - 1][1], s);
    for (let i = 1; i < hi.length; i++) assert.ok(hi[i][0] > hi[i - 1][0] && hi[i][1] >= hi[i - 1][1], s);
    assert.ok(hi.at(-1)[1] > lo.at(-1)[1] && lo[0][1] === hi[0][1], s); }
});

test('un relevé isolé pris à une autre échéance ne devient pas un extrême', async () => {
  const rows = every('2026-07-20', '2026-12-22', 1, i => (i === 40 ? 95 : 22));   // une IV à 14 jours avant résultats
  base(rows);
  assert.ok((await ivRank52('JPM', 24, T('2026-12-22'))).max < 40);
});

test('un an de relevés : le percentile compte les semaines, il n’est pas le rang', async () => {
  // 50 semaines autour de 20 %, un seul pic à 60 : le rang reste bas, le percentile est élevé.
  base(every('2027-07-05', '2028-07-03', 7, i => (i === 10 ? 60 : 18 + (i % 5))));
  const r = await ivRank52('JPM', 23, T('2028-07-03'));
  assert.ok(r.rank < 15 && r.percentile > 90, JSON.stringify(r)); assert.ok(r.full);
});

test('sans assez d’historique, on le dit au lieu d’afficher « réel »', async () => {
  base(every('2026-11-20', '2026-12-22', 1, () => 30));
  const r = await ivRank52('NOUVEAU', 32, T('2026-12-22'));
  assert.ok(r.weeks < 8 && !r.full); assert.equal(await ivRank52('JPM', null), null);
});

test('fiche d’un titre : rang, période et libellé viennent de la même mesure', async () => {
  const S = fixture('closes').series, key = (d) => `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4)}`, exp = (n) => iso(Date.now() + n * DAY);
  const surface = { v: SURFACE_V, symbol: 'JPM', spot: S.JPM['261218'], asof: new Date().toISOString(), exps: [16, 30, 58].map(n => ({ exp: exp(n), k: 100, iv: 24.3, strikeIv: 24.3 })) };
  const net = (url) => {
    if (url.includes('iv_cache')) return Response.json(decodeURIComponent(url).includes('ATM:JPM') ? [{ payload: surface, fetched_at: new Date().toISOString() }] : []);
    const s = url.includes('yahoo') && S[decodeURIComponent(new URL(url).pathname.split('/').pop()).replace('^GSPC', 'SPX')];
    return s && Response.json({ chart: { result: [{ meta: { gmtoffset: 0 }, timestamp: Object.keys(s).map(d => T(key(d)) / 1000), indicators: { quote: [{ close: Object.values(s) }] } }] } });
  };
  const call = async (duration_days) => (await (await score(new Request('https://x.test', { method: 'POST', headers: { 'x-forwarded-for': String(Math.random()) }, body: JSON.stringify({ index_symbol: 'SPX', stock_symbol: 'JPM', duration_days, rho_impl: 0.16 }) }))).json()).stock.iv_rank;
  base(every('2026-07-20', iso(Date.now()), 1, i => 20 + (i % 10) / 2), net);
  const r = await call(30), want = await ivRank52('JPM', 24.3);
  assert.deepEqual([r.iv_rank, r.iv_min, r.iv_max, r.iv_percentile], [want.rank, want.min, want.max, want.percentile]);
  if (want.weeks >= 26) { assert.match(r.method, /^true_iv/); assert.match(r.note, new RegExp(`${r.weeks} dernières semaines`)); }
  assert.equal((await call(60)).iv_rank, r.iv_rank, 'le rang ne dépend pas de la durée affichée');
  assert.match(source('js/screens/ScoreModal.jsx'), /Range \$\{stock\.iv_rank\.weeks\} sem\. \(IV\)/);
});
