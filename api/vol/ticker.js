// POST /api/vol/ticker
// Body: { ticker: string, index?: string }            — mode détail
//    OR { tickers: string[], index?: string }          — mode batch (liste)
// HV30/60/90 depuis les clôtures, IV RÉELLE depuis les options cotées
// (différées 15 min ; repli MarketData si token, sinon estimation marquée comme telle), beta et ρ
// contre l'indice, rendements appariés par date. L'écart IV − HV n'est donné que sur une IV réelle.
export const config = { runtime: 'edge' };

import { allow, tooMany } from '../_lib/ratelimit.js';

import { ivBundle, ivAtDte, fetchSeriesSmart, estimateIv } from '../_lib/market-data.js';
import { alignedReturns, pearson, betaOf } from '../_lib/dispersion-math.js';

const TENORS = [14, 30, 60, 90, 120];   // structure par terme rendue pour un panier (jours)
const MIN_COMMON = 60;                  // séances communes exigées pour ρ et beta sur 90 séances

function logReturns(closes) {
  const r = [];
  for (let i = 1; i < closes.length; i++) r.push(Math.log(closes[i] / closes[i - 1]));
  return r;
}

function hvFromRets(rets, window) {
  if (!rets || rets.length < window) return null;
  const slice = rets.slice(-window);
  const m = slice.reduce((a, b) => a + b, 0) / slice.length;
  const v = slice.reduce((a, b) => a + (b - m) ** 2, 0) / (slice.length - 1);
  return Number((Math.sqrt(v * 252) * 100).toFixed(2));
}

// HV 30 séances glissante, datée, sur les `take` dernières séances (pour les graphiques).
function rollingHV(series, rets, window = 30, take = 90) {
  const out = [];
  for (let i = Math.max(window, rets.length - take + 1); i <= rets.length; i++) {
    out.push({ d: series[i].d, hv: hvFromRets(rets.slice(i - window, i), window) });
  }
  return out;
}

// Beta et corrélation contre l'indice, sur les 90 dernières séances COMMUNES. null si trop peu.
function vsIndex(series, idx, n = 90) {
  const [x, y] = alignedReturns(series, idx, n);
  if (x.length < MIN_COMMON) return { beta: null, corr: null };
  return { beta: Number(betaOf(series, idx, n).toFixed(2)), corr: Number(pearson(x, y).toFixed(2)) };
}
const closesOf = (series) => series.map(p => p.c);

// Repli secondaire : IV ATM MarketData.app (si token configuré)
async function fetchIVMarketData(ticker, mdTok) {
  if (!mdTok) return null;
  try {
    const r = await fetch(
      `https://api.marketdata.app/v1/options/chain/${ticker}/?dte=30&side=call&strikeLimit=7`,
      { headers: { Authorization: `Bearer ${mdTok}` }, signal: AbortSignal.timeout(5000) }
    );
    if (!r.ok) return null;
    const d = await r.json();
    if (d.s !== 'ok' || !Array.isArray(d.iv) || !d.iv.length) return null;
    const up = (d.underlyingPrice || [])[0] || 0;
    let best = Math.floor(d.iv.length / 2), bestDiff = Infinity;
    (d.strike || []).forEach((s, i) => { const diff = Math.abs(s - up); if (diff < bestDiff) { bestDiff = diff; best = i; } });
    return d.iv[best] != null ? Number((d.iv[best] * 100).toFixed(1)) : null;
  } catch { return null; }
}

