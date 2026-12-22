// Reprise d'une stratégie de dispersion aux données RÉELLES différées. Utilisé par :
//   • POST /api/monitor/reprice        → reprise à la demande (ouverture d'une position, Snapshot)
//   • GET  /api/monitor/snapshot-run   → cron qui ajoute un relevé à chaque position ouverte
//
// Chaque jambe est un STRADDLE au strike d'entrée K, revalorisé en Black-Scholes. Le P&L part de la
// prime d'entrée enregistrée et suit la valeur du straddle :
//   P&L = sens · prime_entrée · (valeur_aujourd'hui / valeur_à_l'entrée − 1)     sens = −1 indice, +1 composants
// Entrée et aujourd'hui comptent les jours de la même façon (js/lib/expiry.js) → P&L nul à l'ouverture.
//
// Passé l'échéance, la position est RÉGLÉE : chaque straddle vaut |S − K| à la clôture du jour
// d'échéance, et le résultat ne bouge plus. Avant, elle restait « en direct » à un jour de l'échéance
// pour toujours : son P&L suivait les cours des mois plus tard.
//
// Titre racheté et retiré de la cote : ses options sont réglées à son dernier cours, même avant l'échéance.
// Jambe sans options accessibles (Europe) : cours réel, IV d'entrée supposée inchangée → `covered: false`.

import '../../js/lib/market-hours.js';
import '../../js/lib/expiry.js';
import { ivBundle, fetchSeriesSmart, mapLimit } from './market-data.js';
import { proxyEtf } from './proxy-scale.js';
import { bsStraddle } from './bs.js';

const { clockOf, closeTime } = globalThis.DXExpiry;
export const BRENNER = 0.7978845608;   // √(2/π) — coefficient du straddle ATM
const CONTRACT = 100;                  // multiplicateur standard des options
const LAST_SESSION = 0.25;             // jour d'échéance, avant la clôture : il ne reste que la séance

// Straddle par action à `days` jours de l'échéance ; valeur intrinsèque une fois échu.
function straddleAt(S, K, ivPct, days) {
  if (!(S > 0 && K > 0)) return null;
  if (!(days > 0)) return { value: Math.abs(S - K), delta: Math.sign(S - K), gamma: 0, vega: 0, thetaYr: 0 };
  return bsStraddle(S, K, (ivPct || 0) / 100, days / 365);
}

// Grecs d'une jambe en $ de position (m = sens · contrats · 100) :
//   delta $ par +1 % · gamma Δ(delta $) par +1 % · vega $ par +1 pt d'IV · theta $ par jour
const dollarGreeks = (m, S, g) => ({
  delta: m * g.delta * S * 0.01, gamma: m * g.gamma * S * S * 1e-4, vega: m * g.vega * 0.01, theta: m * g.thetaYr / 365,
});

// IV d'entrée d'une jambe qui ne l'a pas stockée, tirée de sa prime (Brenner : P ≈ 0,8·S·σ·√T).
export function impliedEntryIv(premEntry, spotEntry, dteEntryYears, qty) {
  const denom = BRENNER * spotEntry * Math.sqrt(Math.max(1e-6, dteEntryYears)) * CONTRACT * Math.max(1, qty);
  if (!(denom > 0) || !(premEntry > 0)) return null;
  return (premEntry / denom) * 100;   // en %
}

