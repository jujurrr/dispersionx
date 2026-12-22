// GET /api/iv/[symbol]?dte=30
// IV RÉELLES différées 15 min : IV ATM interpolée au DTE demandé, IV à 30 j,
// structure par terme et grecs ATM. Un indice est lu sur son ETF coté, nommé
// dans `underlying` (SPX → SPY) : `spot` et `strike` sont alors ceux de l'ETF.
// Réponse en cache CDN 15 min (s-maxage).
export const config = { runtime: 'edge' };

import { ivBundle } from '../_lib/market-data.js';
import { cleanSymbol } from '../_lib/symbols.js';
import { allow, tooMany } from '../_lib/ratelimit.js';

export default async (req) => {
  if (!allow(req, { limit: 60, windowMs: 10000 })) return tooMany();
  const url = new URL(req.url);
  const parts = url.pathname.split('/');
  const symbol = cleanSymbol(decodeURIComponent(parts[3] || ''));
  const dteTarget = Math.max(5, Math.min(Number(url.searchParams.get('dte')) || 30, 180));
  if (!symbol) return Response.json({ error: 'symbol_required' }, { status: 400 });

  const bundle = await ivBundle(symbol, dteTarget);
  if (!bundle) return Response.json({ error: 'no_iv_data', symbol }, { status: 502 });

  // Structure par terme compacte (≤ 10 points répartis)
  const term = bundle.term || [];
  const step = Math.max(1, Math.ceil(term.length / 10));
  const termOut = term.filter((_, i) => i % step === 0 || i === term.length - 1);

  // Donnée resservie pendant une panne : cache court, pour repartir dès le retour de la source.
  const cache = bundle.stale ? 'public, s-maxage=60' : 'public, s-maxage=900, stale-while-revalidate=3600';
  return Response.json({ ...bundle, term: termOut }, {
    headers: { 'Cache-Control': cache, 'Netlify-CDN-Cache-Control': cache },
  });
};
