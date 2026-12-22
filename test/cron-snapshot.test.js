// Relevé automatique des positions (api/monitor/snapshot-run.js), avec une fausse base et de vraies
// clôtures : une position échue reçoit UN règlement, puis n'est plus ni reprise ni notifiée.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './_helpers.js';

process.env.SUPABASE_URL = 'https://base.test'; process.env.SUPABASE_SERVICE_KEY = 'cle-de-test'; process.env.ALERTS_KEY = 'secret-de-test';
const { default: run } = await import('../api/monitor/snapshot-run.js');

const S = fixture('closes').series, NAME = { SPY: 'SPX' };
const yahoo = (sym) => {
  const s = Object.entries(S[NAME[sym] || sym] || {});
  return { chart: { result: [{ meta: { gmtoffset: -18000 }, timestamp: s.map(([d]) => Date.UTC(2000 + +d.slice(0, 2), d.slice(2, 4) - 1, d.slice(4), 21) / 1000), indicators: { quote: [{ close: s.map(x => x[1]) }] } }] } };
};
const close = (sym, d) => S[NAME[sym] || sym][d];
const leg = (ticker) => ({ ticker, price: close(ticker, '260930'), iv: 30, nContracts: 2, premium: 1500 });
const position = {
  id: 'p1', user_id: 'u1', name: 'Test', snapshots: [{ taken_at: '2026-10-05T20:00:00Z', total_pnl: -50, mtm: true, dte: 39 }],
  strategy: { index: 'SPX', indexEtf: 'SPY', indexPrice: close('SPY', '260930'), nIndex: 1, builtAt: '2026-09-30T18:00:00Z', expiry: '2026-11-13', duration: 45,
    deltaHedge: 'none', portfolio: { idxIV: 16, idxPrem: 450 }, components: ['KO', 'NVDA'].map(leg) },
};

test('position échue : un seul règlement enregistré, aucune notification', async () => {
  const writes = [], real = globalThis.fetch;
  globalThis.fetch = async (url, o = {}) => {
    url = decodeURIComponent(String(url));
    if (url.includes('/rest/v1/positions') && (o.method || 'GET') === 'GET') return Response.json([position]);
    if (o.method === 'PATCH') { position.snapshots = JSON.parse(o.body).snapshots; writes.push('positions'); return new Response(null, { status: 204 }); }
    if (o.method === 'POST') { writes.push(url); return new Response(null, { status: 201 }); }
    if (url.includes('finance/chart/')) return Response.json(yahoo(url.match(/chart\/([^?]+)/)[1]));
    if (url.includes('alpaca')) throw new Error('aucune option à lire pour une position échue');
    return Response.json([]);
  };
  try {
    const req = new Request('https://x.test/api/monitor/snapshot-run?key=secret-de-test');
    assert.deepEqual(await (await run(req)).json(), { checked: 1, snapped: 1, failed: 0, notified: 0 });
    const last = position.snapshots.at(-1), pay = (t, q) => Math.abs(close(t, '261113') - close(t, '260930')) * 100 * q;
    const want = 450 - pay('SPY', 1) + pay('KO', 2) + pay('NVDA', 2) - 3000;
    assert.deepEqual([last.final, last.taken_at, last.dte], [true, '2026-11-13T21:00:00.000Z', 0]);
    assert.ok(Math.abs(last.total_pnl - want) < 0.05, `${last.total_pnl} contre ${want}`);
    assert.ok(Math.abs(last.daily_pnl - (want + 50)) < 0.05, 'variation depuis le dernier relevé');
    // Deuxième passage : plus rien à faire.
    assert.deepEqual(await (await run(req)).json(), { checked: 1, snapped: 0, failed: 0, notified: 0 });
    assert.deepEqual(writes, ['positions']);
  } finally { globalThis.fetch = real; }
});
