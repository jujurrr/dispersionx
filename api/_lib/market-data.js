// Module partagé — données de marché du site : options (IV, grecs, bid/ask) et clôtures.
// Utilisé par les fonctions Vercel (api/**) et re-exporté par les fonctions Netlify.
//
//   Options  : API officielle Alpaca, flux « indicative » (gratuit, différé 15 min) ;
//   Cours    : API Alpaca, flux « delayed_sip » (consolidé, différé 15 min) ;
//   Clôtures : Yahoo Finance, repli Alpaca.
//
// ⚠️ Jusqu'au 19/11/2026 tout venait du CDN de cotations différées du Cboe. Le Cboe
// interdit l'extraction automatique et la bloque désormais (403 Cloudflare) : ne pas y
// revenir sans licence, et ne pas contourner le blocage (faux Referer, autres IP…).
//
// Les indices passent par l'ETF réellement tradé (SPX→SPY, NDX→QQQ, DJI→DIA, CAC→EWQ,
// DAX→EWG, cf. proxy-scale.js) : le flux gratuit n'a pas d'IV sur les options d'indice.
//
// QUOTA — la contrainte qui dicte ce fichier : 200 requêtes/min pour TOUT le site (une
// seule clé), rechargées en continu (~3,3/s), alors qu'une visite score ~520 titres US.
// Donc : une requête par titre, résumée en une surface ATM compacte valable pour TOUTES
// les durées, partagée via Supabase, et jamais re-téléchargée marché fermé.
//
// SPREADS — seules comptent les fourchettes cotées en pleine séance. À la clôture elles
// s'élargissent (×2,3 en médiane face à notre historique, jusqu'à ×10, le 21/12/2026) et
// faussaient le classement. Marché fermé, on garde donc la dernière mesure de séance
// (~une semaine) ; à défaut `null`, et l'appelant prend la médiane 2022-2026 du titre
// (js/lib/corr-cost-data.js).

import '../../js/lib/market-hours.js';   // → globalThis.DXMarket : horaires, fériés, clôtures anticipées
import '../../js/lib/expiry.js';         // → globalThis.DXExpiry : jours restants avant une échéance
import { kvCacheRead, kvCacheSet } from './iv-cache.js';
import { proxyEtf } from './proxy-scale.js';
import { bsStraddle } from './bs.js';

const ALPACA_URL = 'https://data.alpaca.markets';
const DAY_MS = 86400000;
const TTL_MS = 15 * 60 * 1000;         // fraîcheur visée en séance (= le différé de la source)
const STALE_MAX_MS = 4 * DAY_MS;       // source en panne : âge max d'une IV réelle resservie
const DEAD_MS = 5 * DAY_MS;            // aucune cotation depuis : titre radié (plus long pont boursier : 4 j)
const SPREAD_MAX_MS = 8 * DAY_MS;      // un spread mesuré en séance reste valable ~une semaine
const MAX_DTE = 200;                   // horizon des échéances téléchargées (jours)
export const SURFACE_V = 3;            // à incrémenter si le calcul des surfaces change → cache recalculé

// Concurrence bornée : jamais plus de `limit` requêtes simultanées à la source d'options.
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// ── Résilience réseau : réessais + backoff, cache mémoire, déduplication ─────
// On réessaie les erreurs transitoires (429, 5xx, timeouts) avec un délai, on coalesce
// les requêtes identiques « en vol », et on garde un petit cache mémoire par instance.
// Échecs et replis sont journalisés (JSON, repérables dans les logs).
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Statuts HTTP transitoires qui valent la peine d'être réessayés.
export function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 ||
         status === 500 || status === 502 || status === 503 || status === 504;
}

// Backoff exponentiel plafonné + jitter (évite que tous les clients réessaient
// en même temps). attempt = 0, 1, 2… → délai croissant borné par `cap`.
export function backoffDelay(attempt, base = 300, cap = 4000) {
  const exp = Math.min(cap, base * 2 ** attempt);
  return exp / 2 + Math.random() * (exp / 2);
}

function logEvent(evt, data) {
  try { console.log(JSON.stringify({ src: 'market-data', evt, ...data })); } catch {}
}

