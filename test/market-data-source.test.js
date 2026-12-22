// Données d'options — le parcours réseau complet, sur un FAUX réseau (Alpaca, Yahoo,
// Supabase simulés). Verrouille ce qui a cassé le site en novembre 2026 et les règles
// qui le font tenir sous quota : une requête par titre, cache partagé, et une vraie IV
// de la veille plutôt qu'une estimation quand la source tombe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bsStraddle } from '../api/_lib/bs.js';

// Lus à l'import des modules → à poser AVANT.
process.env.ALPACA_API_KEY_ID = 'id';
process.env.ALPACA_API_SECRET_KEY = 'secret';
process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_SERVICE_KEY = 'service';
const { ivBundle, fetchClosesSmart, isSessionQuote, SURFACE_V } = await import('../api/_lib/market-data.js');
const autoScore = (await import('../api/stocks/auto-score.js')).default;

const DAY = 86400000, SPOT = 100, SIGMA = 0.2;
// Dernière séance US : un instant en pleine séance, un autre dans ses toutes dernières minutes.
const iso = (ts) => new Date(ts).toISOString();
let t = Date.now(); while (!isSessionQuote(iso(t))) t -= 600000;
const IN_SESSION = iso(t); while (isSessionQuote(iso(t))) t += 60000;
const AT_CLOSE = iso(t);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

// Chaîne d'options de vol constante : 2 échéances, strikes de 60 à 140 tous les 2,5.
// `adjusted` : ajoute la série ajustée SYM1, mêmes strikes/échéances mais prix absurdes.
function chain(sym, from, to, { withIv, adjusted, quotedAt }) {
  const snapshots = {};
  for (const days of [20, 48]) {
    const exp = new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
    const T = (Date.parse(exp) + 21 * 3600000 - Date.now()) / (365 * DAY);
    for (let k = 60; k <= 140; k += 2.5) {
      if (k < from || k > to) continue;
      const c = (bsStraddle(SPOT, k, SIGMA, T).value + SPOT - k) / 2, p = c - (SPOT - k);
      for (const [type, px] of [['C', c], ['P', p]]) {
        const contract = `${exp.slice(2).replace(/-/g, '')}${type}${String(k * 1000).padStart(8, '0')}`;
        snapshots[sym.replace('.', '') + contract] = {
          latestQuote: { bp: px * 0.99, ap: px * 1.01, t: quotedAt },
          ...(withIv ? { impliedVolatility: SIGMA, greeks: { delta: type === 'C' ? 0.5 : -0.5, gamma: 0.05, vega: 0.1, theta: -0.05 } } : {}),
        };
        if (adjusted) snapshots[`${sym}1${contract}`] = { latestQuote: { bp: 26.2, ap: 29.7, t: quotedAt }, impliedVolatility: 3.51 };
      }
    }
  }
  return { snapshots, next_page_token: null };
}

// Installe le faux réseau et renvoie le journal des appels ({ host, path, params }).
function network({ down = false, yahooDown = false, withIv = true, first429 = false, adjusted = false, quotedAt = IN_SESSION, cache = new Map() } = {}) {
  const calls = [];
  let refused = false;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url), p = u.searchParams;
    if (u.host === 'supabase.test') {
      if (opts.method === 'POST') { const r = JSON.parse(opts.body); cache.set(r.symbol, r); return json({}, 201); }
      const row = cache.get(p.get('symbol').replace(/^eq\./, ''));
      return json(row ? [{ payload: row.payload, fetched_at: row.fetched_at }] : []);
    }
    calls.push({ host: u.host, path: u.pathname, params: p });
    if (u.host.includes('yahoo')) return yahooDown ? json({}, 404)
      // Comme le vrai Yahoo le soir : dernière séance vide, son cours seulement dans `meta`.
      : json({ chart: { result: [{ meta: { regularMarketPrice: 123 }, timestamp: Array.from({ length: 250 }, (_, i) => 1.76e9 + i * 86400), indicators: { quote: [{ close: [...Array.from({ length: 249 }, (_, i) => 90 + i / 25), null] }] } }] } });
    if (u.host !== 'data.alpaca.markets') throw new Error('hôte inattendu : ' + u.host);
    if (down) return json({}, 403);
    if (first429 && !refused) { refused = true; return json({}, 429); }
    if (u.pathname === '/v2/stocks/snapshots') return json(Object.fromEntries(p.get('symbols').split(',').map(s => [s, { dailyBar: { c: SPOT } }])));
    if (u.pathname.endsWith('/bars')) return json({ bars: Array.from({ length: 60 }, () => ({ c: SPOT })) });
    return json(chain(decodeURIComponent(u.pathname.split('/').pop()), Number(p.get('strike_price_gte')), Number(p.get('strike_price_lte')), { withIv, adjusted, quotedAt }));
  };
  return { calls, cache };
}
const near = (x, y, tol) => Math.abs(x - y) <= tol;

