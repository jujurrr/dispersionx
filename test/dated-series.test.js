// Problème n°4 — corrélations CAC/DAX fausses, et cours européens remplacés par 100 $.
//
// Les titres français et allemands étaient comparés à un ETF américain, séance n contre séance n de
// l'autre liste : un jour férié d'un côté ou une séance pas encore ouverte décalait tout, et la
// corrélation tombait vers zéro. Clôtures réelles de l'automne 2026 (Yahoo, base 100).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignedReturns, correlationOf, betaOf, pearson, returnsGrid, gridCorrelation, averagePairCorrelation } from '../api/_lib/dispersion-math.js';
import { browser, fixture, source } from './_helpers.js';

const DATA = Object.fromEntries(Object.entries(fixture('closes').series).map(([s, x]) => [s, Object.entries(x).map(([d, c]) => ({ d: `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4)}`, c })).sort((a, b) => (a.d < b.d ? -1 : 1))]));
const FR = ['MC.PA', 'TTE.PA', 'BNP.PA', 'SU.PA'], DE = ['SAP.DE', 'SIE.DE', 'ALV.DE'];
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
// L'ancienne méthode : ETF américain, séries appariées par leur position en fin de liste.
const old = (a, etf) => { const r = (s) => s.slice(1).map((p, i) => Math.log(p.c / s[i].c)).slice(-60); return pearson(r(DATA[a]), r(DATA[etf])); };

test('titres européens : corrélés à leur indice, comme il se doit', () => {
  for (const [idx, etf, names] of [['CAC', 'EWQ', FR], ['DAX', 'EWG', DE]]) {
    const now = mean(names.map(t => correlationOf(DATA[t], DATA[idx], 60))), before = mean(names.map(t => old(t, etf)));
    assert.ok(now > 0.4, `${idx} : ρ moyenne ${now.toFixed(2)}`);
    assert.ok(now > before + 0.1, `${idx} : ${before.toFixed(2)} avec l’ETF américain, ${now.toFixed(2)} avec l’indice`);
  }
});

test('une séance qui manque d’un côté ne décale plus rien', () => {
  const full = correlationOf(DATA['BNP.PA'], DATA.CAC, 60);
  const holiday = DATA.CAC.filter((_, i) => i !== DATA.CAC.length - 4), late = DATA.CAC.slice(0, -1);   // jour férié ; place pas encore ouverte
  for (const idx of [holiday, late]) assert.ok(Math.abs(correlationOf(DATA['BNP.PA'], idx, 60) - full) < 0.06);
  // Par position, la même absence d’une seule séance détruit la corrélation.
  const r = (s) => s.slice(1).map((p, i) => Math.log(p.c / s[i].c)).slice(-60);
  assert.ok(pearson(r(DATA['BNP.PA']), r(late)) < full - 0.3);
});

test('les rendements appariés couvrent les MÊMES périodes des deux côtés', () => {
  const s = [['2026-01-05', 100], ['2026-01-06', 110], ['2026-01-07', 121], ['2026-01-08', 121]].map(([d, c]) => ({ d, c }));
  const [a, b] = alignedReturns(s, s.filter(p => p.d !== '2026-01-06').map(p => ({ ...p, c: p.c * 2 })));
  assert.equal(a.length, 2);
  a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < 1e-12));   // le saut de deux jours est compté des deux côtés
});

test('corrélation de paires : même résultat par la grille du baromètre que titre à titre', () => {
  const us = ['KO', 'JPM', 'XOM', 'NVDA', 'AMD', 'WMT'], g = returnsGrid(us.map(t => DATA[t])), last = g.dates.length - 1, pairs = [];
  us.forEach((a, i) => us.slice(i + 1).forEach((b, k) => { const c = correlationOf(DATA[a], DATA[b], 60); pairs.push(c); assert.ok(Math.abs(gridCorrelation(g.ret[i], g.ret[i + 1 + k], last - 59, last) - c) < 1e-9); }));
  assert.ok(Math.abs(averagePairCorrelation(g, last - 59, last) - mean(pairs)) < 1e-9);
  assert.ok(betaOf(DATA.NVDA, DATA.SPX, 60) > 1 && betaOf(DATA.KO, DATA.SPX, 60) < 1);
});