// Cache mémoire + déduplication des appels « en vol », par clé. TTL en ms ; les
// valeurs nulles NE sont PAS mises en cache (on retentera au prochain appel).
export function makeCache({ maxEntries = 256 } = {}) {
  const store = new Map();      // key -> { at, val }
  const inflight = new Map();   // key -> Promise
  return function cached(key, ttlMs, producer) {
    const hit = store.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.val);
    if (inflight.has(key)) return inflight.get(key);   // requête identique déjà en cours
    const p = (async () => {
      try {
        const val = await producer();
        if (val != null) {
          store.set(key, { at: Date.now(), val });
          if (store.size > maxEntries) store.delete(store.keys().next().value); // borne mémoire
        }
        return val;
      } finally { inflight.delete(key); }
    })();
    inflight.set(key, p);
    return p;
  };
}
const _cache = makeCache();

// `budgetMs` borne la durée totale des réessais (les fonctions edge ont ~25 s).
export async function fetchJson(url, timeoutMs, { retries = 2, backoff = backoffDelay, headers = { 'User-Agent': 'Mozilla/5.0' }, budgetMs = Infinity } = {}) {
  const t0 = Date.now();
  for (let attempt = 0; ; attempt++) {
    const canRetry = () => attempt < retries && Date.now() - t0 < budgetMs;
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) return await r.json();
      if (isRetryableStatus(r.status) && canRetry()) {
        logEvent('retry', { url, status: r.status, attempt });
        await sleep(backoff(attempt));
        continue;
      }
      logEvent('http_error', { url, status: r.status });
      return null;
    } catch (e) {
      if (canRetry()) {
        logEvent('retry', { url, err: (e && e.name) || 'error', attempt });
        await sleep(backoff(attempt));
        continue;
      }
      logEvent('fetch_failed', { url, err: (e && e.message) || String(e) });
      return null;
    }
  }
}

// ── Alpaca ───────────────────────────────────────────────────────────────────

// Ticker US ordinaire, classe d'action comprise (BRK.B). Écarte les titres européens
// (MC.PA, SAP.DE : pas d'options US) et tout ce qui ferait échouer une requête groupée.
const US_TICKER = /^[A-Z]{1,5}(\.[A-Z])?$/;

async function alpacaJson(path, params) {
  const id = process.env.ALPACA_API_KEY_ID, secret = process.env.ALPACA_API_SECRET_KEY;
  if (!id || !secret) return null;
  return fetchJson(`${ALPACA_URL}${path}?${new URLSearchParams(params)}`, 6000, {
    headers: { 'APCA-API-KEY-ID': id, 'APCA-API-SECRET-KEY': secret },
    // Quota atteint (429) : il se recharge en continu, de courtes attentes suffisent.
    retries: 6, backoff: () => 500 + Math.random() * 1200, budgetMs: 8000,
  });
}

// Cours de plusieurs titres en UNE requête → { SYM: prix }. `dailyBar.c` passe avant le
// dernier trade : hors séance, celui-ci peut être un échange after-hours alors que les
// cotations d'options, elles, datent de la clôture.
async function fetchSpots(symbols) {
  const snaps = await alpacaJson('/v2/stocks/snapshots', { symbols: symbols.join(','), feed: 'delayed_sip' });
  const out = {};
  for (const s of symbols) {
    const q = snaps?.[s];
    const p = q?.dailyBar?.c ?? q?.latestTrade?.p ?? q?.prevDailyBar?.c;
    if (p > 0) out[s] = p;
  }
  return out;
}

// Les demandes de cours quasi simultanées partent dans la même requête (un panier de
// 50 noms = quelques requêtes au lieu de 50).
let _spotBatch = null;
function spotOf(sym) {
  if (!_spotBatch) {
    const batch = _spotBatch = { symbols: new Set() };
    batch.result = sleep(15).then(() => { _spotBatch = null; return fetchSpots([...batch.symbols]); });
  }
  _spotBatch.symbols.add(sym);
  return _spotBatch.result.then(spots => spots[sym] ?? null);
}