test('IV réelle en UNE requête quand l’appelant connaît le cours, puis partagée via le cache', async () => {
  const { calls, cache } = network();
  const b = await ivBundle('AAA', 30, { spot: SPOT });
  assert.equal(b.iv, 20);
  assert.equal(b.source, 'alpaca');
  assert.equal(b.stale, false);
  assert.equal(calls.length, 1, 'une seule requête : le quota est de 200/min pour tout le site');
  assert.equal(cache.get('ATM:AAA').payload.spot, SPOT);
  // Une autre durée se lit sur la même surface, sans nouvelle requête.
  assert.equal((await ivBundle('AAA', 45)).greeks.expiry, b.term.length && cache.get('ATM:AAA').payload.exps[1].exp);
  assert.equal(calls.length, 1);
});

test('un indice est lu sur son ETF, et plus RIEN ne part vers le Cboe', async () => {
  const { calls } = network();
  const b = await ivBundle('SPX', 30);
  assert.equal(b.underlying, 'SPY');
  assert.ok(calls.some(c => c.path.endsWith('/options/snapshots/SPY')));
  assert.ok(calls.every(c => !c.host.includes('cboe')));
});

test('titre européen ou symbole invalide : null, sans appel inutile', async () => {
  const { calls } = network();
  assert.equal(await ivBundle('MC.PA'), null);
  assert.equal(await ivBundle('^GSPC'), null);
  assert.equal(calls.length, 0);
});

test('cours demandés en même temps → une seule requête groupée', async () => {
  const { calls } = network();
  await Promise.all(['BBA', 'BBB', 'BBC'].map(s => ivBundle(s)));
  const spots = calls.filter(c => c.path === '/v2/stocks/snapshots');
  assert.equal(spots.length, 1);
  assert.equal(spots[0].params.get('symbols'), 'BBA,BBB,BBC');
});

test('cours fourni périmé (gap, split) → détecté par la parité, repris avec le vrai cours', async () => {
  network();
  const b = await ivBundle('CCC', 30, { spot: 80 });
  assert.equal(b.spot, SPOT);
  assert.equal(b.iv, 20);
});

test('séries ajustées après une fusion (SWKS1…) → ignorées, seule la série standard compte', async () => {
  network({ adjusted: true });
  const b = await ivBundle('CCD');
  assert.equal(b.iv, 20);
  assert.ok(b.greeks.spreadPct < 3, `spread=${b.greeks.spreadPct}`);
});

test('titre radié (dernière cotation il y a plus de 5 j) → aucune IV, jamais présentée comme du jour', async () => {
  network({ quotedAt: iso(Date.now() - 80 * DAY) });
  assert.equal(await ivBundle('CCE'), null);
});

test('surface calculée par une version antérieure → recalculée, même si le marché est fermé', async () => {
  const old = { symbol: 'CCF', spot: 50, exps: [{ exp: '2030-01-18', k: 50, iv: 146, strikeIv: 146 }] };
  network({ cache: new Map([['ATM:CCF', { payload: old, fetched_at: new Date().toISOString() }]]) });
  assert.equal((await ivBundle('CCF')).iv, 20);
});

test('source sans IV (BRK.B) → IV recalculée depuis les cotations', async () => {
  network({ withIv: false });
  const b = await ivBundle('DDD.B', 30, { spot: SPOT });
  assert.ok(near(b.iv, 20, 0.3), `iv=${b.iv}`);
  assert.ok(near(b.greeks.delta, 0.5, 0.05));
});

test('quota atteint (429) → on patiente et on réessaie', async () => {
  const { calls } = network({ first429: true });
  assert.equal((await ivBundle('EEE', 30, { spot: SPOT })).iv, 20);
  assert.equal(calls.length, 2);
});

