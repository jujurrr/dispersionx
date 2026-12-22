// GET /api/warm?key=SECRET — « réchauffeur » du cache d'IV.
// À appeler toutes les ~10 min (cron externe gratuit, ex. cron-job.org).
// Il rafraîchit en DOUCEUR le cache Supabase partagé : les indices à chaque passage,
// et tout l'univers US par tranches (tour complet en ~2 h, soit ~3 par séance).
// Marché fermé, il ne re-télécharge rien. Il garantit deux choses que les visites
// ne font que par chance :
//   • chaque titre a un spread mesuré EN SÉANCE (hors séance ils sont inexploitables,
//     cf. market-data.js) — pour TOUS les titres, sinon le classement comparerait des
//     coûts mesurés à des coûts historiques ;
//   • l'IV du jour est historisée (iv_history), indices compris → vrai IV Rank.
export const config = { runtime: 'edge' };

import { ivBundle } from './_lib/market-data.js';
import { recordIv } from './_lib/iv-history.js';
import { INDEX_DATA } from './indices/[symbol]/components.js';

const INDICES = Object.keys(INDEX_DATA);   // lus sur leur ETF (SPX → SPY…)
// Titres US de tous les indices (les européens, .PA/.DE…, n'ont pas d'options US).
const UNIVERSE = [...new Set(Object.values(INDEX_DATA).flat().map(row => String(row[0]).toUpperCase()))]
  .filter(t => !/\.[A-Z]{2,}$/.test(t));
// Nombre PREMIER de tranches : quelle que soit la cadence du cron (5, 10, 15 min…),
// toutes finissent par passer. ~46 titres par passage, soit une dizaine de secondes.
const CHUNKS = 11;

export function warmBatch(now = Date.now()) {
  const size = Math.ceil(UNIVERSE.length / CHUNKS), i = Math.floor(now / 60000) % CHUNKS;
  return [...INDICES, ...UNIVERSE.slice(i * size, (i + 1) * size)];
}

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
  const batch = warmBatch(t0);
  const res = await mapLimit(batch, 4, async (s) => {
    // 5 min < 15 min : on renouvelle AVANT que l'entrée n'expire pour les visiteurs.
    const b = await ivBundle(s, 30, { ttlMs: 5 * 60000 }).catch(() => null);
    if (!b || b.stale) return false;
    recordIv(s, b.iv).catch(() => {});   // snapshot d'IV du jour → historique → vrai IV Rank
    return true;
  });
  const warmed = res.filter(Boolean).length;
  return Response.json({ warmed, total: batch.length, universe: UNIVERSE.length, ms: Date.now() - t0 });
};
