/* ─── Index Detail: Components table with search, sort, quotes ──
   Toutes les données (composants, cours, scores) proviennent du store
   global (DXStore), préchargé au démarrage du site. Revenir sur un
   indice après un changement d'onglet est donc instantané, et les
   scores affichés ici sont EXACTEMENT ceux du ScoreModal (même cache
   mémoïsé DXApi.autoScore). */
function IndexDetail({ symbol, onNav, onScore, duration, onDuration, mode }) {
  const _fx = window.useCurrency ? window.useCurrency() : null;   // re-render au changement de devise
  const dxSym = () => window.DXMoney ? window.DXMoney.symbol() : '$';
  const [search, setSearch] = React.useState('');
  const [sort, setSort] = React.useState({ key: null, dir: 0 }); // dir: 0=none, 1=asc, -1=desc
  const [, setTick] = React.useState(0); // re-render quand le store met l'indice à jour
  const [failed, setFailed] = React.useState(false);   // composition introuvable (service injoignable)

  // ── Données dérivées du store global ──
  const data = (window.DXStore && window.DXStore.getIndexData(symbol)) || null;
  const index = data?.index || null;
  const snap = data?.snap || null;
  const components = data?.components || [];
  const quotes = data?.quotes || {};
  const scoringRunning = !!(window.DXStore && window.DXStore.isScoring(symbol, duration));
  const loading = !data || !data.loaded;

  // S'abonner aux mises à jour du store pour cet indice (cours, scores)
  React.useEffect(() => {
    const onUpd = (e) => { if (!e.detail || !e.detail.symbol || e.detail.symbol === symbol) setTick(t => t + 1); };
    window.addEventListener('dx-index-update', onUpd);
    // Rafraîchissement des prix (tick global) : re-récupère snapshot + cours.
    const onTick = () => { if (window.DXStore && window.DXStore.refreshQuotes) window.DXStore.refreshQuotes(symbol); };
    window.addEventListener('dx-price-tick', onTick);
    window.addEventListener('dx-score-view-changed', onUpd);
    return () => { window.removeEventListener('dx-index-update', onUpd); window.removeEventListener('dx-price-tick', onTick); window.removeEventListener('dx-score-view-changed', onUpd); };
  }, [symbol]);

  // Garantir le chargement de l'indice + son scoring pour la durée courante.
  // (Déjà préchargé en général → résolution immédiate, sans recalcul.)
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    if (!window.DXStore) return;
    let cancelled = false;
    setFailed(false);
    window.DXStore.loadIndex(symbol).then(d => {
      if (cancelled) return;
      if (d && d.loaded) window.DXStore.scoreIndex(symbol, duration);
      else setFailed(true);
    });
    return () => { cancelled = true; };
  }, [symbol, duration, attempt]);

  // Filter
  const q = search.toLowerCase().trim();
  const filtered = components.filter(c =>
    !q || c.ticker.toLowerCase().includes(q) || c.name.toLowerCase().includes(q)
  );

  // Score affiché : exactement celui de la fiche (DXStore.scoreOf) — même modèle, même ancre.
  const shownOf = (c) => (window.DXStore ? window.DXStore.scoreOf(symbol, c.ticker, duration) : null);
  const effScore = (c) => shownOf(c)?.score ?? null;

  // Progression du scoring de CET indice (barre in-page, distincte de la
  // barre globale du haut qui couvre tout le site).
  const scoredCount = components.filter(c => effScore(c) != null).length;
  const scoreProgress = { done: scoredCount, total: components.length, running: scoringRunning };

  // Sort
  const getSortVal = (c) => {
    if (sort.key === 'score') return effScore(c);
    if (sort.key === 'price' || sort.key === 'day' || sort.key === 'week') {
      const q = quotes[c.ticker];
      return q ? parseFloat(q[sort.key]) : null;
    }
    return c[sort.key];
  };
  const sorted = sort.dir === 0 ? filtered : [...filtered].sort((a, b) => {
    const av = getSortVal(a) ?? (sort.dir > 0 ? Infinity : -Infinity);
    const bv = getSortVal(b) ?? (sort.dir > 0 ? Infinity : -Infinity);
    return typeof av === 'string' ? av.localeCompare(bv) * sort.dir : (av - bv) * sort.dir;
  });

  function cycleSort(key) {
    setSort(s => {
      if (s.key !== key) return { key, dir: 1 };
      if (s.dir === 1) return { key, dir: -1 };
      return { key: null, dir: 0 };
    });
  }
  function sortArrow(key) {
    if (sort.key !== key || sort.dir === 0) return <span style={{ color: 'var(--text-dim)', marginLeft: 4 }}>⇅</span>;
    return <span style={{ color: 'var(--accent-hover)', marginLeft: 4 }}>{sort.dir === 1 ? '↑' : '↓'}</span>;
  }

  const pctColor = (v) => v >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)';
  const pctOf = (v, sign) => (v == null ? '—' : (sign && v >= 0 ? '+' : '') + v.toFixed(1) + '%');

  if (failed) return (
    <div style={{ padding: 60, textAlign: 'center', color: 'var(--text-muted)', font: 'var(--type-body)' }}>
      Composition de {symbol} indisponible : le service ne répond pas.
      <div style={{ marginTop: 14 }}><button onClick={() => setAttempt(a => a + 1)} style={{ font: '600 12px/1 var(--font-sans)', padding: '9px 18px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>Réessayer</button></div>
    </div>
  );
  if (loading) return (
    window.DXLoader ? (
      <window.DXLoader title={'Chargement de ' + symbol} steps={[
        'Récupération des composants de l’indice…',
        'Cours et variations des sous-jacents…',
        'Scoring de dispersion action par action…',
      ]} />
    ) : (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 80, color: 'var(--text-muted)', font: 'var(--type-body)' }}>
        Chargement de {symbol}…
      </div>
    )
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Index header */}
      {index && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <span style={{ fontSize: 36 }}>{index.country_flag}</span>
            <div>
              <h1 style={{ font: 'var(--type-h1)', margin: 0, color: 'var(--text)' }}>{index.name}</h1>
              <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                {[index.symbol, index.currency, `${index.n_components} composants`, index.etf_proxy && `ETF ${index.etf_proxy}`, index.options_liquid && 'Options liquides'].filter(Boolean).map((tag, i) => (
                  <span key={i} style={{ font: '600 10px/1 var(--font-sans)', textTransform: 'uppercase', letterSpacing: '0.05em', padding: '4px 8px', borderRadius: 'var(--radius-pill)', background: i === 4 ? 'var(--pos-soft)' : 'var(--bg-elevated)', border: `1px solid ${i === 4 ? 'var(--pos)' : 'var(--border)'}`, color: i === 4 ? 'var(--pos-bright)' : 'var(--text-muted)' }}>{tag}</span>
                ))}
              </div>
              {index.asof && <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 6 }}>Composition et poids au {window.DXExpiry.fmtExpiry(index.asof)}</div>}
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ font: '800 26px/1 var(--font-mono)', color: 'var(--text)' }}>
              {snap ? (index.currency === 'EUR' ? '€' : '$') + Number(snap.price).toLocaleString('fr-FR', { minimumFractionDigits: 2 }) : '—'}
            </div>
            {snap ? (
              <div style={{ font: '600 13px/1 var(--font-mono)', color: pctColor(snap.change), marginTop: 6 }}>
                {snap.change >= 0 ? '▲' : '▼'} {Math.abs(snap.change).toFixed(2)}%
              </div>
            ) : <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 6 }}>cours indisponible</div>}
          </div>
        </div>
      )}

      {/* Snapshot strip */}
      {snap && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: 10 }}>
          {[
            { l: 'HV 30j', v: pctOf(snap.hv30) },
            { l: 'HV 1 an', v: pctOf(snap.hv1y) },
            { l: snap.iv_source === 'estimated' ? 'IV estimée' : 'IV 30j', v: pctOf(snap.iv_est) },
            { l: '5 jours', v: pctOf(snap.perf5d, true), up: snap.perf5d },
            { l: '30 jours', v: pctOf(snap.perf30d, true), up: snap.perf30d },
            { l: 'YTD', v: pctOf(snap.ytd, true), up: snap.ytd },
          ].map(m => (
            <div key={m.l} style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: '12px 14px' }}>
              <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 7 }}>{m.l}</div>
              <div style={{ font: '700 18px/1 var(--font-mono)', color: m.up != null ? pctColor(m.up) : 'var(--text)' }}>{m.v}</div>
            </div>
          ))}
        </div>
      )}

      {/* Duration pills */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
        <span style={{ font: '600 11px/1 var(--font-sans)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>Durée stratégie</span>
        <div style={{ display: 'flex', gap: 4, background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius-pill)', padding: 3 }}>
          {[14, 30, 45, 60, 90].map(d => (
            <button key={d} onClick={() => onDuration(d)} style={{
              font: '600 12px/1 var(--font-mono)', padding: '6px 13px', borderRadius: 'var(--radius-pill)', border: 'none',
              background: duration === d ? 'var(--accent)' : 'transparent',
              color: duration === d ? '#fff' : 'var(--text-muted)', cursor: 'pointer',
              transition: 'all var(--dur-fast) var(--ease)',
            }}>{d}j</button>
          ))}
        </div>
        <span style={{ marginLeft: 'auto', font: 'var(--type-caption)', color: 'var(--text-dim)' }}>
          {mode === 'Débutant' ? 'Recommandé : 30–45j pour apprendre' : 'Alimente le scoring des composants'}
        </span>
      </div>

      {/* Search */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--bg-input)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '0 14px' }}
        ref={el => el && el.addEventListener('focusin', () => el.style.borderColor = 'var(--accent)', true)}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" />
        </svg>
        <input value={search} onChange={e => setSearch(e.target.value)}
          placeholder="Rechercher une action par ticker ou nom…"
          style={{ flex: 1, background: 'none', border: 'none', outline: 'none', color: 'var(--text)', font: 'var(--type-body)', padding: '11px 0' }} />
        <span style={{ font: 'var(--type-data-sm)', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{filtered.length} / {components.length}</span>
      </div>

      {/* Score progress bar */}
      {scoreProgress.total > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 14px', background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', font: 'var(--type-body-sm)', color: 'var(--text-muted)' }}>
          {scoreProgress.running
            ? <span style={{ fontSize: 14, color: 'var(--accent-hover)', animation: 'pulse 1.2s infinite', lineHeight: 1 }}>⟳</span>
            : <span style={{ fontSize: 13, color: 'var(--pos)', lineHeight: 1 }}>✓</span>}
          <span style={{ whiteSpace: 'nowrap' }}>
            {scoreProgress.running ? 'Calcul des scores…' : 'Scores calculés'}
          </span>
          <span style={{ font: 'var(--type-data-sm)', color: 'var(--accent-hover)', fontWeight: 700, whiteSpace: 'nowrap' }}>
            {scoreProgress.done} / {scoreProgress.total}
          </span>
          <div style={{ flex: 1, height: 3, background: 'var(--bg-elevated)', borderRadius: 2, overflow: 'hidden' }}>
            <div style={{
              height: '100%',
              background: scoreProgress.running ? 'var(--accent)' : 'var(--pos)',
              borderRadius: 2,
              width: scoreProgress.total > 0 ? `${Math.round(scoreProgress.done / scoreProgress.total * 100)}%` : '0%',
              transition: 'width 0.2s ease',
            }} />
          </div>
        </div>
      )}

      {/* Table */}
      <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ background: 'var(--bg-elevated)' }}>
              {[
                { label: 'Action', key: 'ticker', align: 'left' },
                { label: 'Poids', key: 'weight', align: 'right' },
                { label: 'Prix', key: 'price', align: 'right' },
                { label: 'Jour', key: 'day', align: 'right' },
                { label: 'Semaine', key: 'week', align: 'right' },
                { label: 'Secteur', key: 'sector', align: 'left' },
                { label: 'Score', key: 'score', align: 'right' },
                { label: '', key: null, align: 'right' },
              ].map(h => (
                <th key={h.label + (h.key || '')} onClick={h.key ? () => cycleSort(h.key) : undefined}
                  style={{ font: '600 10px/1 var(--font-sans)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', padding: '11px 14px', textAlign: h.align, borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap', cursor: h.key ? 'pointer' : 'default', userSelect: 'none' }}>
                  {h.label}{h.key && sortArrow(h.key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map(c => {
              const q = quotes[c.ticker];
              return (
                <tr key={c.ticker}
                  onClick={() => onScore(symbol, c.ticker, duration)}
                  style={{ borderBottom: '1px solid var(--border-subtle)', cursor: 'pointer', transition: 'background var(--dur-fast) var(--ease)' }}
                  onMouseEnter={e => { e.currentTarget.style.background = 'var(--bg-hover)'; }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
                >
                  {/* Stock cell */}
                  <td style={{ padding: '10px 14px' }}>
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                      <div style={{ width: 26, height: 26, borderRadius: 6, background: 'var(--bg-elevated)', border: '1px solid var(--border)', overflow: 'hidden', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        {c.logo
                          ? <img src={c.logo} alt="" style={{ width: 22, height: 22, objectFit: 'contain' }}
                              onError={e => { e.currentTarget.style.display = 'none'; e.currentTarget.insertAdjacentHTML('afterend', `<span style="font:700 8px/1 var(--font-mono);color:var(--text-soft)">${c.ticker.slice(0,3)}</span>`); }} />
                          : <span style={{ font: '700 8px/1 var(--font-mono)', color: 'var(--text-soft)' }}>{c.ticker.slice(0, 3)}</span>
                        }
                      </div>
                      <div>
                        <div style={{ font: 'var(--type-ticker)', color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 6 }}>
                          {c.ticker}
                          {shownOf(c)?.result?.stock?.earnings_in_strategy && <span title="Résultats publiés avant l'échéance" style={{ font: '600 9px/1 var(--font-sans)', padding: '2px 5px', borderRadius: 3, background: 'var(--warn-soft)', border: '1px solid var(--warn)', color: 'var(--warn)' }}>EARN</span>}
                        </div>
                        <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', marginTop: 1 }}>{c.name}</div>
                      </div>
                    </div>
                  </td>
                  {/* Weight */}
                  <td style={{ padding: '10px 14px', textAlign: 'right', font: 'var(--type-data-sm)', color: 'var(--text-soft)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 7 }}>
                      <div style={{ width: 54, height: 5, borderRadius: 3, background: 'var(--bg-elevated)', overflow: 'hidden' }}>
                        <div style={{ height: '100%', width: Math.min(100, c.weight * 5) + '%', background: 'var(--accent)' }} />
                      </div>
                      {c.weight?.toFixed(1)}%
                    </div>
                  </td>
                  {/* Price */}
                  <td style={{ padding: '10px 14px', textAlign: 'right', font: 'var(--type-data-sm)', color: q ? 'var(--text)' : 'var(--text-dim)' }}>
                    {q ? dxSym() + (window.DXMoney ? window.DXMoney.convert(Number(q.price)) : Number(q.price)).toLocaleString() : '···'}
                  </td>
                  {/* Day */}
                  <td style={{ padding: '10px 14px', textAlign: 'right', font: 'var(--type-data-sm)', color: q ? pctColor(parseFloat(q.day)) : 'var(--text-dim)' }}>
                    {q ? (parseFloat(q.day) >= 0 ? '▲' : '▼') + ' ' + Math.abs(parseFloat(q.day)).toFixed(2) + '%' : '···'}
                  </td>
                  {/* Week */}
                  <td style={{ padding: '10px 14px', textAlign: 'right', font: 'var(--type-data-sm)', color: q && q.week != null ? pctColor(parseFloat(q.week)) : 'var(--text-dim)' }}>
                    {q && q.week != null ? (parseFloat(q.week) >= 0 ? '▲' : '▼') + ' ' + Math.abs(parseFloat(q.week)).toFixed(2) + '%' : '···'}
                  </td>
                  {/* Sector */}
                  <td style={{ padding: '10px 14px', textAlign: 'left' }}>
                    <span style={{ font: '600 10px/1 var(--font-sans)', padding: '3px 7px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-elevated)', border: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                      {c.sector}
                    </span>
                  </td>
                  {/* Score */}
                  <td style={{ padding: '10px 14px', textAlign: 'right' }}>
                    {(() => {
                      const sc = effScore(c);
                      return sc != null || scoreProgress.running ? <window.ScorePill score={sc} /> : <span title="Score indisponible" style={{ color: 'var(--text-dim)' }}>—</span>;
                    })()}
                  </td>
                  {/* Action */}
                  <td style={{ padding: '10px 14px', textAlign: 'right' }}>
                    <button onClick={e => { e.stopPropagation(); onScore(symbol, c.ticker, duration); }}
                      style={{ font: '600 11px/1 var(--font-sans)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--accent)', background: 'var(--accent)', color: '#fff', cursor: 'pointer', transition: 'background var(--dur-fast) var(--ease)' }}
                      onMouseEnter={e => { e.currentTarget.style.background = 'var(--accent-hover)'; }}
                      onMouseLeave={e => { e.currentTarget.style.background = 'var(--accent)'; }}
                    >▶ Score</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {sorted.length === 0 && (
          <div style={{ padding: 32, textAlign: 'center', font: 'var(--type-body)', color: 'var(--text-muted)' }}>
            Aucun composant trouvé pour « {search} »
          </div>
        )}
      </div>

      {mode === 'Débutant' && (
        <div style={{ padding: '14px 16px', background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', font: 'var(--type-body-sm)', color: 'var(--text-soft)' }}>
          <strong style={{ color: 'var(--accent-hover)' }}>En clair :</strong> Cliquez sur « ▶ Score » pour voir le détail complet d'un composant : liquidité, ratio IV/HV, corrélation, coûts d'exécution et recommandation.
        </div>
      )}
    </div>
  );
}

window.IndexDetail = IndexDetail;
