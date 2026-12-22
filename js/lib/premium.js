/* ── Verdict sur la prime de corrélation (ρ implicite − ρ réalisée, en points) ──
   Source UNIQUE de tous les écrans, du baromètre et des alertes, chargée par le navigateur et par le
   serveur (globalThis). « Favorable » commençait à 2, 3, 5 ou 6 points selon l'écran : la même prime
   recevait deux verdicts.

   3 points : le seuil des desks (« l'edge doit dépasser 3-4 pts pour être viable net »). Une prime positive
   mais plus mince ne paie pas les frais d'exécution : elle est neutre, pas favorable. De 2022 à 2026, ce
   seuil est franchi une semaine sur cinq sur le S&P, une sur deux sur le Nasdaq (corr-baseline-data.js). */
(function (g) {
  'use strict';
  const COST_PTS = 3;
  const V = {
    favorable:   { key: 'favorable',   label: 'Favorable',   tone: 'pos',  color: 'var(--pos)' },
    neutre:      { key: 'neutre',      label: 'Neutre',      tone: 'warn', color: 'var(--warn)' },
    defavorable: { key: 'defavorable', label: 'Défavorable', tone: 'neg',  color: 'var(--neg)' },
  };
  // null si la prime n'est pas mesurable. Jugée telle qu'elle s'affiche, au dixième de point.
  function verdict(prime) {
    if (prime == null || !isFinite(prime)) return null;
    const p = Math.round(prime * 10) / 10;
    return p >= COST_PTS ? V.favorable : p > 0 ? V.neutre : V.defavorable;
  }
  g.DXPremium = { COST_PTS, verdict };
})(typeof globalThis !== 'undefined' ? globalThis : this);