// Contrats autour du spot, toutes échéances jusqu'à MAX_DTE → { asof, options }. La bande
// de strikes s'élargit pour les titres bon marché, dont la grille est plus espacée en %.
// null = source injoignable (≠ `options: []` = titre sans options).
//
// Seule la série STANDARD compte. Après une fusion ou une scission, la source renvoie aussi
// les séries ajustées (SWKS1, CVX1, SPGI1… : 10 titres sur 130 examinés), aux mêmes strikes et
// échéances mais livrant autre chose que l'action : les mélanger donnait une IV de 350 % à SWKS.
async function fetchChain(sym, spot) {
  const root = sym.replace('.', '');       // BRK.B → BRKB260116C00500000
  const band = spot < 100 ? 0.15 : spot < 250 ? 0.06 : 0.04;
  const day = (n) => new Date(Date.now() + n * DAY_MS).toISOString().slice(0, 10);
  const params = {
    feed: 'indicative', limit: '1000',
    expiration_date_gte: day(1), expiration_date_lte: day(MAX_DTE),
    strike_price_gte: (spot * (1 - band)).toFixed(2), strike_price_lte: (spot * (1 + band)).toFixed(2),
  };
  const options = [];
  let asof = null;
  for (let page = 0; page < 4; page++) {   // 1 page pour une action, 2 pour SPY/QQQ
    const j = await alpacaJson(`/v1beta1/options/snapshots/${sym}`, params);
    if (!j) return null;
    for (const [option, s] of Object.entries(j.snapshots || {})) {
      if (option.slice(0, -15) !== root) continue;
      const q = s.latestQuote || {};
      options.push({ option, iv: s.impliedVolatility ?? null, bid: q.bp, ask: q.ap, t: q.t, ...s.greeks });
      if (q.t && (!asof || q.t > asof)) asof = q.t;
    }
    if (!j.next_page_token) break;
    params.page_token = j.next_page_token;
  }
  if (asof && Date.now() - Date.parse(asof) > DEAD_MS) return { asof, options: [] };   // titre radié
  return { asof, options };
}

// ── Horloge de la séance US (heure de New York, source unique : market-hours.js) ──
const { EXCHANGES, exchangeLocal } = globalThis.DXMarket;
const { dteTo } = globalThis.DXExpiry;
const NYSE = EXCHANGES.find(e => e.key === 'nyse');
const [OPEN, CLOSE] = NYSE.sessions[0];                       // 9:30 et 16:00, en minutes
const closeOf = (date) => NYSE.earlyCloses[date] || CLOSE;    // 13:00 certaines veilles de fête
const nextDay = (date) => new Date(Date.parse(date) + DAY_MS).toISOString().slice(0, 10);
const isTradingDay = (date) => { const wd = new Date(date).getUTCDay(); return wd > 0 && wd < 6 && !NYSE.holidays.includes(date); };

// Cotation prise en pleine séance ? Hors du premier quart d'heure et des 5 dernières
// minutes, où les teneurs de marché élargissent leurs fourchettes.
export function isSessionQuote(t) {
  if (!t) return false;
  const { date, mins } = exchangeLocal(NYSE.tz, new Date(t));
  return isTradingDay(date) && mins >= OPEN + 15 && mins < closeOf(date) - 5;
}

// Donnée relevée à `at` encore valable ? Oui si elle a moins de `ttlMs`, ou si aucune séance
// US n'a eu lieu depuis : inutile de re-télécharger des cotations qui n'ont pas pu bouger.
export function isFresh(at, now = Date.now(), ttlMs = TTL_MS) {
  if (now - at < ttlMs) return true;
  const a = exchangeLocal(NYSE.tz, new Date(at)), n = exchangeLocal(NYSE.tz, new Date(now));
  let day = a.date;
  const settled = a.mins >= closeOf(day) + 30;                // options sur ETF jusqu'à 16:15 + 15 min de différé
  if (isTradingDay(day) && a.mins >= OPEN && !settled) return false;     // relevée en séance
  if (!isTradingDay(day) || settled) do day = nextDay(day); while (!isTradingDay(day));
  return n.date < day || (n.date === day && n.mins < OPEN);   // avant la séance suivante
}

// ── Maths d'options (fonctions pures, testables sans réseau) ─────────────────

