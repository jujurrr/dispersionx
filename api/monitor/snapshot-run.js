// GET /api/monitor/snapshot-run?key=SECRET — relevé des positions ouvertes.
// À appeler par un cron externe (ex. cron-job.org). Cadence au choix : 1×/jour
// après clôture US (historique quotidien) OU toutes les 15 min pendant la séance
// (suivi intraday). 15 min = plancher utile (différé de la source) ; plus fréquent =
// mêmes données. Pour CHAQUE position ouverte (cloud Supabase), reprend la
// stratégie au marché réel et append un snapshot mark-to-market :
//   { taken_at, total_pnl (vs entrée), daily_pnl (vs dernier relevé), net_vega,
//     net_theta, dte, coverage, mtm:true }
// puis COMPACTE l'historique (tout le jour + 1 clôture/jour antérieur) → le
// jsonb reste borné même à 15 min. La courbe P&L et les Δ se construisent ainsi.
// Une position échue reçoit un dernier relevé, son règlement (`final`), puis n'est plus reprise.
//
// Nécessite SUPABASE_URL + SUPABASE_SERVICE_KEY (mêmes variables que alerts/run,
// clé service = accès à toutes les positions, hors RLS). Positions locales
// (navigateur) non concernées : elles n'existent pas côté serveur.
export const config = { runtime: 'edge' };

import { repriceStrategy, liveMarket, compactSnapshots } from '../_lib/reprice.js';
import { deltaDriftNotif, pnlNotif, insertNotif } from '../_lib/notify.js';

const SB_BASE = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const SB_KEY  = process.env.SUPABASE_SERVICE_KEY || '';
const sbHeaders = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' };

async function sbOpenPositions() {
  const url = `${SB_BASE}/rest/v1/positions?status=eq.open&select=id,user_id,name,strategy,snapshots`;
  const r = await fetch(url, { headers: sbHeaders, signal: AbortSignal.timeout(8000) });
  return r.ok ? r.json() : [];
}
async function sbPatchSnapshots(id, snapshots) {
  return fetch(`${SB_BASE}/rest/v1/positions?id=eq.${id}`, {
    method: 'PATCH',
    headers: { ...sbHeaders, Prefer: 'return=minimal' },
    body: JSON.stringify({ snapshots }),
    signal: AbortSignal.timeout(6000),
  });
}

// Dernier P&L mark-to-market déjà enregistré (pour le P&L quotidien). `total_pnl_dyn` inclut la
// couverture estimée au fil des jours ; absent des relevés anciens ou pris sans clôtures.
function lastMtmPnl(snaps) {
  const s = (snaps || []).findLast(x => x && x.mtm && typeof (x.total_pnl_dyn ?? x.total_pnl) === 'number');
  return s ? s.total_pnl_dyn ?? s.total_pnl : null;
}

export default async (req) => {
  const key = new URL(req.url).searchParams.get('key');
  const expected = process.env.ALERTS_KEY || process.env.WARM_KEY;
  if (!expected || key !== expected) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (!SB_BASE || !SB_KEY) return Response.json({ error: 'not_configured' }, { status: 501 });

  const positions = await sbOpenPositions();
  if (!positions.length) return Response.json({ checked: 0, snapped: 0 });

  let snapped = 0, failed = 0, notified = 0;
  // Séquentiel : ménage le quota de la source ; le cache 15 min partagé
  // dédoublonne les symboles récurrents entre positions.
  for (const p of positions) {
    const strategy = p.strategy;
    if (!strategy || !Array.isArray(strategy.components) || !strategy.components.length) continue;
    if ((p.snapshots || []).some(x => x && x.final)) continue;   // échue et déjà réglée
    try {
      const v = await repriceStrategy(strategy, liveMarket);
      if (v.total_pnl == null) { failed++; continue; }           // clôture d'échéance pas encore connue
      const snaps = (Array.isArray(p.snapshots) ? p.snapshots : []).filter(x => x && x.taken_at !== v.asof);
      const prev = lastMtmPnl(snaps.filter(x => x.taken_at < v.asof)), shown = v.total_pnl_dyn ?? v.total_pnl;
      snaps.push({
        taken_at: v.asof,
        total_pnl: v.total_pnl,
        total_pnl_dyn: v.total_pnl_dyn,   // couverture remise à neutre chaque soir (estimée)
        daily_pnl: prev == null ? null : Math.round((shown - prev) * 100) / 100,
        net_vega: v.net_vega,
        net_theta: v.net_theta,
        dte: v.dte,
        coverage: v.coverage,
        mtm: true,
        ...(v.final ? { final: true } : null),
      });
      // Compaction : autorise une cadence intraday (jusqu'à 15 min, le plancher
      // du différé) sans faire grossir le jsonb — tout le jour + 1 clôture
      // par jour antérieur.
      const r = await sbPatchSnapshots(p.id, compactSnapshots(snaps));
      if (r && r.ok) snapped++; else failed++;

      // Notifications « intelligentes » (dérive de delta + seuils de P&L).
      // Isolé : une erreur ici ne doit JAMAIS compromettre le relevé ci-dessus.
      if (p.user_id && !v.expired) {   // une position échue n'a plus rien à rééquilibrer
        try {
          for (const n of [deltaDriftNotif(p, v), pnlNotif(p, v)]) {
            if (n && await insertNotif(SB_BASE, sbHeaders, p.user_id, n)) notified++;
          }
        } catch { /* table notifications absente ou réseau → on ignore */ }
      }
    } catch { failed++; }
  }
  return Response.json({ checked: positions.length, snapped, failed, notified });
};
