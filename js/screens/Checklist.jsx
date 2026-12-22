/* ─── Trade Checklist: validate before committing a position ──── */
// Revue d'une stratégie : modèle de risque du jour + contrôles calculés. Partagée avec la Synthèse du
// Builder → les deux écrans ne peuvent pas se contredire. Mêmes cours et scénarios que le Risk Lab.
async function tradeReview(listId, strategy, indexSym) {
  const tickers = (strategy?.components || []).map(c => c.ticker);
  const cal = strategy ? window.DXExpiry.clockOf(strategy) : null, dte = cal ? cal.left : null, expired = !!cal && cal.expired;
  const [risk, earnings] = !tickers.length || expired ? [] : await Promise.all([
    window.DXRisk.loadModel({ listId, strategy, indexSym: strategy.index || indexSym || 'SPX' }).catch(() => ({})),
    DXApi.earningsCalendar(tickers, Math.max(7, dte || 45)).then(e => (e && !e.unavailable ? e : null)).catch(() => null),
  ]);
  const model = risk?.model || null;
  return { model, checks: window.DXTradeChecklist.buildChecklist({ strategy, model, earnings, dte, expired,
    engine: window.DXRiskEngine, spreads: window.DXCostComp, money: window.DXRisk.fmtMoney }) };
}

