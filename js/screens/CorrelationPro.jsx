/* ─── Baromètre de corrélation implicite (panneau intégré aux Opportunités) ───
   Répond à « la corrélation est-elle chère ? » pour l'indice courant : ρ implicite du jour (la même
   que le Dashboard et le score), son RANG dans son historique réel d'options, et la prime sur la
   corrélation réalisée. Les deux comptent : une corrélation chère qui se réalise encore plus haut ne
   laisse rien à encaisser. Exporté comme window.CorrelationBarometer. */

const _baroCache = {};   // index -> { at, data }

// Courbe historique ρ implicite (accent) vs réalisée (atténuée) — via le graphe
// interactif réutilisable (croix de visée, valeurs aux axes, zoom molette).
function BaroChart({ series }) {
  if (!series || series.length < 3 || !window.DXChart) return null;
  const xFmt = (t) => {
    const d = new Date(typeof t === 'number' && t < 1e12 ? t * 1000 : t);
    return isNaN(d) ? '' : d.toLocaleDateString('fr-FR', { month: 'short', year: '2-digit' });
  };
  return (
    <window.DXChart
      data={series} xKey="date"
      lines={[
        { key: 'impl', color: 'var(--accent-hover)', label: 'ρ implicite' },
        { key: 'real', color: 'var(--text-dim)', label: 'ρ̂ réalisée', dash: true },
      ]}
      height={132} padFrac={0.16} yAxisWidth={42} ticksY={3}
      yFmt={(v) => v.toFixed(2)} xFmt={xFmt} zoom
    />
  );
}

// Barre de percentile. Dégradé neutre : une corrélation élevée n'est favorable qu'avec une prime positive.
function PercentileBar({ pct }) {
  return (
    <div>
      <div style={{ position: 'relative', height: 12, borderRadius: 999, background: 'linear-gradient(90deg, var(--bg-elevated) 0%, var(--accent) 100%)', border: '1px solid var(--border)' }}>
        <div style={{ position: 'absolute', top: -4, bottom: -4, left: `calc(${Math.max(0, Math.min(100, pct))}% - 2px)`, width: 4, borderRadius: 2, background: 'var(--text)', boxShadow: '0 0 0 2px var(--bg-card)' }} />
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 6 }}>
        <span>Corrélation bon marché</span>
        <span>Corrélation chère</span>
      </div>
    </div>
  );
}

async function baroGather(index) {
  const data = await DXApi.correlationBarometer(index);
  if (data && data.unavailable) throw new Error(`les composants de ${index} n'ont pas d'options accessibles, sa corrélation implicite n'est pas mesurable`);
  if (!data || data.error || !data.current) throw new Error('source momentanément injoignable');
  return data;
}

