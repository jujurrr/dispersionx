// POST /api/correlation/matrix
// Body: { tickers: string[], index: string, days?: number, history?: boolean }
// Corrélation RÉALISÉE d'un panier : matrice de paires sur les `days` dernières séances, moyenne, et
// (history:true) son évolution hebdomadaire sur un an, avec en regard la corrélation implicite réelle
// de l'indice aux mêmes dates quand elle existe. L'implicite du JOUR n'est pas ici : c'est l'ancre
// de /api/correlation/implied.
export const config = { runtime: 'edge' };

import { allow, tooMany } from '../_lib/ratelimit.js';
import { fetchSeriesSmart, mapLimit } from '../_lib/market-data.js';
import { returnsGrid, gridCorrelation, averagePairCorrelation } from '../_lib/dispersion-math.js';
import { impliedCorrHistory } from '../_lib/implied-corr.js';

const r3 = x => Number(x.toFixed(3));

export default async (req) => {
  if (!allow(req, { limit: 120, windowMs: 10000 })) return tooMany();
  let body = {};
  try { body = await req.json(); } catch {}
  const tickers = [...new Set((body.tickers || []).map(s => String(s).toUpperCase()))].slice(0, 25);
  const index = String(body.index || 'SPX').toUpperCase();
  const days  = Math.max(20, Math.min(Number(body.days) || 60, 120));   // séances de bourse
  if (tickers.length < 2) return Response.json({ error: 'need_2_tickers' }, { status: 400 });

  const series = await mapLimit(tickers, 12, t => fetchSeriesSmart(t, body.history ? 330 : days + 70).catch(() => null));
  const valid = tickers.filter((t, i) => series[i] && series[i].length > days * 0.7);
  if (valid.length < 2) return Response.json({ error: 'no_price_data' }, { status: 502 });

  const grid = returnsGrid(series.filter((s, i) => valid.includes(tickers[i])));
  const last = grid.dates.length - 1, rho = (to) => averagePairCorrelation(grid, to - days + 1, to);
  const real = rho(last);
  if (real == null) return Response.json({ error: 'no_price_data' }, { status: 502 });

  let history = [];
  if (body.history) {
    const impl = await impliedCorrHistory(index);
    for (let t = last; t >= days && history.length < 52; t -= 5) {
      const d = grid.dates[t], r = rho(t);
      const i = impl && impl.filter(p => p.d <= d).at(-1);
      if (r != null) history.push({ d, real: r3(r), impl: i && Date.parse(d) - Date.parse(i.d) <= 9 * 86400000 ? i.rho : null });
    }
    history.reverse();
  }

  return Response.json({
    matrixTickers: valid,
    // null = paire non mesurable (trop peu de séances communes) : jamais une valeur par défaut.
    matrix: valid.map((_, i) => valid.map((_, j) => { if (i === j) return 1; const c = gridCorrelation(grid.ret[i], grid.ret[j], last - days + 1, last); return c == null ? null : r3(c); })),
    rho_real: r3(real), history, days, asof: grid.dates[last],
    n_tickers: valid.length, source: 'yahoo', skipped: tickers.filter(t => !valid.includes(t)),
  });
};
