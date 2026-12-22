// GET /api/vol/spx
// IV ATM réelle + HV30/HV252 + structure par terme du S&P 500
// Sources : options SPY (IV/terme, différées 15 min) ; clôtures de l'indice
//           lui-même (^GSPC) pour la HV et le niveau `spot`.
export const config = { runtime: 'edge' };

import { allow, tooMany } from '../_lib/ratelimit.js';

import { ivBundle, fetchClosesSmart } from '../_lib/market-data.js';

function hvFromCloses(closes, window) {
  if (!closes || closes.length < window + 1) return null;
  const rets = [];
  for (let i = closes.length - window; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1);
  return Number((Math.sqrt(v * 252) * 100).toFixed(1));
}

export default async (req) => {
  if (!allow(req, { limit: 120, windowMs: 10000 })) return tooMany();
  const [bundle, closes] = await Promise.all([
    ivBundle('SPX', 30),
    fetchClosesSmart('SPX', 300),
  ]);

  const hv30  = hvFromCloses(closes, 30);
  const hv252 = hvFromCloses(closes, 252);

  // Repli honnête : sans donnée d'options, l'IV est marquée estimée
  const ivAtm = bundle?.iv ?? (hv30 ? Number((hv30 * 1.12).toFixed(1)) : null);

  return Response.json({
    iv_atm:      ivAtm,
    iv30:        bundle?.iv30 ?? null,
    hv30,
    hv252,
    iv_minus_hv: ivAtm != null && hv30 != null ? Number((ivAtm - hv30).toFixed(1)) : null,
    term:        bundle?.term ?? null,
    spot:        closes?.at(-1) ?? null,   // niveau de l'indice (le spot du bundle est celui de SPY)
    asof:        bundle?.asof ?? null,
    source:      bundle ? bundle.source : 'hv_estimate',
  }, {
    headers: {
      'Cache-Control': 'public, s-maxage=900, stale-while-revalidate=3600',
      'Netlify-CDN-Cache-Control': 'public, s-maxage=900, stale-while-revalidate=3600',
    },
  });
};
