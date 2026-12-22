// POST /api/correlation/implied
// Body: { index, tickers[], weights?[], duration? }
// Corrélation implicite RÉELLE d'un panier (formule Cboe) à partir des IV ATM de l'indice et des
// composants au ténor demandé. C'est l'ancre de la prime de dispersion ρ_impl − ρ_réalisée. Tout le
// calcul est dans _lib/implied-corr.js. Indice indisponible ou couverture insuffisante →
// rho_impl:null (l'appelant retombe alors sur son défaut).
export const config = { runtime: 'edge' };

import { allow, tooMany } from '../_lib/ratelimit.js';
import { basketImpliedCorr } from '../_lib/implied-corr.js';

export default async (req) => {
  if (!allow(req, { limit: 60, windowMs: 10000 })) return tooMany();
  let body = {};
  try { body = await req.json(); } catch {}
  return Response.json(await basketImpliedCorr({
    index: String(body.index || 'SPX').toUpperCase(),
    duration: Math.max(7, Math.min(Number(body.duration) || 30, 120)),
    tickers: Array.isArray(body.tickers) ? body.tickers.map(t => String(t).toUpperCase().trim()).filter(Boolean) : [],
    weights: Array.isArray(body.weights) ? body.weights : [],
  }));
};