// Panneau intégrable : suit l'indice fourni par le parent (Opportunités).
// `compact` → un simple bandeau (percentile + verdict) avec lien vers Marché Pro.
function CorrelationBarometer({ index, compact, onNav }) {
  const [loading, setLoading] = React.useState(false);
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState('');

  async function load(idx, force) {
    setError(''); setData(null); setLoading(true);
    try {
      if (!force && _baroCache[idx] && Date.now() - _baroCache[idx].at < 10 * 60 * 1000) {
        setData(_baroCache[idx].data); setLoading(false); return;
      }
      const d = await baroGather(idx);
      _baroCache[idx] = { at: Date.now(), data: d };
      setData(d);
    } catch (e) {
      setError(/HTTP/.test((e && e.message) || '') ? 'source momentanément injoignable' : (e && e.message) || 'source momentanément injoignable');
    } finally { setLoading(false); }
  }
  React.useEffect(() => { load(index); /* eslint-disable-next-line */ }, [index]);

  const cur = data && data.current;
  const toneVar = cur ? { pos: 'var(--pos-bright)', warn: 'var(--warn)', neg: 'var(--neg-bright)' }[cur.tone] : 'var(--text)';

  // Bandeau compact (Opportunités) : percentile + verdict + lien « Détails ».
  if (compact) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 16px', background: 'var(--bg-card)', border: '1px solid var(--border)', borderLeft: `3px solid ${toneVar}`, borderRadius: 'var(--radius-lg)' }}>
        <span style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>Corrélation implicite · {index}</span>
        {loading && <span style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)' }}>calcul…</span>}
        {cur && !loading && (
          <>
            <span style={{ font: '700 15px/1 var(--font-mono)', color: toneVar }}>{cur.percentile}<sup>e</sup> pct</span>
            <span style={{ font: 'var(--type-body-sm)', color: 'var(--text-soft)' }}>{cur.verdict}</span>
          </>
        )}
        {error && !loading && <span style={{ font: 'var(--type-body-sm)', color: 'var(--text-dim)' }}>indisponible : {error}</span>}
        {onNav && <a onClick={() => onNav('market-pro')} style={{ marginLeft: 'auto', font: '600 12px/1 var(--font-sans)', color: 'var(--accent-hover)', cursor: 'pointer', flexShrink: 0 }}>Détails · Marché Pro →</a>}
      </div>
    );
  }

  return (
    <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 20, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '13px 20px', borderBottom: '1px solid var(--border-subtle)' }}>
        <span style={{ font: 'var(--type-title)', color: 'var(--text)' }}>Baromètre de corrélation implicite</span>
        <span style={{ font: '600 11px/1 var(--font-mono)', color: 'var(--text-muted)' }}>· {index}</span>
        {cur && <span style={{ marginLeft: 'auto', font: '700 12px/1 var(--font-mono)', color: toneVar }}>{cur.percentile}<sup>e</sup> pct</span>}
      </div>

      {loading && (window.DXLoader ? <window.DXLoader title="Corrélation implicite et historique…" pad={20} size={22} /> : <div style={{ padding: '28px 20px', textAlign: 'center', color: 'var(--text-muted)', font: 'var(--type-body-sm)' }}>Calcul de la corrélation implicite…</div>)}
      {error && !loading && <div style={{ padding: '18px 20px', font: 'var(--type-body-sm)', color: 'var(--text-muted)' }}>Baromètre indisponible : {error}.</div>}

      {cur && !loading && (
        <div style={{ padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Verdict + percentile */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, borderLeft: `3px solid ${toneVar}`, paddingLeft: 14 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ font: '800 34px/1 var(--font-mono)', color: toneVar }}>{cur.percentile}<span style={{ font: '600 14px/1 var(--font-mono)', color: 'var(--text-muted)' }}>e pct</span></div>
              <div style={{ flex: 1, minWidth: 200 }}>
                <div style={{ font: 'var(--type-title)', color: 'var(--text)' }}>{cur.verdict}</div>
                <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', marginTop: 2 }}>ρ implicite plus basse {cur.percentile} % du temps depuis {data.history.from.slice(0, 4)} · prime {cur.prime >= 0 ? '+' : ''}{cur.prime.toFixed(1)} pts{cur.prime_percentile != null ? `, plus faible ${cur.prime_percentile} % du temps` : ''}</div>
              </div>
            </div>
            <PercentileBar pct={cur.percentile} />
          </div>

          {/* Jauge (celle du Correlation Lab) + historique */}
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(230px, 270px) 1fr', gap: 16, alignItems: 'center' }}>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
              <window.PrimeGauge implied={cur.impl} realized={cur.real} size={230} />
              <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', textAlign: 'center', marginTop: 2 }}>
                ρ implicite = options cotées (aujourd’hui)
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <span style={{ font: 'var(--type-caption)', color: 'var(--text-muted)' }}>Historique · ρ implicite (—) vs réalisée (- -)</span>
                <span style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>{new Date(data.series[0].date).getFullYear()} → aujourd'hui</span>
              </div>
              <BaroChart series={data.series} />
              <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', lineHeight: 1.5 }}>
                Une dispersion (long composants / short indice) gagne quand la corrélation réalisée finit sous l'implicite. ρ implicite : IV d'options cotées, {data.history.n} relevés hebdomadaires du {new Date(data.history.from).toLocaleDateString('fr-FR')} au {new Date(data.history.to).toLocaleDateString('fr-FR')}, puis la valeur du jour. ρ̂ réalisée : 20 plus gros poids de l'indice, 60 séances. Indicatif.
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

window.CorrelationBarometer = CorrelationBarometer;
