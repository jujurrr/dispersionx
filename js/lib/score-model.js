/* ── Modèles de score : seuils, signal, couleur et texte — SOURCE UNIQUE ──
   Lu par le navigateur (window) ET par l'API (globalThis, api/stocks/auto-score.js).
   Le même nombre n'a pas le même sens d'un modèle à l'autre (72 est FORT en V2, MODÉRÉ en ALT) :
   aucun écran ne doit comparer un score à un seuil écrit en dur. Le texte de recommandation se
   calcule ici, à partir du score AFFICHÉ — sinon la fiche dit « Envisager un autre composant »
   sous un titre classé premier. */
(function (g) {
  'use strict';
  // V1 : somme pondérée. V2 : seuils calés pour reproduire les proportions de V1. ALT : percentile
  // dans l'indice → 10 % de FORT, 25 % de MODÉRÉ.
  const THRESHOLDS = { V1: { fort: 75, mod: 55 }, V2: { fort: 62, mod: 19 }, ALT: { fort: 90, mod: 65 } };
  const thresholds = (model) => THRESHOLDS[model] || THRESHOLDS.V1;

  function signalOf(score, model) {
    if (score == null || !isFinite(score)) return null;
    const t = thresholds(model);
    return score >= t.fort ? 'FORT' : score >= t.mod ? 'MODÉRÉ' : 'FAIBLE';
  }
  const COLORS = { FORT: 'green', 'MODÉRÉ': 'amber', FAIBLE: 'red' };
  const colorOf = (signal) => COLORS[signal] || 'muted';
  // Ton CSS du design system pour un score : { fg, bg, bd }.
  const TONES = { green: ['pos-bright', 'pos-soft', 'pos'], amber: ['warn', 'warn-soft', 'warn'], red: ['neg-bright', 'neg-soft', 'neg'], muted: ['text-dim', 'bg-elevated', 'border'] };
  function toneOf(score, model) {
    const [fg, bg, bd] = TONES[colorOf(signalOf(score, model))];
    return { fg: `var(--${fg})`, bg: `var(--${bg})`, bd: `var(--${bd})` };
  }

  const p0 = (x) => (x * 100).toFixed(0) + ' %';
  /* score : celui qui est AFFICHÉ. rho = corrélation réalisée titre-indice ; rhoImpl = ancre
     (rhoImplReal : tirée d'options, pas le repli) ; ivRank 0-100 ; idio et cost en % (ALT). */
  function recommendation({ model, score, rho, rhoImpl, rhoImplReal, ivRank, idio, cost }) {
    const s = signalOf(score, model);
    if (s == null) return null;
    if (model === 'ALT') {
      const facts = `vol propre ${idio != null ? idio.toFixed(0) + ' %' : 'n.d.'}, spread du straddle ${cost != null ? cost.toFixed(1) + ' %' : 'n.d.'}`;
      const corr = rho != null && rho >= 0.7 ? ` À savoir : sa corrélation avec l'indice est élevée (${p0(rho)}). ALT n'en tient pas compte.` : '';
      if (s === 'FORT') return `Rang ${score}/100 : parmi les meilleurs de l'indice pour bouger de son côté à un coût raisonnable (${facts}). Bon candidat pour la jambe longue, à couvrir en delta net sur l'indice.${corr}`;
      if (s === 'MODÉRÉ') return `Rang ${score}/100 : dans le tiers supérieur de l'indice (${facts}). Composant utilisable, derrière des titres mieux placés.${corr}`;
      return `Rang ${score}/100 : bouge trop peu de son côté pour ce que coûtent ses options (${facts}). D'autres titres de l'indice sont mieux placés.${corr}`;
    }
    const cheap = ivRank == null ? '' : ivRank <= 45 ? ` Volatilité bon marché à l'achat (IV rank ${ivRank} %).` : ivRank >= 65 ? ` IV chère à l'achat (IV rank ${ivRank} %).` : ` IV rank ${ivRank} %.`;
    const corr = rho == null || rhoImpl == null ? '' : `corrélation réalisée ${p0(rho)}, ${rho < rhoImpl ? 'sous' : 'au-dessus de'} l'implicite${rhoImplReal ? '' : ' par défaut'} (${p0(rhoImpl)})`;
    if (s === 'FORT') return `Score favorable (${score}/100) : ${corr}.${cheap} Bon candidat pour la jambe longue d'une dispersion.`;
    if (s === 'MODÉRÉ') return `Score modéré (${score}/100) : ${corr}.${cheap} Composant utilisable ; surveiller la liquidité et un éventuel résultat dans la fenêtre.`;
    return `Score faible (${score}/100) : ${rho >= 0.7 ? `corrélation élevée avec l'indice (${p0(rho)}), apport limité à une dispersion` : corr}.${cheap} Envisager un autre composant.`;
  }

  g.DXScoreModel = { thresholds, signalOf, colorOf, toneOf, recommendation };
})(typeof globalThis !== 'undefined' ? globalThis : this);