// Compaction de l'historique des snapshots — autorise une cadence intraday
// (jusqu'à 15 min) sans faire grossir le jsonb sans fin :
//   • tous les points d'AUJOURD'HUI (série intraday), plafonnés aux `todayCap`
//     derniers (~une séance à 15 min + marge) ;
//   • un seul point par jour ANTÉRIEUR = le dernier (la clôture).
// Entrée triée par date croissante ; sortie chronologique.
export function compactSnapshots(snaps, now = Date.now(), todayCap = 40) {
  if (!Array.isArray(snaps) || !snaps.length) return snaps || [];
  const sorted = snaps.slice().sort((a, b) => String(a && a.taken_at).localeCompare(String(b && b.taken_at)));
  const todayStr = new Date(now).toISOString().slice(0, 10);
  const byDay = new Map();     // jour ISO -> [snapshots], ordre préservé
  const order = [];
  for (const s of sorted) {
    const day = (s && s.taken_at ? String(s.taken_at) : '').slice(0, 10) || '?';
    if (!byDay.has(day)) { byDay.set(day, []); order.push(day); }
    byDay.get(day).push(s);
  }
  const out = [];
  for (const day of order) {
    const arr = byDay.get(day);
    if (day === todayStr) out.push(...arr.slice(-todayCap));   // intraday du jour (borné)
    else out.push(arr[arr.length - 1]);                        // clôture des jours antérieurs
  }
  return out;
}

// Dernière clôture connue à la date `d` d'une série croissante [{ d, c }], ou null.
function closeOn(series, d) {
  let c = null;
  for (const p of series) { if (p.d > d) break; c = p.c; }
  return c;
}

function priceLeg(leg, quote, series, { start, today, expiry, total, days, expired }) {
  const K = leg.K, ivE = leg.iv > 0 ? leg.iv : impliedEntryIv(leg.prem, K, total / 365, leg.qty);
  // Le strike est le cours enregistré à l'entrée. S'il ne correspond pas au marché de ce jour-là (titre
  // européen converti en dollars, titre divisé depuis, ancien prix de repli à 100 $), on suit le titre
  // en POURCENTAGE : le P&L reste cohérent avec le strike et la prime enregistrés.
  const entryClose = start ? closeOn(series, start) : null;
  const rescaled = !leg.fx && entryClose > 0 && Math.abs(K / entryClose - 1) > 0.15;
  const scale = leg.fx || (rescaled ? K / entryClose : 1), last = series.length ? series[series.length - 1] : null;
  const priceOn = (d) => (closeOn(series, d) ?? K / scale) * scale;

  // Plus aucune clôture depuis dix jours : le titre a quitté la cote. Lors d'un rachat en numéraire, son dernier
  // cours est à quelques cents de l'offre.
  const delisted = last && (Date.parse(today) - Date.parse(last.d)) / 86400000 > 10 ? last.d : null, settled = expired || !!delisted;

  let S = null;
  if (expired && last && last.d >= expiry) S = closeOn(series, expiry) * scale;
  else if (delisted) S = last.c * scale;
  else if (!expired) S = quote ? quote.spot * scale : last ? last.c * scale : K;   // échue sans clôture ce jour-là → pas de règlement
  const iv = quote ? quote.iv : ivE, m = leg.dir * leg.qty * CONTRACT;
  const gE = straddleAt(K, K, ivE, total), gN = straddleAt(S, K, iv, settled ? 0 : days);
  const prem = leg.prem > 0 ? leg.prem : gE ? gE.value * CONTRACT * leg.qty : null;
  const cur = !gN || prem == null ? null : settled ? gN.value * CONTRACT * leg.qty : gE && gE.value > 0 ? prem * gN.value / gE.value : null;
  return {
    ...leg, prem, cur, S, ivE, iv, gE, gN, m, rescaled, delisted, series, priceOn,
    pnl: cur == null ? null : leg.dir * (cur - prem),
    covered: settled ? S != null : !!quote && ivE > 0 && K > 0,
  };
}

/* P&L d'une couverture remise à neutre CHAQUE SOIR, rejouée aux vraies clôtures depuis l'entrée. Une
   dispersion part presque neutre, puis son delta dérive : la couverture d'entrée, seule, est
   dérisoire. L'ancienne estimation reliait l'entrée à aujourd'hui par une droite et ignorait donc le
   chemin suivi. Reste une ESTIMATION : elle dépend de l'IV (interpolée entre l'entrée et
   aujourd'hui) et de vos exécutions. null si les clôtures manquent. */
