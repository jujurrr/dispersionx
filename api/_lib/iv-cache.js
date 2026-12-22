// Cache PARTAGÉ (Supabase, table iv_cache) — indépendant de la région Vercel.
// Le cache CDN est PAR RÉGION alors que le quota des sources est commun à tout le
// site : dès qu'UNE région a téléchargé une donnée, elle est stockée ici et TOUTES
// la relisent, au lieu de la re-télécharger ou de retomber sur une estimation.
//
// La clé va dans la colonne `symbol`, avec dte=0 : « ATM:AAPL » (surface d'options),
// « EARN:AAPL » (prochain résultat), « IMPCORR:… » (corrélation implicite).
//
// Non-cassant : sans SUPABASE_SERVICE_KEY (variable d'env serveur), le cache
// est désactivé et le comportement actuel est conservé. Écritures via la clé
// service (serveur uniquement, jamais exposée au client).

const BASE = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const KEY  = process.env.SUPABASE_SERVICE_KEY || '';
const enabled = !!(BASE && KEY);

// Lecture brute → { payload, at } (at = date d'écriture, ms) ou null. L'appelant juge
// lui-même de la fraîcheur.
export async function kvCacheRead(key) {
  if (!enabled) return null;
  try {
    const r = await fetch(
      `${BASE}/rest/v1/iv_cache?symbol=eq.${encodeURIComponent(key)}&dte=eq.0&select=payload,fetched_at`,
      { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(4000) }
    );
    if (!r.ok) return null;
    const row = (await r.json())?.[0];
    return row && row.payload ? { payload: row.payload, at: new Date(row.fetched_at).getTime() } : null;
  } catch { return null; }
}
export async function kvCacheGet(key, ttlMs) {
  const hit = await kvCacheRead(key);
  return hit && Date.now() - hit.at <= ttlMs ? hit.payload : null;
}
export async function kvCacheSet(key, payload) {
  if (!enabled || !payload) return;
  try {
    await fetch(`${BASE}/rest/v1/iv_cache`, {
      method: 'POST',
      headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ symbol: key, dte: 0, payload, fetched_at: new Date().toISOString() }),
      signal: AbortSignal.timeout(4000),
    });
  } catch { /* best-effort */ }
}