const num = (x, d = 4) => (x != null && isFinite(x) ? Number(Number(x).toFixed(d)) : null);
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const midOf = (o) => (o && o.bid > 0 && o.ask >= o.bid ? (o.bid + o.ask) / 2 : null);

// Symbole OCC : « AAPL261218C00150000 » → échéance 2026-12-18, call, strike 150.
function parseOcc(option) {
  const m = /(\d\d)(\d\d)(\d\d)([CP])(\d{8})$/.exec(option);
  return m && { exp: `20${m[1]}-${m[2]}-${m[3]}`, type: m[4], strike: Number(m[5]) / 1000 };
}

// Regroupe les contrats par échéance puis par strike : Map exp → Map strike → { C, P }.
function byExpiry(options) {
  const out = new Map();
  for (const o of options) {
    const c = parseOcc(o.option);
    if (!c) continue;
    if (!out.has(c.exp)) out.set(c.exp, new Map());
    const strikes = out.get(c.exp);
    if (!strikes.has(c.strike)) strikes.set(c.strike, {});
    strikes.get(c.strike)[c.type] = o;
  }
  return out;
}

// Prix à terme lu dans les cotations (parité call-put, échéances ≤ 45 j) : dit si le spot
// utilisé pour choisir les strikes était le bon. null si aucun couple call/put coté.
export function parityForward(options, now = Date.now()) {
  let best = null;
  for (const [exp, strikes] of byExpiry(options)) {
    if (Date.parse(exp) - now > 45 * DAY_MS) continue;
    for (const [k, { C, P }] of strikes) {
      const c = midOf(C), p = midOf(P);
      if (c != null && p != null && (!best || Math.abs(c - p) < Math.abs(best.gap))) best = { k, gap: c - p };
    }
  }
  return best && best.k + best.gap;
}

// Alpaca ne calcule ni IV ni grecs pour les classes d'actions (BRK.B), alors que les
// cotations sont là : on en déduit l'IV du straddle (parité → forward, puis Black-Scholes
// inversé par dichotomie), aux conventions de bs.js. Complète `options` sur place.
export function fillMissingIv(options, now = Date.now()) {
  for (const [exp, strikes] of byExpiry(options)) {
    const T = (Date.parse(exp) + 21 * 3600000 - now) / (365 * DAY_MS);   // clôture US ≈ 21 h UTC
    for (const [k, { C, P }] of strikes) {
      const c = midOf(C), p = midOf(P);
      if (c == null || p == null || C.iv > 0 || P.iv > 0 || T <= 0) continue;
      const fwd = k + c - p;
      if (!(fwd > 0) || c + p <= Math.abs(fwd - k)) continue;            // aucune valeur temps
      let lo = 0.01, hi = 5;
      for (let i = 0; i < 40; i++) {
        const s = (lo + hi) / 2;
        if (bsStraddle(fwd, k, s, T).value < c + p) lo = s; else hi = s;
      }
      const g = bsStraddle(fwd, k, lo, T);
      const perLeg = { iv: lo, gamma: g.gamma / 2, vega: g.vega / 200, theta: g.thetaYr / 730 };   // vega /pt, theta /jour
      Object.assign(C, perLeg, { delta: (g.delta + 1) / 2 });
      Object.assign(P, perLeg, { delta: (g.delta - 1) / 2 });
    }
  }
}