test('trop peu de séances communes : pas de corrélation, plutôt qu’une fausse', () => {
  assert.equal(gridCorrelation(Float64Array.from({ length: 60 }, (_, i) => (i < 30 ? NaN : i % 3)), Float64Array.from({ length: 60 }, (_, i) => i % 5), 0, 59), null);
  assert.equal(betaOf(DATA.KO.slice(-10), DATA.SPX), null);
});

/* ── Le parcours réseau : cours européens et score ───────────────────────── */

const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
const YF = { '^FCHI': 'CAC', '^GDAXI': 'DAX', '^GSPC': 'SPX' };
function network({ fx = true, without = [] } = {}) {
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url); asked.push(decodeURIComponent(u.pathname.split('/').pop()));
    if (/frankfurter|er-api/.test(u.host)) return fx ? json({ rates: { EUR: 0.9 }, date: '2026-12-21' }) : json({}, 503);
    if (!u.host.includes('yahoo')) return json({}, 503);
    const sym = decodeURIComponent(u.pathname.split('/').pop()), s = DATA[YF[sym] || sym];
    if (!s || without.includes(sym)) return json({}, 404);
    return json({ chart: { result: [{ meta: { regularMarketPrice: s.at(-1).c, currency: /\.(PA|DE)$/.test(sym) ? 'EUR' : 'USD', gmtoffset: 0 }, timestamp: s.map(p => Date.parse(p.d) / 1000), indicators: { quote: [{ close: s.map(p => p.c) }] } }] } });
  };
  return asked;
}
const post = (h, body) => h(new Request('https://x.test/api', { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': String(Math.random()) } }));
for (const k of ['ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'FINNHUB_API_KEY', 'SUPABASE_SERVICE_KEY', 'MARKETDATA_API_TOKEN']) delete process.env[k];
const quotes = (await import('../api/quotes/batch.js')).default, score = (await import('../api/stocks/auto-score.js')).default, vol = (await import('../api/vol/ticker.js')).default;

test('le score d’un titre français se mesure contre le CAC, pas contre un ETF américain', async () => {
  const asked = network(), r = await (await post(score, { index_symbol: 'CAC', stock_symbol: 'BNP.PA', duration_days: 30 })).json();
  assert.ok(asked.includes('^FCHI') && !asked.includes('EWQ'));
  assert.ok(Math.abs(r.scoring.rho_real_expected - correlationOf(DATA['BNP.PA'], DATA.CAC, 60)) < 0.001);
  assert.equal(r.stock.iv_source, 'estimated_from_hv', 'pas d’options accessibles : l’IV est annoncée comme estimée');
});

test('indice injoignable : aucun score, au lieu d’une corrélation de 0,55 sortie de nulle part', async () => {
  network({ without: ['^GDAXI'] });
  const res = await post(score, { index_symbol: 'DAX', stock_symbol: 'SAP.DE', duration_days: 30 });
  assert.deepEqual([res.status, (await res.json()).error], [502, 'no_index_data']);
});

test('cours européens : en dollars pour les calculs, en euros pour l’affichage ; absent si inconnu', async () => {
  network();
  const q = await (await post(quotes, { symbols: ['MC.PA', 'SAP.DE', 'INCONNU.PA'] })).json(), mc = q.find(x => x.ticker === 'MC.PA');
  assert.deepEqual(q.map(x => x.ticker).sort(), ['MC.PA', 'SAP.DE']);
  assert.equal(mc.currency, 'EUR');
  assert.ok(Math.abs(Number(mc.price) - Number(mc.price_local) / 0.9) < 0.02);
  network({ fx: false });
});

test('un titre européen n’affiche pas d’écart IV − HV : son IV vient de sa HV', async () => {
  network();
  const r = (await (await post(vol, { tickers: ['TTE.PA'], index: 'CAC' })).json()).results[0];
  assert.deepEqual([r.iv_src, r.spread], ['hv_estimate', null]);
  assert.ok(r.correlation > 0.1);
});

test('export IBKR : le strike d’un titre européen est dans sa devise de cotation', () => {
  assert.match(source('js/lib/ibkr-export.js'), /cp\.priceLocal \|\| cp\.price/);
  assert.match(source('js/screens/Construction.jsx'), /priceLocal: c\.priceLocal, currency: c\.currency/);
  assert.doesNotMatch(source('js/screens/Construction.jsx') + source('js/screens/RiskLab.jsx'), /price\w*(\[t\])? = [^;\n]*\|\| (100|600)\b/);
  assert.ok(browser(['js/lib/ibkr-export.js']).DXIbkr);
});
