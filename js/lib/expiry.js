/* ── Échéances d'options : une seule façon de compter les jours ──
   Chargé par le navigateur (window.DXExpiry) ET par le serveur (globalThis), après market-hours.js
   dont il lit l'horloge de New York : c'est là que ces options cotent et expirent.

   Jours restants = jours CALENDAIRES entre la date du jour à New York et l'échéance. L'ancien calcul
   du navigateur comparait l'échéance à midi et aujourd'hui à minuit : 29,5 arrondi à 30, un jour de
   trop. Le serveur comptait juste, donc une position neuve affichait déjà une perte. */
(function (g) {
  'use strict';
  const DAY = 86400000;
  const { EXCHANGES, exchangeLocal } = g.DXMarket;
  const NYSE = EXCHANGES.find(e => e.key === 'nyse');
  const clock = (now) => exchangeLocal(NYSE.tz, new Date(now == null ? Date.now() : now));   // { date, mins }
  const dayOf = (v) => Date.parse(String(v || '').slice(0, 10));   // minuit UTC (tolère un ISO datetime) ; NaN si invalide
  const iso = (t) => new Date(t).toISOString().slice(0, 10);

  function dteTo(date, now) {
    const t = dayOf(date);
    return isNaN(t) ? null : Math.max(0, Math.round((t - dayOf(clock(now).date)) / DAY));
  }

  // Instant (ms UTC) de la clôture de New York ce jour-là : 16 h, ou 13 h certaines veilles de fête.
  function closeTime(date) {
    const t = dayOf(date), mins = NYSE.earlyCloses[date] || NYSE.sessions[0][1];
    return [4, 5].map(h => t + (mins + h * 60) * 60000).find(x => clock(x).mins === mins);   // heure d'été ou d'hiver
  }
  // Échue dès cette clôture.
  function isExpired(date, now) {
    const t = dayOf(date);
    return !isNaN(t) && (now == null ? Date.now() : now) >= closeTime(iso(t));
  }

  /* Calendrier d'une stratégie enregistrée :
       expiry  date d'échéance, reconstruite (construction + durée) si elle n'est pas stockée ;
       start   date de construction, ou null ;  total  jours de start à expiry ;
       left    jours restants ;  age  jours depuis la construction ;  today ;  expired.
     Toutes les dates sont celles de New York.
     `total` se compte sur les dates, pas sur `duration` : celle des stratégies enregistrées avant
     la correction a un jour de trop. */
  function clockOf(strategy, now) {
    const s = strategy || {}, dur = Math.max(1, s.duration || 30), built = Date.parse(s.builtAt || '');
    const start = isNaN(built) ? null : clock(built).date, today = clock(now).date;
    const expiry = isNaN(dayOf(s.expiry)) ? iso(dayOf(start || today) + dur * DAY) : iso(dayOf(s.expiry));
    return {
      expiry, start, today, total: start ? Math.max(1, dteTo(expiry, built)) : dur, left: dteTo(expiry, now),
      age: start ? Math.max(0, Math.round((dayOf(today) - dayOf(start)) / DAY)) : 0,
      expired: isExpired(expiry, now),
    };
  }

  function fmtExpiry(date) {
    const t = dayOf(date);
    return isNaN(t) ? String(date || '') : new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }

  // ── Échéances proposées ──
  // Un vendredi férié n'a pas d'échéance : elle est avancée au jour de bourse précédent.
  const sessionBefore = (t) => { while (NYSE.holidays.includes(iso(t))) t -= DAY; return t; };
  // Échéance MENSUELLE standard (3e vendredi) : cotée pour toutes les actions, contrairement aux hebdomadaires.
  function isThirdFriday(date) {
    const t = dayOf(date);
    if (isNaN(t)) return false;
    const first = Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth(), 1);
    return t === sessionBefore(first + ((5 - new Date(first).getUTCDay() + 7) % 7 + 14) * DAY);
  }
  function fridayNear(days, now) {
    const today = dayOf(clock(now).date);
    let t = today + days * DAY, delta = 5 - new Date(t).getUTCDay();   // 5 = vendredi
    if (delta > 3) delta -= 7;
    for (t += delta * DAY; t <= today; t += 7 * DAY);   // jamais dans le passé
    return iso(sessionBefore(t));
  }
  const option = (date, target, now) => ({ date, dte: dteTo(date, now), target, monthly: isThirdFriday(date) });
  const distinct = (opts) => opts.filter((o, i) => opts.findIndex(x => x.date === o.date) === i);

  // Vendredi le plus proche de chaque durée visée. L'échéance retenue est stockée dans la stratégie et sert
  // de seule référence à la construction, au suivi et à l'export IBKR.
  function expiriesFor(targets, now) {
    return distinct((targets || [14, 30, 45, 60]).map(t => option(fridayNear(t, now), t, now)));
  }
  // Même choix parmi une LISTE de dates réelles (cotées par tous les sous-jacents). Vide si aucune à venir.
  function optionsFromDates(dates, targets, now) {
    const list = (dates || []).map(d => String(d).slice(0, 10)).filter(d => dteTo(d, now) >= 1);
    if (!list.length) return [];
    const near = (t) => list.reduce((b, d) => (Math.abs(dteTo(d, now) - t) < Math.abs(dteTo(b, now) - t) ? d : b));
    return distinct((targets || [15, 30, 45, 60]).map(t => option(near(t), t, now))).sort((a, b) => a.dte - b.dte);
  }

  g.DXExpiry = { dteTo, closeTime, isExpired, clockOf, fmtExpiry, isThirdFriday, expiriesFor, optionsFromDates };
})(typeof globalThis !== 'undefined' ? globalThis : this);
