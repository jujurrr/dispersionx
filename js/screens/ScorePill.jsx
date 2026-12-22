/* ─── Pastille de score, partagée par tous les tableaux ───────────────────────
   Valeur, badge et couleur viennent du modèle AFFICHÉ (js/lib/score-model.js). Chaque écran avait
   ses propres seuils (75/55, 70/50, 60…) : le même titre était « modéré » ici et « faible » là. */
function ScorePill({ score, model, label = false, title }) {
  const SM = window.DXScoreModel;
  if (score == null) return <span title={title} style={{ font: '700 11px/1 var(--font-mono)', color: 'var(--text-dim)', letterSpacing: 3 }}>···</span>;
  const m = model || window.DXStore.getViewModel(), t = SM.toneOf(score, m);
  return (
    <span title={title} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, font: '700 12px/1 var(--font-mono)', padding: '4px 8px', borderRadius: 'var(--radius)', background: t.bg, color: t.fg, border: `1px solid ${t.bd}` }}>
      {Math.round(score)}
      {label && <span style={{ font: '700 9px/1 var(--font-sans)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{SM.signalOf(score, m)}</span>}
    </span>
  );
}
// Couleur de texte d'un score moyen (liste, panier) dans le modèle affiché.
const scoreInk = (score) => (score == null ? 'var(--text-dim)' : window.DXScoreModel.toneOf(score, window.DXStore.getViewModel()).fg);

Object.assign(window, { ScorePill, scoreInk });
