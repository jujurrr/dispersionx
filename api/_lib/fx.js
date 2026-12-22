// Euros pour 1 dollar. Sources gratuites et redistribuables, sans clé : BCE via Frankfurter, repli
// open.er-api.com. Partagé par /api/fx (affichage) et /api/quotes/batch (cours européens).
import { makeCache } from './market-data.js';

// La BCE publie UNE fois par jour : rafraîchir plus souvent n'apporterait rien.
export const FX_TTL_S = 300;
const cached = makeCache({ maxEntries: 4 });

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
  return r.ok ? r.json() : null;
}
// { usd_eur, asof, source } ou null.
export function fetchUsdEur() {
  return cached('usd_eur', FX_TTL_S * 1000, async () => {
    try {
      const d = await getJson('https://api.frankfurter.app/latest?from=USD&to=EUR'), v = Number(d?.rates?.EUR);
      if (v > 0) return { usd_eur: v, asof: d.date || null, source: 'ecb/frankfurter' };
    } catch { /* repli */ }
    try {
      const d = await getJson('https://open.er-api.com/v6/latest/USD'), v = Number(d?.rates?.EUR);
      if (v > 0) return { usd_eur: v, asof: d.time_last_update_utc || null, source: 'open.er-api' };
    } catch { /* indisponible */ }
    return null;
  });
}

// Places en euros couvertes par nos indices. Un suffixe inconnu n'est pas converti au hasard.
export const isEuroTicker = (sym) => /\.(PA|DE|AS|MI|MC|BR)$/.test(sym);
