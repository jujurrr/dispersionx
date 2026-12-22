// GET /api/fx → { base:'USD', usd_eur:<number>, asof:<date>, source }
// Taux de change EUR pour 1 USD, pour l'AFFICHAGE des montants (conversion pure côté client, jamais
// stockée). Source et fréquence : _lib/fx.js.
export const config = { runtime: 'edge' };

import { fetchUsdEur, FX_TTL_S } from './_lib/fx.js';

export default async () => {
  const out = await fetchUsdEur();
  // Fail-safe côté client : sans taux, l'app force l'USD (jamais un chiffre faux).
  if (!out) return Response.json({ error: 'fx_unavailable' }, { status: 502 });
  return Response.json({ base: 'USD', ...out }, {
    headers: {
      'Cache-Control': `public, s-maxage=${FX_TTL_S}, stale-while-revalidate=86400`,
      'Netlify-CDN-Cache-Control': `public, s-maxage=${FX_TTL_S}, stale-while-revalidate=86400`,
    },
  });
};