// Surface ATM : une ligne par échéance, triées. C'est TOUT ce dont le site a besoin
// (~3 Ko au lieu de ~500 Ko par titre), et elle répond à n'importe quelle durée.
//   iv        IV ATM en % : moyenne calls+puts des strikes à ±1 % du spot, élargie à
//             ±2,5 % si la grille est espacée, sinon interpolée entre les deux strikes
//             qui encadrent le spot, sinon lue au seul strike coté s'il est à ±5 % ;
//   k         strike ATM (listé, coté si possible) ; strikeIv, grecs et mid du call sont
//             mesurés à CE strike ;
//   spreadPct fourchette bid/ask du straddle à ce strike, en % du mid, et sa date
//             `spreadOn` — null si la dernière cotation n'a pas été prise en pleine séance.
export function atmSurface(spot, options) {
  const out = [];
  for (const [exp, strikes] of byExpiry(options)) {
    const rows = [...strikes].map(([k, { C, P }]) => ({
      k, C, P, dist: Math.abs(k - spot) / spot,
      ivs: [C, P].filter(o => o && o.iv > 0.01 && o.iv < 5).map(o => o.iv),   // décimal : 0.25 = 25 %
    })).sort((a, b) => a.dist - b.dist);
    const rated = rows.filter(r => r.ivs.length);
    const ivsWithin = (d) => rated.filter(r => r.dist <= d).flatMap(r => r.ivs);
    const near = ivsWithin(0.01), wide = ivsWithin(0.025);
    let iv = near.length >= 2 ? mean(near) : wide.length >= 2 ? mean(wide) : null;
    if (iv == null) {
      const lo = rated.find(r => r.k <= spot), hi = rated.find(r => r.k > spot);
      if (lo && hi) iv = mean(lo.ivs) + (mean(hi.ivs) - mean(lo.ivs)) * (spot - lo.k) / (hi.k - lo.k);
      else if (rated[0]?.dist <= 0.05) iv = mean(rated[0].ivs);
    }
    const atm = rated[0] || rows[0];
    const ref = (atm.C?.iv > 0 ? atm.C : atm.P) || {};
    // Spread du straddle ATM : proxy DIRECT de la liquidité de ce qu'on trade réellement.
    const quoted = [atm.C, atm.P].filter(o => midOf(o) != null && isSessionQuote(o.t));
    const bid = quoted.reduce((s, o) => s + o.bid, 0), ask = quoted.reduce((s, o) => s + o.ask, 0);
    out.push({
      exp, k: atm.k, iv: iv != null ? num(iv * 100, 1) : null,
      strikeIv: atm.ivs.length ? num(mean(atm.ivs) * 100, 1) : null,
      delta: num(ref.delta), gamma: num(ref.gamma, 5), vega: num(ref.vega), theta: num(ref.theta),
      mid: num(midOf(ref), 2),
      spreadPct: quoted.length ? num((ask - bid) / ((ask + bid) / 2) * 100, 1) : null,
      spreadOn: quoted.length ? quoted[0].t.slice(0, 10) : null,
    });
  }
  return out.sort((a, b) => (a.exp < b.exp ? -1 : 1));
}

// Interpolation au DTE cible, linéaire en variance totale (σ²·t).
export function ivAtDte(term, days) {
  if (!term || !term.length) return null;
  let lo = term[0], hi = term[term.length - 1];
  for (const p of term) if (p.dte <= days) lo = p;
  for (let i = term.length - 1; i >= 0; i--) if (term[i].dte >= days) hi = term[i];
  if (lo.dte === hi.dte) return Number(lo.iv.toFixed(1));
  const vLo = (lo.iv / 100) ** 2 * lo.dte, vHi = (hi.iv / 100) ** 2 * hi.dte;
  const v = vLo + (vHi - vLo) * (days - lo.dte) / (hi.dte - lo.dte);
  return Number((Math.sqrt(Math.max(0, v / days)) * 100).toFixed(1));
}

// Lit une surface à une durée donnée (les DTE sont recalculés à la lecture : une surface
// de vendredi reste juste dimanche). null si aucune IV exploitable.
export function bundleAt(symbol, surface, dte, now = Date.now()) {
  const exps = surface.exps.map(e => ({ ...e, dte: dteTo(e.exp, now) }));
  const term = exps.filter(e => e.iv != null && e.dte >= 3).map(e => ({ dte: e.dte, iv: e.iv }));
  const iv = ivAtDte(term, dte);
  if (iv == null) return null;
  let g = null;   // échéance cotée la plus proche de la durée demandée
  for (const e of exps) if (e.strikeIv != null && e.dte >= 1 && (!g || Math.abs(e.dte - dte) < Math.abs(g.dte - dte))) g = e;
  const spreadOk = g?.spreadPct != null && now - Date.parse(g.spreadOn) < SPREAD_MAX_MS;
  return {
    symbol, underlying: surface.symbol, spot: surface.spot, dte, iv, iv30: ivAtDte(term, 30), term,
    greeks: g && {
      strike: g.k, expiry: g.exp, dte: g.dte, iv: g.strikeIv,
      delta: g.delta, gamma: g.gamma, vega: g.vega, theta: g.theta, mid: g.mid,
      spreadPct: spreadOk ? g.spreadPct : null, spreadOn: spreadOk ? g.spreadOn : null,
    },
    asof: surface.asof, stale: !!surface.stale, source: 'alpaca',
  };
}