function Checklist({ listId, onNav, addToast, mode, pro }) {
  const { BeginnerExplanationBox } = window.DispersionXDesignSystem_cb86be;
  const [data, setData] = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  const [listName, setListName] = React.useState('');
  const [commitName, setCommitName] = React.useState('');
  const [checked, setChecked] = React.useState({});
  const [committing, setCommitting] = React.useState(false);

  React.useEffect(() => {
    let dead = false;
    setLoading(true); setData(null);
    (async () => {
      const list = await DXApi.getList(listId).catch(() => null);
      let strategy = null;
      try { strategy = JSON.parse(localStorage.getItem('dx-strategy-' + listId) || 'null'); } catch {}
      const review = await tradeReview(listId, strategy, list?.index_symbol);
      if (dead) return;
      setListName(list?.name || strategy?.listName || `Liste ${listId}`);
      setData(review.checks);
      setLoading(false);
    })();
    return () => { dead = true; };
  }, [listId]);

  function toggleCheck(key) {
    setChecked(c => ({ ...c, [key]: !c[key] }));
  }

  async function handleCommit() {
    // Le suivi de position est un module Pro : sans accès, on redirige vers
    // l'onglet « Suivi » qui propose de passer Pro (pas de position créée).
    if (!pro) { onNav('positions'); return; }
    setCommitting(true);
    try {
      const nm = (commitName || '').trim();
      await DXApi.commitPosition(listId, nm || null);
      // Interconnexion des noms : le nom saisi ici est celui de CETTE stratégie,
      // pas celui du panier. On le pose donc sur la STRATÉGIE — il se propage au
      // Strategy Monitor et au Suivi (résolution unique DXApi.strategyName), sans
      // renommer la liste source.
      // Avant, on renommait la liste : nommer une position rebaptisait le panier
      // de l'utilisateur — et avec lui TOUTES les autres vues qui en héritent.
      if (nm && DXApi.renameStrategy) {
        try { DXApi.renameStrategy(listId, nm); }
        catch { /* stratégie absente → la position garde son nom, seule */ }
      }
      addToast && addToast('Position créée et suivie.', 'ok');
      onNav('positions');
    } catch (err) {
      addToast && addToast(`Erreur : ${err.message}`, 'error');
    } finally {
      setCommitting(false);
    }
  }

  if (loading) return (
    window.DXLoader ? (
      <window.DXLoader title="Évaluation de la checklist" steps={[
        'Contrôle des données de marché…',
        'Liquidité et calendrier des résultats…',
        'Analyse du risque de la construction…',
      ]} />
    ) : (
      <div style={{ padding: 80, textAlign: 'center', color: 'var(--text-muted)', font: 'var(--type-body)' }}>Évaluation de la checklist…</div>
    )
  );

  const sections = [
    { title: 'Données', checks: data.data },
    { title: 'Construction', checks: data.construction },
    { title: 'Risque', checks: data.risk },
  ].filter(s => s.checks.length);

  const soon = data.earningsBefore, stress = data.selloff;
  const validations = [
    { key: 'understand_risk', label: "J'ai compris les risques identifiés dans le Risk Lab." },
    { key: 'checked_data', label: "J'ai vérifié chez mon courtier les prix des options que je vais traiter." },
    { key: 'no_earnings', label: soon.length ? `J'accepte les résultats publiés avant l'échéance (${soon.slice(0, 4).join(', ')}${soon.length > 4 ? '…' : ''}).` : "J'ai vérifié les événements prévus d'ici l'échéance." },
    { key: 'risk_ok', label: stress ? `Une perte de cet ordre en krach corrélé (${window.DXRisk.fmtMoney(stress.pnl)}) est acceptable pour mon portefeuille.` : 'La perte maximale en scénario de stress est acceptable pour mon portefeuille.' },
  ];

  const sm = data.summary;
  const allValidated = validations.every(v => checked[v.key]);
  const hasBlockers = sm.n_fail > 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 16 }}>
        <div>
          <h1 style={{ font: 'var(--type-h1)', letterSpacing: 'var(--track-snug)', color: 'var(--text)', margin: '0 0 6px' }}>
            Trade Checklist — {listName}
          </h1>
          <p style={{ font: 'var(--type-body)', color: 'var(--text-muted)', margin: 0 }}>
            {sm.n_ok} OK · {sm.n_warn} avertissement(s) · {sm.n_fail} bloquant(s) · {sm.n_manual} à vérifier vous-même. Calculé sur votre stratégie et le marché du jour.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button onClick={() => onNav('risk', { listId })}
            style={{ font: '600 12px/1 var(--font-sans)', padding: '8px 14px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>
            ← Risk Lab
          </button>
          <button onClick={() => onNav('positions')}
            style={{ font: '600 12px/1 var(--font-sans)', padding: '8px 14px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>
            Positions suivies →
          </button>
        </div>
      </div>

      {/* Sections */}
      {sections.map(sec => (
        <CheckSection key={sec.title} title={sec.title} checks={sec.checks} />
      ))}

      {/* Validation box */}
      <div style={{ background: 'var(--bg-card)', border: '1px solid var(--accent-border)', borderRadius: 'var(--radius-lg)', padding: '20px 24px' }}>
        <div style={{ font: 'var(--type-title)', color: 'var(--text)', marginBottom: 4 }}>Confirmation — cochez pour valider</div>
        <div style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', marginBottom: 16 }}>
          Toutes les cases doivent être cochées pour committer la position au suivi.
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 20 }}>
          {validations.map(v => (
            <label key={v.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 12, cursor: 'pointer' }}>
              <div onClick={() => toggleCheck(v.key)} style={{
                width: 18, height: 18, borderRadius: 4, flexShrink: 0, marginTop: 1,
                background: checked[v.key] ? 'var(--accent)' : 'var(--bg-elevated)',
                border: `2px solid ${checked[v.key] ? 'var(--accent)' : 'var(--border-strong)'}`,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                transition: 'all var(--dur-fast) var(--ease)', cursor: 'pointer',
              }}>
                {checked[v.key] && (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                    <path d="M1.5 5l2.5 2.5 4.5-5" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </div>
              <span style={{ font: 'var(--type-body-sm)', color: 'var(--text-soft)', lineHeight: 1.5 }}>{v.label}</span>
            </label>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            type="text"
            value={commitName}
            onChange={e => setCommitName(e.target.value)}
            placeholder="Nom de la position (optionnel)"
            style={{
              flex: 1, minWidth: 200, background: 'var(--bg-base)', border: '1px solid var(--border)',
              borderRadius: 'var(--radius)', padding: '9px 14px', color: 'var(--text)',
              font: 'var(--type-body-sm)',
            }}
          />
          {(() => {
            // Non-Pro : bouton toujours cliquable → onglet « Suivi » (upsell).
            // Pro : commit classique, requiert toutes les cases cochées.
            const enabled = !pro ? !committing : (allValidated && !hasBlockers && !committing);
            return (
              <button
                onClick={handleCommit}
                disabled={!enabled}
                style={{
                  font: '600 13px/1 var(--font-sans)', padding: '9px 20px', borderRadius: 'var(--radius)',
                  border: 'none', cursor: enabled ? 'pointer' : 'not-allowed',
                  background: enabled ? 'var(--accent)' : 'var(--bg-elevated)',
                  color: enabled ? '#fff' : 'var(--text-dim)',
                  transition: 'all var(--dur-fast) var(--ease)',
                  opacity: committing ? 0.6 : 1,
                }}>
                {committing ? 'Committing…' : (!pro ? 'Suivre cette stratégie (Pro) →' : 'Suivre cette stratégie')}
              </button>
            );
          })()}
        </div>

        {hasBlockers && (
          <div style={{ marginTop: 12, font: 'var(--type-body-sm)', color: 'var(--neg-bright)' }}>
            ✗ {sm.n_fail} point(s) bloquant(s) : la mise en suivi reste impossible tant qu'ils ne sont pas réglés.
          </div>
        )}
      </div>

      {mode === 'Débutant' && (
        <BeginnerExplanationBox>
          La checklist recalcule chaque point sur votre stratégie et le marché du jour : ✓ mesuré et bon, ⚠ mesuré et à surveiller, ○ donnée absente, à vérifier vous-même. Toutes les cases manuelles doivent être cochées pour confirmer que vous avez pris connaissance des risques.
        </BeginnerExplanationBox>
      )}
    </div>
  );
}

const CHECK_ICONS = {
  ok: { icon: '✓', color: 'var(--pos-bright)' },
  warn: { icon: '⚠', color: 'var(--warn)' },
  fail: { icon: '✗', color: 'var(--neg-bright)' },
  manual: { icon: '○', color: 'var(--text-muted)' },
};
function CheckSection({ title, checks }) {

  return (
    <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', overflow: 'hidden' }}>
      <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--border)', background: 'var(--bg-elevated)', font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>
        {title}
      </div>
      <div style={{ padding: '8px 0' }}>
        {checks.map((c, i) => {
          const { status, label, detail } = c;
          const { icon, color } = CHECK_ICONS[status];
          return (
            <div key={i} style={{ display: 'flex', gap: 14, padding: '10px 20px', borderBottom: i < checks.length - 1 ? '1px solid var(--border-subtle)' : 'none' }}>
              <span style={{ color, fontWeight: 700, flexShrink: 0, width: 16, textAlign: 'center', marginTop: 1 }}>{icon}</span>
              <div>
                <div style={{ font: 'var(--type-body-sm)', color: 'var(--text)', fontWeight: 500 }}>{label}</div>
                {detail && <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', marginTop: 2 }}>{detail}</div>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

Object.assign(window, { Checklist, CheckSection, DXTradeReview: tradeReview });
