export const config = { runtime: 'edge' };

import { ivBundle } from './_lib/market-data.js';

// GET /api/health            → statut de base
// GET /api/health?probe=data → teste en plus la source d'options (ok/ko, date de la
//                              dernière cotation, latence), pour le monitoring.
//                              ok:false = IV absentes, ou resservies d'un jour antérieur.
export default async (req) => {
  const day = new Date().getDay();
  const body = {
    status: 'ok',
    market_open: day >= 1 && day <= 5,
    timestamp: new Date().toISOString(),
  };

  let probe = false;
  try { probe = new URL(req.url).searchParams.get('probe') === 'data'; } catch {}
  if (probe) {
    const t0 = Date.now();
    const b = await ivBundle('SPY').catch(() => null);
    body.data_source = {
      provider: 'alpaca',
      ok: !!b && !b.stale,
      asof: b?.asof ?? null,
      latency_ms: Date.now() - t0,
    };
  }

  return Response.json(body);
};