// ── Pipeline IV ──────────────────────────────────────────────────────────────

// Reprend, échéance par échéance, les spreads de séance que les nouvelles cotations ne
// donnent pas (marché fermé). bundleAt écarte ceux devenus trop vieux.
function keepSessionSpreads(surface, previous) {
  const old = new Map(previous.exps.map(e => [e.exp, e]));
  for (const e of surface.exps) {
    const o = old.get(e.exp);
    if (e.spreadPct == null && o) { e.spreadPct = o.spreadPct; e.spreadOn = o.spreadOn; }
  }
}

async function loadSurface(sym, hint) {
  let spot = hint || await spotOf(sym);
  let chain = spot ? await fetchChain(sym, spot) : null;
  if (hint && chain) {
    // Cours fourni périmé (gap, split…) → les strikes reçus ne sont pas ATM : on reprend
    // avec le cours de la source.
    const fwd = parityForward(chain.options);
    if (!chain.options.length || (fwd && Math.abs(fwd / spot - 1) > 0.03)) {
      spot = await spotOf(sym);
      chain = spot ? await fetchChain(sym, spot) : null;
    }
  }
  if (!chain) return null;
  fillMissingIv(chain.options);
  return { v: SURFACE_V, symbol: sym, spot, asof: chain.asof, exps: atmSurface(spot, chain.options) };
}

// Surface ATM d'un titre ou d'un indice (→ son ETF) : cache partagé si encore valable,
// sinon la source ; source injoignable → dernière surface RÉELLE connue, marquée `stale`
// (une vraie IV d'hier vaut mieux qu'une estimation d'aujourd'hui).
//   spot  : cours déjà connu de l'appelant → économise une requête ;
//   ttlMs : fraîcheur exigée en séance (le réchauffeur est plus strict que les pages).
export async function fetchSurface(symbol, { spot = null, ttlMs = TTL_MS } = {}) {
  const sym = proxyEtf(symbol);
  if (!US_TICKER.test(sym)) return null;
  return _cache(`surface:${sym}`, 60000, async () => {
    const cached = await kvCacheRead(`ATM:${sym}`);
    const hit = cached?.payload.v === SURFACE_V ? cached : null;
    if (hit && isFresh(hit.at, Date.now(), ttlMs)) return hit.payload;
    const live = await loadSurface(sym, spot);
    if (live) {
      if (hit) keepSessionSpreads(live, hit.payload);
      await kvCacheSet(`ATM:${sym}`, live);
      return live;
    }
    if (!hit || Date.now() - hit.at > STALE_MAX_MS) return null;
    logEvent('stale', { symbol: sym, asof: hit.payload.asof });
    return { ...hit.payload, stale: true };
  });
}

// IV et grecs ATM réels à la durée demandée, ou null (→ l'appelant estime et le dit) :
// { symbol, underlying, spot, dte, iv, iv30, term, greeks, asof, stale, source }.
export async function ivBundle(symbol, dte = 30, opts) {
  const sym = String(symbol).toUpperCase();
  const surface = await fetchSurface(sym, opts);
  return surface ? bundleAt(sym, surface, dte) : null;
}

// Titre sans options accessibles (Europe) : IV ESTIMÉE depuis la volatilité réalisée sur 60 séances.
// Toujours signalée comme telle par l'appelant. Ne sert ni à une prime IV − HV ni à une corrélation
// implicite : l'écart serait constant par construction, donc une prime inventée.
export const estimateIv = (hv60) => (hv60 > 0 ? Number((hv60 * 1.15).toFixed(1)) : null);