export default async (req) => {
  if (!allow(req, { limit: 120, windowMs: 10000 })) return tooMany();
  let body = {};
  try { body = await req.json(); } catch {}

  const mdTok    = process.env.MARKETDATA_API_TOKEN;
  const indexKey = (body.index || 'SPX').toUpperCase();

  // ── MODE BATCH ────────────────────────────────────────────────────
  if (Array.isArray(body.tickers)) {
    const tickers = body.tickers.slice(0, 20).map(t => String(t).toUpperCase());
    if (!tickers.length) return Response.json({ error: 'empty_tickers' }, { status: 400 });

    // Clôtures (HV/beta) + IV réelles (cache partagé 15 min)
    const [idx, series, ivs] = await Promise.all([
      fetchSeriesSmart(indexKey).catch(() => null),
      Promise.all(tickers.map(t => fetchSeriesSmart(t).catch(() => null))),
      Promise.all(tickers.map(t => ivBundle(t, 30).catch(() => null))),
    ]);

    let nReal = 0;
    const byDay = new Map();   // date → [somme des HV 30 j, nombre de titres]
    const results = tickers.map((ticker, ti) => {
      const s = series[ti], ivReal = ivs[ti];
      if (!s || s.length < 32) return { ticker, error: 'no_data' };
      const rets = logReturns(closesOf(s));
      const [hv30, hv60, hv90] = [30, 60, 90].map(w => hvFromRets(rets, w));
      for (const p of rollingHV(s, rets)) { const x = byDay.get(p.d) || [0, 0]; byDay.set(p.d, [x[0] + p.hv, x[1] + 1]); }
      if (ivReal?.iv != null) nReal++;
      const { beta, corr } = vsIndex(s, idx);
      return {
        ticker, hv30, hv60, hv90,
        iv_est: ivReal?.iv ?? estimateIv(hv60 ?? hv30), iv_src: ivReal?.iv != null ? ivReal.source : 'hv_estimate',
        spread: ivReal?.iv != null && hv30 != null ? Number((ivReal.iv - hv30).toFixed(1)) : null, beta, correlation: corr,
        term: ivReal ? TENORS.map(d => ({ dte: d, iv: ivAtDte(ivReal.term, d) })) : null,
        // Spread bid/ask RÉEL du straddle ATM (% du mid), déjà calculé sur les options
        // cotées. C'est le coût d'exécution du trade — le facteur que toute la recherche
        // désigne comme décisif (backtest/NETCOST_REPORT.md) — donc Construction en a besoin
        // par jambe. `spread` juste au-dessus est IV−HV : un autre concept, ne pas confondre.
        // null sans mesure récente en séance → l'appelant se replie sur la table historique.
        spread_pct: ivReal?.greeks?.spreadPct ?? null,
      };
    });

    return Response.json({
      results, index: indexKey,
      // HV 30 j moyenne des titres, séance par séance (n = titres ayant coté ce jour-là).
      basket_hv: [...byDay].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([d, [sum, n]]) => ({ d, hv: Number((sum / n).toFixed(2)), n })),
      source: nReal > 0 ? 'alpaca+hv' : 'yahoo_hv',
    });
  }

  // ── MODE DÉTAIL (ticker unique) ───────────────────────────────────
  const ticker = String(body.ticker || '').toUpperCase();
  if (!ticker) return Response.json({ error: 'ticker_required' }, { status: 400 });

  const [series, idx, bundle] = await Promise.all([
    fetchSeriesSmart(ticker),
    fetchSeriesSmart(indexKey).catch(() => null),
    ivBundle(ticker, 30).catch(() => null),
  ]);

  if (!series || series.length < 32)
    return Response.json({ error: 'insufficient_data', ticker }, { status: 502 });

  const rets = logReturns(closesOf(series));

  const hv30  = hvFromRets(rets, 30);
  const hv60  = hvFromRets(rets, 60);
  const hv90  = hvFromRets(rets, 90);
  const hv252 = hvFromRets(rets, Math.min(252, rets.length));
  const hv_history = rollingHV(series, rets).map(p => p.hv);

  // IV : options cotées (réelle) → MarketData (réelle, si token) → estimée depuis la HV
  const ivAtm = bundle?.iv ?? await fetchIVMarketData(ticker, mdTok);
  const iv_final    = ivAtm ?? estimateIv(hv60 ?? hv30);
  const iv_minus_hv = ivAtm != null && hv30 != null ? Number((ivAtm - hv30).toFixed(1)) : null;

  const { beta, corr } = vsIndex(series, idx);

  return Response.json({
    ticker,
    index:        indexKey,
    hv30,  hv60,  hv90,  hv252,
    iv_atm:       ivAtm,
    iv30:         bundle?.iv30 ?? null,
    iv_est:       iv_final,
    iv_minus_hv,
    hv_history,
    term:         bundle?.term ?? null,
    beta,
    correlation:  corr,
    spot:         bundle?.spot ?? null,
    asof:         bundle?.asof ?? null,
    source:       bundle ? bundle.source : (ivAtm ? 'marketdata' : 'hv_estimate'),
  });
};
