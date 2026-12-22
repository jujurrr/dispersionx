// POST /api/backtest/dispersion
// Body: { tickers: string[], index: string, horizon?: number }
// Prime de corrélation qu'un panier aurait captée depuis 2022 : à chaque entrée, ρ implicite de l'INDICE
// lue sur les options de ce jour-là, moins ρ réalisée par le panier jusqu'à l'échéance.
// Ce n'est pas un P&L : ni primes exactes, ni coûts, ni chemin de couverture.
//
// Le chercheur choisit ses paniers sur les 60 dernières séances. Les juger sur cette même période
// serait se corriger soi-même : les fenêtres qui la touchent sont exclues.
export const config = { runtime: 'edge' };

import { allow, tooMany } from '../_lib/ratelimit.js';
import { fetchSeriesSmart } from '../_lib/market-data.js';
import { returnsGrid, averagePairCorrelation } from '../_lib/dispersion-math.js';
import { impliedCorrHistory, REALIZED_WINDOW, percentileOf, mapLimit } from '../_lib/implied-corr.js';

const MIN_PRIOR = 26;   // relevés hebdomadaires passés exigés pour un percentile (6 mois)

export default async (req) => {
  if (!allow(req, { limit: 120, windowMs: 10000 })) return tooMany();
  let body = {};
  try { body = await req.json(); } catch {}
  const tickers = [...new Set((body.tickers || []).map(s => String(s).toUpperCase()))].slice(0, 25);
  const index   = String(body.index || 'SPX').toUpperCase();
  const horizon = Math.max(7, Math.min(Number(body.horizon) || 30, 90));
  if (tickers.length < 2) return Response.json({ error: 'need_2_tickers' }, { status: 400 });

  const hist = await impliedCorrHistory(index, horizon);
  if (!hist) return Response.json({ index, unavailable: true, reason: 'no_listed_options' });

  const series = await mapLimit(tickers, 12, t => fetchSeriesSmart(t, 1300).catch(() => null));
  const valid = tickers.filter((t, i) => series[i]);
  if (valid.length < 2) return Response.json({ error: 'no_history' }, { status: 502 });

  const grid = returnsGrid(series.filter(Boolean));
  const win = Math.max(5, Math.round(horizon * 21 / 30));                  // séances jusqu'à l'échéance
  const end = grid.dates.length - 1 - REALIZED_WINDOW;                     // période de sélection exclue
  const windows = [];
  let t = 0, free = 0;                                                     // fenêtres SANS recouvrement
  hist.forEach((h, k) => {
    while (t < grid.dates.length - 1 && grid.dates[t + 1] <= h.d) t++;
    if (grid.dates[t] > h.d || t < free || t + win > end) return;
    const real = averagePairCorrelation(grid, t + 1, t + win);
    if (real == null) return;
    // Rang de l'implicite dans son seul PASSÉ : aucun regard sur l'avenir.
    windows.push({ date: h.d, rho_impl: h.rho, rho_real: Number(real.toFixed(3)), edge: Number(((h.rho - real) * 100).toFixed(2)),
      pct: k >= MIN_PRIOR ? percentileOf(h.rho, hist.slice(0, k).map(x => x.rho)) : null });
    free = t + win;
  });
  if (windows.length < 5) return Response.json({ error: 'no_windows' }, { status: 502 });

  let cum = 0;
  const cumulative = windows.map(w => { cum += w.edge; return { date: w.date, cum: Number(cum.toFixed(2)) }; });
  const edges = windows.map(w => w.edge), n = edges.length, avg = cum / n;
  const sd = Math.sqrt(edges.reduce((s, e) => s + (e - avg) ** 2, 0) / (n - 1));
  return Response.json({
    index, horizon, n_windows: n, n_tickers: valid.length, skipped: tickers.filter(x => !valid.includes(x)),
    windows, cumulative,
    stats: {
      hit_rate: Number((edges.filter(e => e > 0).length / n * 100).toFixed(0)),
      avg_edge: Number(avg.toFixed(2)),
      margin: Number((2 * sd / Math.sqrt(n)).toFixed(1)),   // ± 2 erreurs standard : le bruit de la moyenne
      cum_edge: Number(cum.toFixed(1)),
      best: Number(Math.max(...edges).toFixed(1)), worst: Number(Math.min(...edges).toFixed(1)),
    },
    history: { from: windows[0].date, to: windows.at(-1).date, source: 'options' },
  });
};