// ── Clôtures quotidiennes DATÉES (ajustées des splits) — pour HV/beta/corrélation ───
// Un indice est lu sur l'indice lui-même : l'ETF américain du CAC ou du DAX cote en dollars, à
// d'autres heures et avec d'autres jours fériés que ses composants.
const YAHOO_INDEX = { SPX: '^GSPC', NDX: '^NDX', DJI: '^DJI', CAC: '^FCHI', DAX: '^GDAXI' };

async function fetchYahooSeries(symbol, range = '1y', timeoutMs = 8000) {
  const j = await fetchJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(YAHOO_INDEX[symbol] || symbol)}?interval=1d&range=${range}`,
    timeoutMs
  );
  const res = j?.chart?.result?.[0];
  const closes = res?.indicators?.quote?.[0]?.close || [], ts = res?.timestamp || [];
  // Le soir, Yahoo laisse la dernière séance vide (constaté sur 100 titres sur 100) alors que
  // son cours est dans `meta`. Sans lui, le « dernier cours » du site serait celui de la veille.
  if (closes.length && closes.at(-1) == null) closes[closes.length - 1] = res.meta?.regularMarketPrice;
  const offset = res?.meta?.gmtoffset || 0;                    // date LOCALE de la place
  const out = closes.map((c, i) => ({ d: new Date(((ts[i] || 0) + offset) * 1000).toISOString().slice(0, 10), c }))
    .filter((p, i, a) => p.c != null && isFinite(p.c) && p.c > 0 && p.d !== a[i + 1]?.d);   // cours direct en double : le dernier gagne
  if (out.length >= 10) return out;
  // Actions de classe US : « BRK.B » s'écrit « BRK-B » chez Yahoo. Une seule
  // lettre après le point = classe d'action ; les suffixes de place (.PA, .DE…)
  // font 2+ lettres et ne doivent pas être convertis.
  if (/^[A-Z]+\.[A-Z]$/.test(symbol)) return fetchYahooSeries(symbol.replace('.', '-'), range, timeoutMs);
  return null;
}

async function fetchAlpacaSeries(symbol, maxBars) {
  // Yahoo muet sur un indice US → son ETF, qui cote aux mêmes heures. Jamais pour CAC/DAX :
  // mieux vaut aucune corrélation qu'une corrélation fausse.
  const sym = /^(SPX|NDX|DJI)$/.test(symbol) ? proxyEtf(symbol) : symbol;
  if (YAHOO_INDEX[sym] || !US_TICKER.test(sym)) return null;
  const j = await alpacaJson(`/v2/stocks/${sym}/bars`, {
    timeframe: '1Day', feed: 'sip', adjustment: 'split', limit: '2000',
    start: new Date(Date.now() - (maxBars * 1.5 + 10) * DAY_MS).toISOString().slice(0, 10),
    end: new Date(Date.now() - 16 * 60000).toISOString(),   // offre gratuite : SIP au-delà de 15 min
  });
  const out = (j?.bars || []).filter(b => b.c > 0).map(b => ({ d: String(b.t).slice(0, 10), c: b.c }));
  return out.length >= 10 ? out : null;
}

// Clôtures datées [{ d:'AAAA-MM-JJ', c }] d'un titre ou d'un indice, ou null. Yahoo d'abord : il
// couvre aussi l'Europe et préserve le quota Alpaca, gardé pour les options.
export async function fetchSeriesSmart(symbol, maxBars = 300) {
  return _cache(`closes:${symbol}:${maxBars}`, 300000, async () => {
    const yahoo = await fetchYahooSeries(symbol, maxBars > 520 ? '5y' : maxBars > 260 ? '2y' : '1y');
    if (yahoo && yahoo.length >= 30) return yahoo.slice(-maxBars);
    logEvent('fallback_alpaca_closes', { symbol, yahoo: yahoo ? yahoo.length : 0 });
    const closes = await fetchAlpacaSeries(symbol, maxBars) || yahoo;
    if (!closes) logEvent('closes_unavailable', { symbol });
    return closes ? closes.slice(-maxBars) : null;
  });
}
export async function fetchClosesSmart(symbol, maxBars) {
  const s = await fetchSeriesSmart(symbol, maxBars);
  return s && s.map(p => p.c);
}
