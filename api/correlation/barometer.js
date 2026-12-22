// POST /api/correlation/barometer
// Body: { index: string }
// « La corrélation de l'indice est-elle chère ? » : ρ implicite du jour (options cotées), son rang dans
// son historique RÉEL depuis 2020, et la prime sur la corrélation réalisée. Les deux termes de la
// prime, aujourd'hui comme dans le passé, sont mesurés de la même façon.
export const config = { runtime: 'edge' };

import { allow, tooMany } from '../_lib/ratelimit.js';
import { fetchSeriesSmart, mapLimit } from '../_lib/market-data.js';
import { kvCacheGet, kvCacheSet } from '../_lib/iv-cache.js';
import { returnsGrid, averagePairCorrelation } from '../_lib/dispersion-math.js';
import { indexAnchor, impliedCorrHistory, realizedBasket, REALIZED_WINDOW, percentileOf, correlationVerdict } from '../_lib/implied-corr.js';

const r3 = x => Number(x.toFixed(3)), pts = x => Number((x * 100).toFixed(1));

export default async (req) => {
  if (!allow(req, { limit: 120, windowMs: 10000 })) return tooMany();
  let body = {};
  try { body = await req.json(); } catch {}
  const index = String(body.index || 'SPX').toUpperCase();

  const hist = await impliedCorrHistory(index);
  if (!hist) return Response.json({ index, unavailable: true, reason: 'no_listed_options' });
  const cached = await kvCacheGet('BARO:' + index, 15 * 60000);
  if (cached) return Response.json({ ...cached, cached: true });

  // Cours nécessaires : la fenêtre du jour, et celles des relevés récents dont la réalisée n'est pas en base.
  const names = realizedBasket(index), recent = hist.find(h => h.real == null);
  const bars = Math.min(1300, REALIZED_WINDOW + 70 + (recent ? Math.ceil((Date.now() - Date.parse(recent.d)) / 86400000 * 0.7) : 0));
  const [anchor, series] = await Promise.all([
    indexAnchor(index).catch(() => null),
    mapLimit(names, 10, t => fetchSeriesSmart(t, bars).catch(() => null)),
  ]);
  const ok = series.filter(Boolean);
  if (anchor?.rho_impl == null) return Response.json({ error: 'no_implied' }, { status: 502 });
  if (ok.length < names.length / 2) return Response.json({ error: 'no_price_data' }, { status: 502 });

  const grid = returnsGrid(ok), last = grid.dates.length - 1;
  const realAt = (t) => t >= REALIZED_WINDOW ? averagePairCorrelation(grid, t - REALIZED_WINDOW + 1, t) : null;
  const real = realAt(last);
  if (real == null) return Response.json({ error: 'no_price_data' }, { status: 502 });

  // Prime passée : ρ implicite du jour J − ρ réalisée des 60 séances finissant à J.
  const points = [];
  let t = 0;
  for (const h of hist) {
    while (t < last && grid.dates[t + 1] <= h.d) t++;
    const r = h.real ?? (grid.dates[t] <= h.d ? realAt(t) : null);
    if (r != null) points.push({ date: h.d, impl: h.rho, real: r3(r) });
  }
  const impl = anchor.rho_impl, prime = pts(r3(impl) - r3(real));   // différence des deux chiffres AFFICHÉS
  const percentile = percentileOf(impl, hist.map(h => h.rho));
  const result = {
    index, n_tickers: ok.length,
    current: { impl: r3(impl), real: r3(real), prime, percentile,
      prime_percentile: points.length >= 50 ? percentileOf(prime, points.map(p => pts(p.impl - p.real))) : null,
      ...correlationVerdict({ percentile, prime }) },
    // `gap` : aucun relevé entre la fin de l'historique et aujourd'hui → la courbe s'interrompt.
    series: [...points, ...(Date.parse(grid.dates[last]) - Date.parse(hist.at(-1).d) > 21 * 86400000 ? [{ date: hist.at(-1).d, impl: null, real: null, gap: true }] : []),
      { date: grid.dates[last], impl: r3(impl), real: r3(real) }],
    history: { from: hist[0].d, to: hist.at(-1).d, n: hist.length, source: 'options' },
    updated: new Date().toISOString(),
  };
  kvCacheSet('BARO:' + index, result).catch(() => {});
  return Response.json(result);
};
