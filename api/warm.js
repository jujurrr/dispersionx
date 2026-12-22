// GET /api/warm?key=SECRET — « réchauffeur » du cache d'IV.
// À appeler toutes les ~10 min (cron externe gratuit, ex. cron-job.org).
// Il rafraîchit en DOUCEUR le cache Supabase partagé pour les symboles courants :
// quand un utilisateur charge une page en rafale, l'app LIT le cache au lieu
// d'entamer le quota de la source. Marché fermé, il ne re-télécharge rien.
// C'est aussi lui qui historise l'IV des INDICES (iv_history) : sans ce cron,
// seuls les titres scorés par les visiteurs le sont.
export const config = { runtime: 'edge' };

import { ivBundle } from './_lib/market-data.js';
import { recordIv } from './_lib/iv-history.js';

// Indices + composants courants des listes de démo. Ajuste au besoin.
const SYMBOLS = [
  'SPX', 'NDX', 'DJI', 'CAC', 'DAX',
  'AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'TSLA', 'AVGO', 'GOOGL',
  'COST', 'NFLX', 'AMD', 'JPM', 'V', 'UNH', 'LLY', 'GS', 'HD', 'CAT', 'ZS',
];

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

export default async (req) => {
  const key = new URL(req.url).searchParams.get('key');
  if (!process.env.WARM_KEY || key !== process.env.WARM_KEY) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const t0 = Date.now();
  const res = await mapLimit(SYMBOLS, 4, async (s) => {
    // 5 min < 15 min : on renouvelle AVANT que l'entrée n'expire pour les visiteurs.
    const b = await ivBundle(s, 30, { ttlMs: 5 * 60000 }).catch(() => null);
    if (!b || b.stale) return false;
    recordIv(s, b.iv).catch(() => {});   // snapshot d'IV du jour → historique → vrai IV Rank
    return true;
  });
  const warmed = res.filter(Boolean).length;
  return Response.json({ warmed, total: SYMBOLS.length, ms: Date.now() - t0 });
};