function replayHedge(legs, mode, { start, today, expiry, total, expired }) {
  const day = (d) => Date.parse(d) / 86400000, elapsed = Math.max(1, day(expired ? expiry : today) - day(start));
  const exposure = (l, S, d) => {             // delta de la jambe, en $ de sous-jacent
    if (d != null && l.delisted && d >= l.delisted) return 0;   // options déjà réglées
    const T = d == null ? total : day(expiry) - day(d), f = d == null ? 0 : Math.min(1, (day(d) - day(start)) / elapsed);
    const g = straddleAt(S, l.K, l.ivE + ((l.iv > 0 ? l.iv : l.ivE) - l.ivE) * f, T);
    return g ? l.m * g.delta * S : 0;
  };
  if (!start) return null;
  let pnl = 0;
  for (const [h, covers] of mode === 'legs' ? legs.map(l => [l, [l]]) : [[legs[0], legs]]) {
    if (!h.series.length || !(h.S > 0)) return null;
    const dates = h.series.map(p => p.d).filter(d => d >= start && d <= (expired ? expiry : today));
    let S = h.K, H = -covers.reduce((a, l) => a + exposure(l, l.K, null), 0) / S;
    for (const d of dates) {
      const next = h.priceOn(d);
      pnl += H * (next - S);
      S = next; H = -covers.reduce((a, l) => a + exposure(l, l.priceOn(d), d), 0) / S;
    }
    pnl += H * (h.S - S);
  }
  return pnl;
}

/* market : { quote(symbole, jours) → { spot, iv } | null, closes(symbole, nb) → [{ d, c }] | null }
   (injecté pour les tests ; `liveMarket` en production). */