test('source en panne → dernière VRAIE IV (≤ 4 j), marquée `stale` ; au-delà → null', async () => {
  const payload = { v: SURFACE_V, symbol: 'X', spot: 50, asof: '2026-12-18T20:59:59Z', exps: [{ exp: new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10), k: 50, iv: 33, strikeIv: 33 }] };
  // 3,5 j : toujours au moins une séance US entre-temps, donc jamais « encore fraîche ».
  const row = (days) => ({ payload, fetched_at: new Date(Date.now() - days * DAY).toISOString() });
  network({ down: true, cache: new Map([['ATM:FFF', row(3.5)], ['ATM:GGG', row(5)]]) });
  const b = await ivBundle('FFF');
  assert.equal(b.iv, 33);
  assert.equal(b.stale, true);
  assert.equal(await ivBundle('GGG'), null);
  assert.equal(await ivBundle('HHH'), null);   // jamais vu : rien à resservir
});

test('spread : mesuré en séance, gardé le soir — jamais la cotation de clôture', async () => {
  const { cache } = network();
  assert.equal((await ivBundle('SSA', 30, { spot: SPOT })).greeks.spreadPct, 2);      // 0,99 / 1,01
  // Même titre relu après la clôture : la surface est re-téléchargée, le spread de séance reste.
  const { payload } = cache.get('ATM:SSA');
  const old = { payload, fetched_at: iso(Date.now() - 3.5 * DAY) };
  network({ quotedAt: AT_CLOSE, cache: new Map([['ATM:SSB', old]]) });
  const evening = await ivBundle('SSB', 30, { spot: SPOT });
  assert.equal(evening.asof, AT_CLOSE);
  assert.equal(evening.greeks.spreadPct, 2);
  assert.equal(evening.greeks.spreadOn, IN_SESSION.slice(0, 10));
  // Jamais vu en séance → rien, plutôt qu'un chiffre faux.
  assert.equal((await ivBundle('SSC', 30, { spot: SPOT })).greeks.spreadPct, null);
});

test('score : coût mesuré en séance, sinon médiane 2022-2026 du titre, sinon estimé', async () => {
  const cost = async (stock_symbol, quotedAt) => {
    network({ quotedAt });
    const r = await autoScore(new Request('https://x/api/stocks/auto-score', { method: 'POST', body: JSON.stringify({ index_symbol: 'SPX', stock_symbol, duration_days: 30 }) }));
    const { scoring } = await r.json();
    return [scoring.cost_source, scoring.alt_cost, scoring.confidence.details.find(d => d.startsWith('Spread'))];
  };
  const [src, used, detail] = await cost('NVDA', IN_SESSION);
  assert.deepEqual([src, used], ['real_bidask', 2]);
  assert.match(detail, new RegExp('mesuré en séance le ' + IN_SESSION.slice(0, 10)));
  assert.deepEqual((await cost('MSFT', AT_CLOSE)).slice(0, 2), ['historical', globalThis.DXCostComp.MSFT.sp[0]]);
  assert.equal((await cost('BRK.B', AT_CLOSE))[0], 'estimated');                      // absent de la table
});

test('clôtures : Yahoo d’abord (préserve le quota d’options), Alpaca en secours', async () => {
  let { calls } = network();
  assert.equal((await fetchClosesSmart('III', 100)).length, 100);
  assert.ok(calls.every(c => c.host.includes('yahoo')));
  ({ calls } = network({ yahooDown: true }));
  assert.equal((await fetchClosesSmart('JJJ', 100)).length, 60);
  assert.ok(calls.some(c => c.path === '/v2/stocks/JJJ/bars'));
});

test('clôtures : dernière séance laissée vide par Yahoo → complétée, jamais le cours de la veille', async () => {
  network();
  const closes = await fetchClosesSmart('KKK', 100);
  assert.equal(closes.at(-1), 123);
  assert.equal(closes.length, 100);
});

test('clôtures d’un indice : le vrai indice (^GSPC), pas son ETF', async () => {
  const { calls } = network();
  await fetchClosesSmart('SPX', 300);
  assert.ok(decodeURIComponent(calls[0].path).endsWith('/^GSPC'));
});