export async function repriceStrategy(strategy, market, now = Date.now()) {
  const s = strategy || {}, port = s.portfolio || {}, mode = s.deltaHedge || 'none', idxSym = s.index || 'SPX';
  const cal = clockOf(s, now), { expiry, left, expired } = cal;
  cal.days = expired ? 0 : Math.max(left, LAST_SESSION);
  const etf = s.indexEtf || proxyEtf(idxSym);   // même base de prix qu'à l'entrée
  const defs = [
    { symbol: idxSym, source: etf, role: 'index', side: 'short', dir: -1, qty: s.nIndex || 1, K: s.indexPrice || 0, iv: port.idxIV || s.indexIV, prem: port.idxPrem,
      hedgeShares: mode === 'none' ? 0 : (s.hedgeUnits || 0) * CONTRACT },   // couverture de l'indice : dans les DEUX modes
    ...(s.components || []).map(c => ({ symbol: c.ticker, source: String(c.ticker).toUpperCase(), role: 'component', side: 'long', dir: 1, qty: c.nContracts || 1, K: c.price || 0, iv: c.iv, prem: c.premium,
      hedgeShares: mode === 'legs' ? c.hedgeShares || 0 : 0, fx: c.priceLocal > 0 ? c.price / c.priceLocal : null })),
  ];
  const bars = Math.max(260, Math.ceil(cal.age * 0.72) + 15);
  const legs = await mapLimit(defs, 5, async (d) => {
    const [quote, series] = await Promise.all([expired ? null : market.quote(d.source, Math.max(1, left)), market.closes(d.source, bars)]);
    return priceLeg(d, quote && quote.spot > 0 && quote.iv > 0 ? quote : null, series || [], cal);
  });

  const add = (key, S, g) => legs.reduce((a, l) => { const x = l[g] ? dollarGreeks(l.m, l[S], l[g]) : null; return a + (x ? x[key] : 0); }, 0);
  const entry = (k) => add(k, 'K', 'gE'), current = (k) => add(k, 'S', 'gN');
  const priced = legs.filter(l => l.covered).length, complete = legs.every(l => l.pnl != null);
  const known = complete || !expired;   // un règlement partiel n'est pas un résultat
  const straddle_pnl = known ? legs.reduce((a, l) => a + (l.pnl || 0), 0) : null;
  const hedge_pnl = known ? legs.reduce((a, l) => a + (l.hedgeShares && l.S > 0 ? l.hedgeShares * (l.S - l.K) : 0), 0) : null;
  const hedge_pnl_dyn = mode === 'none' ? hedge_pnl : known ? replayHedge(legs, mode, cal) : null;
  const hedgeDelta = (S) => legs.reduce((a, l) => a + l.hedgeShares * (l[S] || 0) * 0.01, 0);
  const deltaNow = current('delta') + hedgeDelta('S');

  // Ordres pour redevenir neutre en delta-dollars : actions = −Δ$ / (1 % du cours), couverture d'entrée incluse.
  let rebalance = null;
  if (!expired) {
    const own = (l) => ({ symbol: l.role === 'index' ? etf : l.symbol, side: l.role, shares: whole(-(l.m * l.gN.delta + l.hedgeShares)) });
    rebalance = mode === 'legs'
      ? { mode, net_delta: whole(deltaNow), legs: legs.filter(l => l.covered).map(own) }
      : { mode: 'index', net_delta: whole(deltaNow), symbol: etf, spot: round2(legs[0].S), shares: legs[0].S > 0 ? whole(-deltaNow / (0.01 * legs[0].S)) : null };
  }

  return {
    asof: new Date(expired ? closeTime(expiry) : now).toISOString(),
    expiry, dte: left, expired,
    // Définitif le lendemain de l'échéance : le soir même, la clôture officielle peut encore bouger.
    final: expired && complete && now - closeTime(expiry) > 12 * 3600000,
    straddle_pnl: round2(straddle_pnl), hedge_pnl: round2(hedge_pnl), total_pnl: known ? round2(straddle_pnl + hedge_pnl) : null,
    hedge_pnl_dyn: round2(hedge_pnl_dyn), total_pnl_dyn: hedge_pnl_dyn == null ? null : round2(straddle_pnl + hedge_pnl_dyn),   // couverture remise à neutre chaque soir (estimée)
    net_vega: whole(current('vega')), net_theta: whole(current('theta')),
    greeks: {
      entry: { vega: whole(entry('vega')), theta: whole(entry('theta')), gamma: whole(entry('gamma')) },
      current: { vega: whole(current('vega')), theta: whole(current('theta')), gamma: whole(current('gamma')) },
    },
    // Delta $ net (par +1 %), couverture d'entrée incluse → dérive avec le marché.
    delta_dollar: { entry: whole(entry('delta') + hedgeDelta('K')), current: expired ? 0 : whole(deltaNow), hedged: mode !== 'none' },
    rebalance,
    coverage: { priced, total: legs.length },
    legs: legs.map(l => ({
      symbol: l.symbol, role: l.role, side: l.side, qty: l.qty, covered: l.covered, rescaled: l.rescaled, delisted: l.delisted,
      entry_prem: round2(l.prem), current_prem: round2(l.cur), pnl: round2(l.pnl),
      entry_iv: round1(l.ivE), current_iv: l.covered && !expired ? round1(l.iv) : null,
      spot_entry: l.K, spot_now: round2(l.S), spot_change_pct: l.S > 0 && l.K > 0 ? round1((l.S / l.K - 1) * 100) : null,
    })),
  };
}

// Marché réel : cours et IV des options (cache partagé 15 min) et clôtures datées. Une donnée resservie
// pendant une panne (`stale`) est refusée : un P&L « au marché » ne repose pas sur le cours d'hier.
export const liveMarket = {
  async quote(symbol, dte) {
    const b = await ivBundle(symbol, dte).catch(() => null);
    return b && !b.stale ? { spot: b.spot, iv: b.iv } : null;
  },
  closes: (symbol, bars) => fetchSeriesSmart(symbol, bars).catch(() => null),
};

function round1(x) { return x == null || !isFinite(x) ? null : Math.round(x * 10) / 10; }
function round2(x) { return x == null || !isFinite(x) ? null : Math.round(x * 100) / 100 + 0; }   // « + 0 » : jamais de −0
function whole(x) { return x == null || !isFinite(x) ? null : Math.round(x) || 0; }
