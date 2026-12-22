/* ─── Risk Lab ─────────────────────────────────────────────────────────
   Affichage et chargement. Tous les calculs (grecs, scénarios, attribution) viennent du moteur
   partagé api/_lib/risk-engine.js → window.DXRiskEngine : réévaluation Black-Scholes de chaque
   jambe, à strike fixe, sur les cours et l'IV du jour. Courbes, cartes et simulateur appellent la
   même fonction de P&L.
   ───────────────────────────────────────────────────────────────────── */

const { CONTRACT, SCENARIOS, scenarioParams, buildRiskModel, scenarioPnL, legAttribution, expectedPnL } = window.DXRiskEngine;

function fmtMoney(n) {
  if (n == null || isNaN(n)) return '—';
  const M = (typeof window !== 'undefined') ? window.DXMoney : null;   // devise d'affichage
  const v = M ? M.convert(n) : n;
  const sym = M ? M.symbol() : '$';
  const a = Math.abs(Math.round(v));
  const s = a >= 10000 ? (a / 1000).toFixed(1) + 'k' : a.toLocaleString('fr-FR');
  return (n >= 0 ? '+' : '−') + s + ' ' + sym;
}

/* Stratégie enregistrée d'une liste, si elle est encore en cours. Échue, elle n'a plus de risque à
   analyser : on rend sa date (`expiredOn`) et l'écran propose de la reconstruire. */
function savedStrategy(listId) {
  try {
    const s = listId ? JSON.parse(localStorage.getItem('dx-strategy-' + listId) || 'null') : null, cal = s && window.DXExpiry.clockOf(s);
    return cal && cal.expired ? { strategy: null, expiredOn: cal.expiry } : { strategy: s, expiredOn: null };
  } catch { return { strategy: null, expiredOn: null }; }
}

/* ── Chargement du modèle d'une liste ou d'une stratégie, au cours du jour ──
   Partagé avec la checklist. Retour : { model } ou { error: 'empty' | 'market' }. Rien n'est
   remplacé par une valeur par défaut : sans cours ni IV d'indice, il n'y a pas de modèle. */
async function loadModel({ listId, strategy, indexSym }) {
  // Les grecs se calculent sur les jours RESTANTS, pas sur la durée initiale.
  const cal = strategy ? window.DXExpiry.clockOf(strategy) : null, duration = cal ? Math.max(1, cal.left) : 30;

  let tickers = (strategy?.components || []).map(c => c.ticker);
  if (!tickers.length) {
    const list = await DXApi.getList(listId).catch(() => null);
    tickers = (list?.items || []).map(i => i.ticker).filter(Boolean);
  }
  if (!tickers.length) return { error: 'empty' };

  // Ancre de l'indice à l'échéance standard la plus proche — celle du score et du Dashboard. Si elle
  // manque à cet horizon, celle à 30 j reste une bien meilleure référence que rien.
  const S = window.DXStore, D = [14, 30, 45, 60, 90].reduce((b, x) => (Math.abs(x - duration) < Math.abs(b - duration) ? x : b));
  const anchorOf = (d) => S.resolveRhoImpl(indexSym, d).then(() => S.getAnchor(indexSym, d)).catch(() => null);
  const [sn, quotes, vol, corr, corrIdx, anchor] = await Promise.all([
    DXApi.getSnapshot(indexSym), DXApi.batchQuotes(tickers), DXApi.getBatchVol(tickers, indexSym),
    DXApi.getCorrelation(tickers, indexSym),
    S ? S.loadIndex(indexSym).then(() => DXApi.getCorrelation(S.realizedBasket(indexSym), indexSym)).catch(() => null) : null,
    S ? anchorOf(D).then(a => a || (D === 30 ? null : anchorOf(30))) : null,
  ]);

  // Prix négociable de l'indice = ETF (QQQ, SPY…) : ce que cote le broker, comme en Construction.
  const tr = sn && window.DXProxy ? window.DXProxy.tradableIndex(sn, indexSym) : null;
  const comps = new Map(((S && S.getIndexData(indexSym)?.components) || []).map(c => [c.ticker, c]));
  const priceMap = {}, volMap = {}, weightMap = {};
  (quotes || []).forEach(q => { priceMap[q.ticker] = parseFloat(q.price) || null; });
  (vol?.results || []).forEach(v => { if (!v.error) volMap[v.ticker] = v; });
  tickers.forEach(t => {
    volMap[t] = { ...volMap[t], sector: comps.get(t)?.sector };
    weightMap[t] = strategy?.components?.find(c => c.ticker === t)?.weight ?? comps.get(t)?.weight ?? null;
  });
  const m = buildRiskModel({ tickers, weightMap, priceMap, volMap, indexSym, duration, strategy, anchor,
    indexPrice: tr?.price ?? strategy?.indexPrice, indexIV: sn?.iv_est ?? strategy?.portfolio?.idxIV,
    rhoReal: corr ? corr.rho_real : null, rhoIndex: corrIdx ? corrIdx.rho_real : null });
  if (!m) return { error: 'market' };
  m.indexEtf = tr?.etf || strategy?.indexEtf || indexSym;
  m.indexLabel = m.indexEtf !== indexSym ? m.indexEtf + ' (' + indexSym + ')' : indexSym;
  m.daysSince = cal ? cal.age : 0;
  m.dteTotal = cal ? cal.total : duration;
  m.indexFromEntry = !sn;
  // Titres sans options accessibles (Europe) : leur IV est déduite de la volatilité historique.
  m.ivEstimated = tickers.filter(t => volMap[t].iv_src === 'hv_estimate');
  return { model: m };
}

/* ── Dynamic warnings ────────────────────────────────────────────── */
function buildWarnings(model) {
  const w = [];
  const hedged = model.deltaHedge && model.deltaHedge !== 'none';
  if (!hedged && Math.abs(model.netDelta || 0) > 150)
    w.push({ tone: 'warn', title: 'Delta résiduel non couvert', msg: `Delta net ${fmtMoney(model.netDelta)}/1% — exposition directionnelle. Activez la couverture delta (par l'indice ou par sous-jacent).` });
  if (hedged)
    w.push({ tone: 'pos', title: 'Delta couvert', msg: `Couverture ${model.deltaHedge === 'index' ? "globale par l'ETF indice" : 'par sous-jacent (jambe par jambe)'} — delta net ≈ 0, le P&L des scénarios en tient compte.` });
  if (Math.abs(model.netVega) > 250)
    w.push({ tone: 'warn', title: 'Vega résiduel', msg: `Vega net ${fmtMoney(model.netVega)}/1% — position sensible aux chocs d'IV. Rééquilibrer le dimensionnement.` });
  if (model.netTheta < -150)
    w.push({ tone: 'warn', title: 'Coût de portage', msg: `Theta net ${fmtMoney(model.netTheta)}/jour — la position perd de la valeur temps si le marché reste calme.` });
  // Deux corrélations réalisées, deux questions : celle de l'INDICE décide de ce que rapporte la jambe
  // vendue ; celle des titres du panier entre eux dit s'ils se dispersent vraiment.
  if (model.rhoImpl != null && model.rhoIndex != null) {
    const gain = expectedPnL(model, model.rhoIndex);
    w.push({ tone: gain > 0 ? 'pos' : 'warn', title: gain > 0 ? 'Corrélation de l\'indice vendue plus cher qu\'elle ne se réalise' : 'Corrélation de l\'indice vendue moins cher qu\'elle ne se réalise',
      msg: `Le marché price ${model.rhoImpl.toFixed(2)}, ${model.indexSym} réalise ${model.rhoIndex.toFixed(2)} sur 60 séances. Si rien ne change, la jambe indice ${gain > 0 ? 'rapporte' : 'coûte'} environ ${fmtMoney(gain)} à l'échéance, hors coûts.` });
  }
  if (model.rhoImpl != null && model.rhoReal != null && model.rhoReal > model.rhoImpl)
    w.push({ tone: 'warn', title: 'Panier peu dispersé', msg: `Vos titres réalisent ${model.rhoReal.toFixed(2)} entre eux, au-dessus des ${model.rhoImpl.toFixed(2)} que price l'indice : ils bougent ensemble, la position repose sur quelques paris proches.` });
  // Convexité sur un mouvement COMMUN : immédiat, tous les titres suivant l'indice.
  const shock = Math.min(...[-5, 5].map(spot => scenarioPnL(model, { spot, days: 0 }).total));
  w.push(shock < 0
    ? { tone: 'warn', title: 'Court gamma sur un mouvement commun', msg: `Si l'indice bouge de 5 % d'un coup et que les titres suivent, la position perd jusqu'à ${fmtMoney(shock)} à volatilité inchangée : les straddles achetés gagnent, mais moins que la jambe indice ne perd.` }
    : { tone: 'pos', title: 'Convexité favorable', msg: `Un mouvement commun immédiat de 5 % rapporte au moins ${fmtMoney(shock)} : les straddles achetés font plus que compenser la jambe indice.` });
  if (model.avgIV > 0 && model.indexIV > 0 && model.avgIV < model.indexIV * 0.95)
    w.push({ tone: 'warn', title: 'IV composants faible', msg: `IV moy. composants (${model.avgIV.toFixed(1)}%) proche/inférieure à l'IV indice (${model.indexIV.toFixed(1)}%) — prime de dispersion réduite.` });
  const hiBeta = model.perTicker.filter(t => t.beta > 1.5).map(t => t.ticker);
  if (hiBeta.length >= 2)
    w.push({ tone: 'warn', title: 'Beta élevé', msg: `${hiBeta.slice(0, 4).join(', ')} > 1.5 β — risque directionnel amplifié en sell-off.` });
  return w;
}

/* ── Bar simple pour les grecs par composant ─────────────────────── */
function GreekBar({ value, max, pos }) {
  const pct = Math.min(100, Math.abs(value) / Math.max(1, Math.abs(max)) * 100);
  return (
    <div style={{ position: 'relative', height: 4, background: 'var(--bg-elevated)', borderRadius: 2, width: 56 }}>
      <div style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: pct + '%', borderRadius: 2, background: pos ? 'var(--pos)' : 'var(--neg)', opacity: 0.8 }} />
    </div>
  );
}

/* ── Graphique à barres horizontales générique ───────────────────── */
function SensChart({ title, subtitle, bars, diverging = false }) {
  if (!bars || bars.length === 0) return null;
  const maxAbs = Math.max(...bars.map(b => Math.abs(b.value || 0)), 1);
  return (
    <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 16 }}>
      <div style={{ marginBottom: 12 }}>
        <div style={{ font: 'var(--type-h3)', color: 'var(--text)', margin: 0 }}>{title}</div>
        {subtitle && <div style={{ font: '10px/1.3 var(--font-sans)', color: 'var(--text-muted)', marginTop: 3 }}>{subtitle}</div>}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {bars.map((b, i) => {
          const pos = (b.value || 0) >= 0;
          const pct = Math.abs(b.value || 0) / maxAbs;
          return (
            <div key={i} style={{ display: 'grid', gridTemplateColumns: '58px 1fr 54px', gap: 6, alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'flex-end' }}>
                {b.logo && (
                  <div style={{ width: 14, height: 14, borderRadius: 3, background: 'var(--bg-elevated)', overflow: 'hidden', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <img src={`https://assets.parqet.com/logos/symbol/${b.logo.split('.')[0]}`} alt="" style={{ width: 11, height: 11, objectFit: 'contain' }}
                      onError={e => { e.currentTarget.style.display = 'none'; }} />
                  </div>
                )}
                <span style={{ font: '9px/1 var(--font-mono)', color: 'var(--text-muted)', textAlign: 'right', whiteSpace: 'nowrap' }}>{b.label}</span>
              </div>
              <div style={{ position: 'relative', height: 13, background: 'var(--bg-elevated)', borderRadius: 2 }}>
                {diverging ? (
                  <>
                    <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1, background: 'rgba(255,255,255,0.1)' }} />
                    <div style={{
                      position: 'absolute', top: 1.5, bottom: 1.5,
                      ...(pos ? { left: '50%', width: `${pct * 48}%` } : { right: '50%', width: `${pct * 48}%` }),
                      background: pos ? 'var(--pos)' : 'var(--neg)', borderRadius: 1.5, opacity: 0.85,
                    }} />
                  </>
                ) : (
                  <div style={{
                    position: 'absolute', top: 1.5, bottom: 1.5, left: 0, width: `${pct * 100}%`,
                    background: pos ? 'var(--pos)' : 'var(--neg)', borderRadius: 1.5, opacity: 0.85,
                  }} />
                )}
              </div>
              <span style={{ font: '600 9px/1 var(--font-mono)', color: pos ? 'var(--pos-bright)' : 'var(--neg-bright)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                {fmtMoney(b.value || 0)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ── Ligne P&L (simulateur) ──────────────────────────────────────── */
function PnLLine({ points, w = 540, h = 180, markIdx }) {
  if (!points || points.length < 2) return null;
  const vals = points.map(p => p.v);
  const lo = Math.min(...vals, 0), hi = Math.max(...vals, 0);
  const padL = 46, padR = 12, padT = 12, padB = 24;
  const xs = i => padL + i / (points.length - 1) * (w - padL - padR);
  const ys = v => h - padB - (v - lo) / ((hi - lo) || 1) * (h - padB - padT);
  const zeroY = ys(0);
  const d = vals.map((v, i) => `${i === 0 ? 'M' : 'L'} ${xs(i)} ${ys(v)}`).join(' ');
  const grid = [lo, lo + (hi - lo) / 2, hi];
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} style={{ display: 'block' }}>
      <defs>
        <linearGradient id="rlPnl" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.18" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
        </linearGradient>
      </defs>
      {grid.map((g, i) => (
        <g key={i}>
          <line x1={padL} y1={ys(g)} x2={w - padR} y2={ys(g)} stroke="var(--border-subtle)" />
          <text x={padL - 6} y={ys(g) + 3} fontSize="9" fontFamily="var(--font-mono)" fill="var(--text-dim)" textAnchor="end">{fmtMoney(g).replace(/\s[$€]$/, '')}</text>
        </g>
      ))}
      <line x1={padL} y1={zeroY} x2={w - padR} y2={zeroY} stroke="var(--border-strong)" strokeDasharray="3 3" />
      <path d={`${d} L ${xs(vals.length - 1)} ${zeroY} L ${xs(0)} ${zeroY} Z`} fill="url(#rlPnl)" />
      <path d={d} fill="none" stroke="var(--accent)" strokeWidth="2.5" />
      {points.map((p, i) => (
        <text key={i} x={xs(i)} y={h - 6} fontSize="9" fontFamily="var(--font-mono)" fill={i === markIdx ? 'var(--accent-hover)' : 'var(--text-dim)'} textAnchor="middle" fontWeight={i === markIdx ? 700 : 400}>{p.l}</text>
      ))}
      {markIdx != null && points[markIdx] && (
        <circle cx={xs(markIdx)} cy={ys(points[markIdx].v)} r="4" fill="var(--accent-hover)" stroke="var(--bg-card)" strokeWidth="1.5" />
      )}
    </svg>
  );
}

/* ── Slider ──────────────────────────────────────────────────────── */
function Slider({ label, value, min, max, step, onChange, fmt, accent }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <span style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>{label}</span>
        <span style={{ font: '700 12px/1 var(--font-mono)', color: accent || 'var(--text)' }}>{fmt ? fmt(value) : value}</span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value}
        onChange={e => onChange(parseFloat(e.target.value))}
        style={{ width: '100%', accentColor: 'var(--accent)', cursor: 'pointer' }} />
    </div>
  );
}

/* ── Simulateur de scénarios interactif ──────────────────────────── */
function ScenarioSimulator({ model, storageKey }) {
  const base = { spot: 0, dIVidx: 0, dIVcomp: 0, rho: +model.rhoBase.toFixed(2), days: Math.min(5, model.duration) };
  const [p, setP] = React.useState(base);
  const [name, setName] = React.useState('');
  const [saved, setSaved] = React.useState(() => {
    try { return JSON.parse(localStorage.getItem(storageKey) || '[]') || []; } catch { return []; }
  });
  const set = (k, v) => setP(prev => ({ ...prev, [k]: v }));
  const persist = (arr) => { setSaved(arr); try { localStorage.setItem(storageKey, JSON.stringify(arr)); } catch {} };

  const r = scenarioPnL(model, p);

  // Courbe : P&L vs mouvement de l'indice, autres leviers figés au réglage courant
  const spots = [-10, -8, -6, -4, -2, 0, 2, 4, 6, 8, 10];
  const curve = spots.map(s => ({ l: (s > 0 ? '+' : '') + s, v: scenarioPnL(model, { ...p, spot: s }).total }));
  const markIdx = spots.indexOf(Math.round(p.spot / 2) * 2);

  function save() {
    const label = name.trim() || `Scénario ${saved.length + 1}`;
    persist([...saved, { id: Date.now(), name: label, params: { ...p } }]);
    setName('');
  }

  // P&L d'un scénario enregistré : recalculé sur la position du jour, jamais relu tel quel.
  const paramsOf = (s) => ({ ...base, ...s.params, days: Math.min(model.duration, s.params.days ?? base.days) });

  // Décomposition (somme exacte = r.total).
  const decomp = [
    { label: (model.indexLabel || model.indexSym) + ' short', value: r.idxPnL },
    { label: 'Composants', value: r.dispPnL },
    { label: 'Vega idx', value: r.vegaIdxPnL },
    { label: 'Vega comp', value: r.vegaCompPnL },
    ...(model.deltaHedge && model.deltaHedge !== 'none' ? [{ label: 'Couverture Δ', value: r.deltaPnL }] : []),
  ];

  return (
    <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 14, flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h3 style={{ font: 'var(--type-h3)', color: 'var(--text)', margin: 0 }}>Simulateur de scénarios</h3>
          <p style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', margin: '3px 0 0' }}>Ajustez les leviers — la courbe et le P&L se recalculent en direct.</p>
        </div>
        <button onClick={() => setP(base)} style={{ font: '600 11px/1 var(--font-sans)', padding: '6px 12px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>↺ Réinitialiser</button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.25fr', gap: 20 }}>
        {/* Leviers */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Slider label="Mouvement indice" value={p.spot} min={-10} max={10} step={0.5} onChange={v => set('spot', v)} fmt={v => (v > 0 ? '+' : '') + v + ' %'} accent="var(--accent-hover)" />
          <Slider label="Choc IV indice" value={p.dIVidx} min={-30} max={40} step={1} onChange={v => set('dIVidx', v)} fmt={v => (v > 0 ? '+' : '') + v + ' pts'} accent="var(--neg-bright)" />
          <Slider label="Choc IV composants" value={p.dIVcomp} min={-30} max={40} step={1} onChange={v => set('dIVcomp', v)} fmt={v => (v > 0 ? '+' : '') + v + ' pts'} accent="var(--pos-bright)" />
          <Slider label="Jours écoulés" value={p.days} min={0} max={model.duration} step={1} onChange={v => set('days', v)} fmt={v => v + ' j sur ' + model.duration} accent="var(--warn)" />
          <Slider label="Corrélation réalisée" value={p.rho} min={0} max={0.95} step={0.01} onChange={v => set('rho', v)} fmt={v => v.toFixed(2)} accent="var(--info)" />
        </div>

        {/* Résultat + courbe */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ font: '800 30px/1 var(--font-mono)', color: r.total >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>{fmtMoney(r.total)}</div>
            <span style={{ font: 'var(--type-caption)', color: 'var(--text-muted)' }}>P&L estimé par rapport à aujourd'hui{p.days > 0 ? `, dans ${p.days} j` : ', choc immédiat'}</span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {decomp.map(d => (
              <div key={d.label} style={{ flex: 1, background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '8px 10px' }}>
                <div style={{ font: '9px/1 var(--font-sans)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-dim)', marginBottom: 5 }}>{d.label}</div>
                <div style={{ font: '700 13px/1 var(--font-mono)', color: d.value >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>{fmtMoney(d.value)}</div>
              </div>
            ))}
          </div>
          <PnLLine points={curve} markIdx={markIdx >= 0 ? markIdx : null} />
          <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', textAlign: 'center', marginTop: -4 }}>
            P&L selon le mouvement de l'indice, les autres leviers restant à leur réglage. La corrélation agit avec le temps : à 0 jour écoulé, elle ne change rien.
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input value={name} onChange={e => setName(e.target.value)} placeholder="Nom du scénario…"
              style={{ flex: 1, padding: '8px 10px', font: 'var(--type-body-sm)', background: 'var(--bg-input)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', color: 'var(--text)', outline: 'none' }} />
            <button onClick={save} style={{ font: '600 12px/1 var(--font-sans)', padding: '8px 16px', borderRadius: 'var(--radius)', border: 'none', background: 'var(--accent)', color: '#fff', cursor: 'pointer', whiteSpace: 'nowrap' }}>Enregistrer</button>
          </div>
        </div>
      </div>

      {/* Scénarios enregistrés */}
      {saved.length > 0 && (
        <div style={{ marginTop: 16, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
          <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 10 }}>Scénarios enregistrés ({saved.length})</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {saved.map(s => { const total = scenarioPnL(model, paramsOf(s)).total; return (
              <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius)' }}>
                <span style={{ font: '600 12px/1 var(--font-sans)', color: 'var(--text)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.name}</span>
                <span style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                  {(s.params.spot > 0 ? '+' : '') + s.params.spot}% · IVi {s.params.dIVidx >= 0 ? '+' : ''}{s.params.dIVidx} · IVc {s.params.dIVcomp >= 0 ? '+' : ''}{s.params.dIVcomp} · ρ{s.params.rho} · {paramsOf(s).days} j
                </span>
                <span style={{ font: '700 12px/1 var(--font-mono)', color: total >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)', width: 72, textAlign: 'right' }}>{fmtMoney(total)}</span>
                <button onClick={() => setP(paramsOf(s))} style={{ font: '600 10px/1 var(--font-sans)', padding: '4px 8px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>Charger</button>
                <button onClick={() => persist(saved.filter(x => x.id !== s.id))} style={{ font: '600 10px/1 var(--font-sans)', padding: '4px 7px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-dim)', cursor: 'pointer' }}>×</button>
              </div>
            ); })}
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Ligne d'attribution P&L ─────────────────────────────────────── */
function AttribRow({ label, pnl, max, logo }) {
  const pos = pnl >= 0;
  const w = Math.abs(pnl) / Math.max(1, Math.abs(max)) * 46;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '130px 1fr 76px', gap: 10, alignItems: 'center' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        {logo && (
          <div style={{ width: 18, height: 18, borderRadius: 4, background: 'var(--bg-elevated)', overflow: 'hidden', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <img src={`https://assets.parqet.com/logos/symbol/${logo.split('.')[0]}`} alt="" style={{ width: 14, height: 14, objectFit: 'contain' }}
              onError={e => { e.currentTarget.style.display = 'none'; }} />
          </div>
        )}
        <span style={{ font: '600 10px/1 var(--font-mono)', color: 'var(--text-soft)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
      </div>
      <div style={{ position: 'relative', height: 12, display: 'flex', alignItems: 'center' }}>
        <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1, background: 'var(--border-strong)' }} />
        <div style={{ position: 'absolute', left: pos ? '50%' : `${50 - w}%`, width: `${w}%`, height: 8, borderRadius: 2, background: pos ? 'var(--pos)' : 'var(--neg)', opacity: 0.85 }} />
      </div>
      <span style={{ font: '700 10px/1 var(--font-mono)', color: pos ? 'var(--pos-bright)' : 'var(--neg-bright)', textAlign: 'right' }}>{fmtMoney(pnl)}</span>
    </div>
  );
}

/* ─── Main component ─────────────────────────────────────────────── */
// Cache SESSION du modèle de risque, par liste : évite de tout recalculer en
// re-entrant dans le module tant que la stratégie n'a pas changé. Recalcul si la
// signature (contenu de la stratégie) change OU après 15 min (fraîcheur marché).
const _riskCache = {};
const RISK_TTL = 15 * 60 * 1000;

function RiskLab({ listId: listIdParam, onNav, mode, lists, moduleCtx, onModuleCtx, embedded, pro }) {
  const _fx = window.useCurrency ? window.useCurrency() : null;   // re-render au changement de devise
  const { MetricCard, RiskBadge, WarningPanel, BeginnerExplanationBox } = window.DispersionXDesignSystem_cb86be;
  const [model,    setModel]    = React.useState(null);
  const [failed,   setFailed]   = React.useState(null);   // 'empty' (liste vide) | 'market' (cours indisponibles)
  const [attempt,  setAttempt]  = React.useState(0);
  const [loading,  setLoading]  = React.useState(true);
  const [scenario, setScenario] = React.useState(0);
  // Chargée dès le 1er rendu → la signature du cache est correcte immédiatement (pas de calcul
  // intermédiaire « sans stratégie »).
  const [{ strategy, expiredOn }, setSaved] = React.useState(() => savedStrategy(listIdParam || (moduleCtx && moduleCtx.listId)));
  // Couverture delta : suit ce qui a été choisi à la Construction, modifiable ici
  const [deltaHedge, setDeltaHedge] = React.useState('none');
  // En mode embarqué (dans le Builder) on n'affiche pas la garde : on est déjà
  // dans le flux de construction.
  const [forceEstimate, setForceEstimate] = React.useState(!!embedded);

  const listId = listIdParam || moduleCtx?.listId || null;
  const ctx    = moduleCtx || {};
  const hasCtx = !!listId;

  // Synchronise la barre de contexte avec la liste RÉELLEMENT affichée (cf. même
  // patron dans Construction et le Correlation Lab) : sinon le titre reste sur la
  // liste précédente pendant que le module analyse la nouvelle.
  React.useEffect(() => {
    if (embedded || !onModuleCtx || !listIdParam) return;
    const l = (lists || []).find(x => x.id === listIdParam);
    if (!l) return;
    if (ctx.listId !== listIdParam || ctx.listName !== l.name) {
      onModuleCtx({ listId: listIdParam, listName: l.name, listIndex: l.index_symbol || 'SPX', index: l.index_symbol || 'SPX', ticker: null });
    }
  }, [listIdParam, lists, embedded]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Charge la stratégie construite dans le Builder (ou la réinitialise si la
  // liste courante n'en a pas) — le Risk Lab s'aligne sur cette stratégie.
  React.useEffect(() => {
    setForceEstimate(!!embedded);
    const saved = savedStrategy(listId);
    setSaved(saved);
    setDeltaHedge(saved.strategy?.deltaHedge || 'none');
  }, [listId]);

  const asked = !!strategy || forceEstimate;   // sans stratégie en cours, on ne charge rien avant que l'estimation soit demandée
  React.useEffect(() => {
    if (!hasCtx || !asked) return;
    // Cache : réutilise le modèle si la stratégie (signature) n'a pas changé et
    // que le cache est frais → pas de recalcul en re-entrant dans le module.
    const sig = listId + '|' + (ctx.listIndex || '') + '|' + (strategy ? JSON.stringify(strategy) : 'none');
    const cached = _riskCache[listId];
    if (cached && cached.sig === sig && Date.now() - cached.at < RISK_TTL) {
      setModel(cached.model); setFailed(null); setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true); setFailed(null);
    // Même règle qu'en Construction : quand la liste ouverte n'a PAS encore de
    // stratégie construite, l'indice doit venir d'ELLE — pas du contexte, qui peut
    // décrire la liste précédente et ferait analyser le nouveau panier contre le
    // mauvais sous-jacent.
    const listMeta = (lists || []).find(l => String(l.id) === String(listId));
    const ctxIsThisList = ctx.listId != null && String(ctx.listId) === String(listId);
    const indexSym = strategy?.index || listMeta?.index_symbol
      || (ctxIsThisList ? ctx.listIndex : null) || 'SPX';
    loadModel({ listId, strategy, indexSym }).catch(() => ({ error: 'market' })).then(({ model: m, error }) => {
      if (cancelled) return;
      if (m) _riskCache[listId] = { sig, model: m, at: Date.now() };
      setModel(m || null); setFailed(error || null); setLoading(false);
    });
    return () => { cancelled = true; };
  }, [listId, strategy, ctx.listIndex, attempt, asked]);

  if (!hasCtx) {
    return (
      <window.ModuleCtxPicker
        lists={lists}
        onCtx={upd => onModuleCtx && onModuleCtx(upd)}
        title="Risk Lab"
        subtitle="Analysez les sensibilités (vega, theta, gamma, corrélation) de votre stratégie de dispersion et simulez vos propres scénarios."
      />
    );
  }

  // ── Garde : le Risk Lab analyse une stratégie construite. Sans stratégie
  //    sauvegardée pour cette liste, on invite d'abord à la construire. ──
  if (!asked) {
    const flow = [
      { n: '1', t: 'Construction', d: 'Choisir l\'indice, l\'échéance, les composants et le nombre de contrats (sizing vega-neutre).', on: false },
      { n: '2', t: 'Risk Lab', d: 'Grecs, scénarios et P&L calculés sur les quantités réelles de la stratégie.', on: true },
      { n: '3', t: 'Strategy Monitor', d: 'Suivi de la position une fois en marché.', on: false },
    ];
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
        {lists && onModuleCtx && ctx.listId && (
          <window.ModuleCtxBar ctx={ctx} lists={lists} onCtx={upd => onModuleCtx(upd)} onClear={() => onModuleCtx({ listId: null, listName: null })} />
        )}
        <div style={{ maxWidth: 720, margin: '24px auto 0', display: 'flex', flexDirection: 'column', gap: 22, textAlign: 'center' }}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
            <div style={{ width: 56, height: 56, borderRadius: 14, background: 'var(--bg-elevated)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent-hover)' }}>
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2 2 7v6c0 5 4 8 10 9 6-1 10-4 10-9V7L12 2Z" /><path d="M12 8v4M12 16h.01" /></svg>
            </div>
            <div>
              <h1 style={{ font: 'var(--type-h1)', letterSpacing: 'var(--track-snug)', color: 'var(--text)', margin: '0 0 8px' }}>Construisez d'abord votre stratégie</h1>
              <p style={{ font: 'var(--type-body)', color: 'var(--text-muted)', margin: 0, maxWidth: 540 }}>
                Le Risk Lab calcule les grecs, les scénarios et les P&L sur les <strong style={{ color: 'var(--text-soft)' }}>quantités réelles</strong> de votre stratégie (contrats indice + composants, sizing vega-neutre). {expiredOn ? <>La stratégie enregistrée pour cette liste a <strong style={{ color: 'var(--text-soft)' }}>expiré le {window.DXExpiry.fmtExpiry(expiredOn)}</strong> : reconstruisez-la sur une échéance à venir.</> : "Cette liste n'a pas encore de stratégie sauvegardée."}
              </p>
            </div>
          </div>

          {/* Flux ordonné */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, textAlign: 'left' }}>
            {flow.map(s => (
              <div key={s.n} style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '12px 16px', background: 'var(--bg-card)', border: `1px solid ${s.on ? 'var(--accent-border)' : 'var(--border)'}`, borderRadius: 'var(--radius-lg)' }}>
                <span style={{ width: 22, height: 22, borderRadius: '50%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', font: '700 11px/1 var(--font-mono)', background: s.on ? 'var(--accent)' : 'var(--bg-elevated)', color: s.on ? '#fff' : 'var(--text-muted)', border: `1px solid ${s.on ? 'var(--accent)' : 'var(--border)'}`, marginTop: 1 }}>{s.n}</span>
                <div>
                  <div style={{ font: 'var(--type-title)', color: s.on ? 'var(--accent-hover)' : 'var(--text)' }}>{s.t}{s.on ? ' · vous êtes ici' : ''}</div>
                  <div style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', marginTop: 2 }}>{s.d}</div>
                </div>
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
            <button onClick={() => onNav && onNav('construction', { listId })} style={{ font: '600 13px/1 var(--font-sans)', padding: '12px 24px', borderRadius: 'var(--radius)', border: 'none', background: 'var(--accent)', color: '#fff', cursor: 'pointer' }}>
              Construire la stratégie →
            </button>
            <button onClick={() => setForceEstimate(true)} style={{ font: '500 12px/1 var(--font-sans)', padding: '4px 8px', borderRadius: 'var(--radius)', border: 'none', background: 'transparent', color: 'var(--text-dim)', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3 }}>
              Voir une estimation vega-neutre sans construire
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!loading && failed) return (
    <div style={{ padding: 60, textAlign: 'center', color: 'var(--text-muted)', font: 'var(--type-body)' }}>
      {failed === 'empty'
        ? 'Cette liste est vide : ajoutez des actions pour en analyser le risque.'
        : 'Cours ou volatilité de l\'indice indisponibles pour le moment. Aucun chiffre n\'est affiché plutôt qu\'une estimation.'}
      <div style={{ marginTop: 14 }}>
        <button onClick={() => failed === 'empty' ? onNav && onNav('list-detail', { listId }) : setAttempt(a => a + 1)} style={{ font: '600 12px/1 var(--font-sans)', padding: '9px 18px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>{failed === 'empty' ? 'Ouvrir la liste' : 'Réessayer'}</button>
      </div>
    </div>
  );
  if (loading || !model) return (
    window.DXLoader ? (
      <window.DXLoader title="Analyse du risque" steps={[
        'Valorisation Black-Scholes de chaque jambe…',
        'Calcul des grecs nets (vega, theta, gamma, delta $)…',
        'Simulation des scénarios de stress (sell-off, vol crush, hausse IV)…',
        'Estimation du P&L et des seuils de risque…',
      ]} />
    ) : (
      <div style={{ padding: 80, textAlign: 'center', color: 'var(--text-muted)', font: 'var(--type-body)' }}>Calcul du risque…</div>
    )
  );

  // ── Modèle effectif : le choix de couverture courant (hérité de la
  //    Construction, modifiable ici) pilote le terme delta de tous les calculs ──
  const hModel = { ...model, deltaHedge };

  // ── Scénarios canoniques (calculés depuis le moteur) ──
  const dur = model.duration;

  // Taille CONCRÈTE du hedge par indice (affichage seul, ne change aucun calcul).
  // netDelta est en $/1% ; 1 part d'ETF (delta 1) vaut prix_ETF × 1% en $/1%.
  const hedgeEtf = model.indexEtf || model.indexSym;
  const hedgeShares = model.indexPrice ? model.netDelta / (model.indexPrice * 0.01) : 0;
  const hedgeN = Math.round(Math.abs(hedgeShares));

  // Hedge « par sous-jacent » : chaque jambe (indice + composants) est neutralisée
  // par des parts de SON action. parts = delta_$/1% de la jambe / (prix × 1%).
  // On ne liste que les jambes qui demandent ≥ 1 part (le reste est négligeable).
  const legHedges = [];
  if (model.indexPrice && Math.round(Math.abs(model.idxDelta / (model.indexPrice * 0.01))) >= 1) {
    legHedges.push({ sym: hedgeEtf, shares: model.idxDelta / (model.indexPrice * 0.01) });
  }
  model.perTicker.forEach(t => {
    const sh = t.price ? ((t.greeks.delta1pct || 0) * t.nContracts) / (t.price * 0.01) : 0;
    if (Math.round(Math.abs(sh)) >= 1) legHedges.push({ sym: t.ticker, shares: sh });
  });
  const scenarios = SCENARIOS.map(def => {
    const params = scenarioParams(def, hModel), pnl = scenarioPnL(hModel, params).total;
    return { ...def, params, pnl: Math.round(pnl), up: pnl >= 0 };
  });
  const selScen = scenarios[scenario] || scenarios[0];

  // ── Attribution sous le scénario sélectionné ──
  const attrib = legAttribution(hModel, selScen.params);
  const pnlByName = [
    { t: attrib.indexLeg.label, pnl: attrib.indexLeg.value },
    ...(attrib.hedgeLeg ? [{ t: attrib.hedgeLeg.label, pnl: attrib.hedgeLeg.value }] : []),
    ...attrib.comps.map(c => ({ t: c.label, pnl: c.value })),
  ].sort((a, b) => b.pnl - a.pnl);
  const secMap = {};
  attrib.comps.forEach(c => { secMap[c.sector] = (secMap[c.sector] || 0) + c.value; });
  const pnlBySector = [
    { s: 'Indice', pnl: attrib.indexLeg.value },
    ...(attrib.hedgeLeg ? [{ s: 'Couverture Δ', pnl: attrib.hedgeLeg.value }] : []),
    ...Object.entries(secMap).map(([s, pnl]) => ({ s, pnl })),
  ].sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl));
  const maxByName = Math.max(...pnlByName.map(r => Math.abs(r.pnl)), 1);
  const maxBySec  = Math.max(...pnlBySector.map(r => Math.abs(r.pnl)), 1);

  // ── Courbes de sensibilité (chaque facteur isolé) ──
  const bar = (v, unit = '') => (v >= 0 ? '+' : '') + v + unit;
  const spots = [-8, -6, -4, -2, 0, 2, 4, 6, 8], shocks = [-10, -5, 0, 5, 10, 20, 30, 40];
  const charts = {
    // Payoff du SHORT straddle indice à l'échéance : maximal si l'indice finit au strike.
    spotBars:  spots.map(x => ({ label: bar(x, '%'), value: scenarioPnL(hModel, { spot: x, days: dur }).idxPnL })),
    ivIdxBars: shocks.map(x => ({ label: bar(x), value: scenarioPnL(hModel, { dIVidx: x }).vegaIdxPnL })),
    ivCompBars: shocks.map(x => ({ label: bar(x), value: scenarioPnL(hModel, { dIVcomp: x }).vegaCompPnL })),
    // P&L espéré selon la corrélation réalisée : nul à la corrélation implicite. null sans ancre.
    rhoBars:   hModel.rhoImpl == null ? null : [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8].map(rho => ({ label: 'ρ ' + rho, value: expectedPnL(hModel, rho) })),
    netSpot:   spots.map(x => ({ label: bar(x, '%'), value: scenarioPnL(hModel, { spot: x, days: dur }).total })),
    compMov:   legAttribution(hModel, { dIVcomp: 10 }).comps.sort((a, b) => b.value - a.value),
    selloff:   [
      { label: attrib.indexLeg.label, logo: null, value: attrib.indexLeg.value },
      ...(attrib.hedgeLeg ? [{ label: attrib.hedgeLeg.label, logo: null, value: attrib.hedgeLeg.value }] : []),
      ...attrib.comps.map(c => ({ label: c.label, logo: c.logo, value: c.value })),
    ].sort((a, b) => b.value - a.value),
  };

  const warnings = buildWarnings(hModel);
  const maxVega  = Math.max(...model.perTicker.map(t => Math.abs(t.greeks.vega * t.nContracts)), 1);
  const maxTheta = Math.max(...model.perTicker.map(t => Math.abs(t.greeks.theta * t.nContracts)), 1);

  const fmtS = n => { const v = window.DXMoney ? window.DXMoney.convert(n) : n; return (v >= 0 ? '+' : '−') + Math.abs(Math.round(v)); };
  const dxSym = () => window.DXMoney ? window.DXMoney.symbol() : '$';

  // ── Base de calcul (taille réelle de la position) ──
  // 1 contrat = CONTRACT (×100) fois le niveau du sous-jacent en notionnel.
  const idxNotional   = model.indexPrice * CONTRACT * model.nIndex;
  const compNotional  = model.perTicker.reduce((s, t) => s + t.price * CONTRACT * t.nContracts, 0);
  const totalCompLots = model.perTicker.reduce((s, t) => s + t.nContracts, 0);
  const fmtNotional   = v => { const c = window.DXMoney ? window.DXMoney.convert(v) : v; const y = window.DXMoney ? window.DXMoney.symbol() : '$'; return c >= 1e6 ? (c / 1e6).toFixed(2) + ' M' + y : Math.round(c / 1000) + ' k' + y; };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 28 }}>

      {!embedded && lists && onModuleCtx && ctx.listId && (
        <window.ModuleCtxBar ctx={ctx} lists={lists} onCtx={upd => onModuleCtx(upd)} onClear={() => onModuleCtx({ listId: null, listName: null })} />
      )}

      {/* Header */}
      {!embedded && (
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 16 }}>
        <div>
          <h1 style={{ font: 'var(--type-h1)', letterSpacing: 'var(--track-snug)', color: 'var(--text)', margin: '0 0 6px' }}>Risk Lab</h1>
          <p style={{ font: 'var(--type-body)', color: 'var(--text-muted)', margin: 0, maxWidth: 640 }}>
            Les risques de la stratégie rendus visibles. Un portefeuille vega-neutre n'est pas un portefeuille sans risque.
          </p>
        </div>
        {listId && onNav && (
          // Checklist & Suivi = module Pro. Sans accès Pro, le bouton mène à
          // l'onglet « Suivi » (upsell) au lieu d'ouvrir la checklist.
          <button onClick={() => onNav(pro ? 'checklist' : 'positions', pro ? { listId } : undefined)}
            title={pro ? undefined : 'Réservé au forfait Pro'}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 8, font: '600 12px/1 var(--font-sans)', padding: '8px 16px', borderRadius: 'var(--radius)', border: 'none', background: 'var(--accent)', color: '#fff', cursor: 'pointer' }}>
            {!pro && (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
            )}
            Checklist & Suivi {!pro && <span style={{ font: '600 9px/1 var(--font-mono)', padding: '2px 6px', borderRadius: 8, background: 'rgba(255,255,255,0.18)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Pro</span>} →
          </button>
        )}
      </div>
      )}

      {/* Strategy status banner */}
      {strategy ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderLeft: '3px solid var(--pos)', borderRadius: 'var(--radius-lg)', flexWrap: 'wrap' }}>
          <span style={{ color: 'var(--pos-bright)', font: '700 13px/1 var(--font-mono)', flexShrink: 0 }}>✓</span>
          <span style={{ font: 'var(--type-body-sm)', color: 'var(--text-soft)' }}>
            Stratégie · {model.nIndex} contrat(s) {model.indexLabel || model.indexSym} short · {model.perTicker.length} composants long · {strategy.sizingMethod === 'vega_neutral' ? 'vega-neutre' : 'quantités calculées'}{strategy.deltaHedge && strategy.deltaHedge !== 'none' ? ' · Δ couvert (' + (strategy.deltaHedge === 'index' ? "ETF indice" : "par sous-jacent") + ')' : ''}{strategy.expiry && window.DXExpiry ? ` · échéance ${window.DXExpiry.fmtExpiry(strategy.expiry)}` : ''}{model.daysSince > 0 ? ` · J+${model.daysSince} · ${model.duration} DTE restant sur ${model.dteTotal}` : ''} — P&L sur quantités réelles
          </span>
          {onNav && <button onClick={() => onNav('builder', { listId })} style={{ marginLeft: 'auto', font: '600 11px/1 var(--font-sans)', padding: '5px 10px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer', flexShrink: 0 }}>Recalculer</button>}
        </div>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: 'var(--bg-elevated)', border: '1px solid var(--warn)', borderLeft: '3px solid var(--warn)', borderRadius: 'var(--radius-lg)', flexWrap: 'wrap' }}>
          <span style={{ color: 'var(--warn)', font: '700 13px/1 var(--font-mono)', flexShrink: 0 }}>!</span>
          <span style={{ font: 'var(--type-body-sm)', color: 'var(--text-soft)' }}>
            Dimensionnement <strong style={{ color: 'var(--text)' }}>vega-neutre estimé</strong> ({model.nIndex} contrat {model.indexSym}). Construisez la stratégie dans le Builder pour des quantités précises.
          </span>
          {onNav && <button onClick={() => onNav('builder', { listId })} style={{ marginLeft: 'auto', font: '600 11px/1 var(--font-sans)', padding: '5px 10px', borderRadius: 'var(--radius)', border: 'none', background: 'var(--accent)', color: '#fff', cursor: 'pointer', flexShrink: 0 }}>Builder →</button>}
        </div>
      )}

      {/* Provenance des données : tout ce qui n'est pas une mesure du jour est dit ici. */}
      {(model.missing.length > 0 || model.fromEntry.length > 0 || model.indexFromEntry || model.ivEstimated.length > 0) && (
        <WarningPanel tone="warn" title="Données incomplètes">
          {model.missing.length > 0 && <div>Exclus du calcul, faute de cours ou de volatilité : <strong>{model.missing.join(', ')}</strong>.</div>}
          {(model.fromEntry.length > 0 || model.indexFromEntry) && <div>Valorisés sur leurs données d'entrée, le marché du jour étant indisponible : <strong>{[...(model.indexFromEntry ? [model.indexLabel] : []), ...model.fromEntry].join(', ')}</strong>.</div>}
          {model.ivEstimated.length > 0 && <div>IV déduite de la volatilité historique, sans options accessibles : <strong>{model.ivEstimated.join(', ')}</strong>.</div>}
        </WarningPanel>
      )}

      {/* ── Base de calcul (taille de la position) ── */}
      <section>
        <div style={{ marginBottom: 12 }}>
          <h2 style={{ font: 'var(--type-h2)', color: 'var(--text)', margin: 0 }}>Base de calcul</h2>
          <p style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', margin: '4px 0 0' }}>
            Tous les P&L ci-dessous sont sur cette taille. 1 contrat = ×{CONTRACT} le niveau du sous-jacent en notionnel (multiplicateur standard des options) — d'où des primes de plusieurs dizaines de k$ par contrat sur un indice.
          </p>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 12 }}>
          <MetricCard label={'Contrats ' + (model.indexEtf || model.indexSym)} value={String(model.nIndex)} hint={'Short straddle ' + (model.indexLabel || model.indexSym)} accent="var(--neg)" />
          <MetricCard label="Notionnel indice" value={fmtNotional(idxNotional)} hint={Math.round(model.indexPrice) + ' × ' + CONTRACT + ' × ' + model.nIndex} accent="var(--neg)" />
          <MetricCard label="Prime indice" value={fmtMoney(model.idxPrem)} hint="Valeur du jour, gagnée si l'indice finit au strike" accent="var(--pos)" />
          <MetricCard label="Lots composants" value={String(totalCompLots)} hint={model.perTicker.length + ' actions long'} accent="var(--pos)" />
          <MetricCard label="Prime composants" value={fmtMoney(-model.compPrem)} hint={'Valeur du jour · notionnel ' + fmtNotional(compNotional)} accent="var(--info)" />
        </div>
      </section>

      {mode === 'Débutant' && (
        <BeginnerExplanationBox>
          Les grecs mesurent la sensibilité de la position. <strong>Vega</strong> = sensibilité à la volatilité, <strong>Theta</strong> = gain/perte du temps qui passe, <strong>Gamma</strong> = convexité sur les mouvements. La dispersion gagne quand les composants bougent chacun de leur côté (corrélation réalisée faible). Dans un sell-off corrélé, les straddles achetés gagnent eux aussi, mais la jambe indice perd en général davantage.
        </BeginnerExplanationBox>
      )}

      {/* ── Grecs agrégés ── */}
      <section>
        <div style={{ marginBottom: 14 }}>
          <h2 style={{ font: 'var(--type-h2)', color: 'var(--text)', margin: 0 }}>Grecs agrégés</h2>
          <p style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', margin: '4px 0 0' }}>
            Position nette indice + composants — ATM straddle {dur}j · {strategy ? 'quantités réelles' : 'dimensionnement vega-neutre'}
          </p>
        </div>
        {/* Couverture delta — héritée de la Construction, modifiable ici pour simuler */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', marginBottom: 12, flexWrap: 'wrap' }}>
          <div style={{ marginRight: 'auto', minWidth: 240 }}>
            <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>Couverture delta</div>
            <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 3 }}>
              {strategy
                ? (deltaHedge === (strategy.deltaHedge || 'none')
                  ? 'Héritée de la stratégie construite — le P&L, les scénarios et les alertes en tiennent compte.'
                  : 'Modifiée ici pour simuler (la stratégie enregistrée reste inchangée).')
                : 'Aucune stratégie construite — choix libre pour la simulation.'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {[
              { v: 'none', l: 'Aucune' },
              { v: 'index', l: 'Par l\'indice' },
              { v: 'legs', l: 'Par sous-jacent' },
            ].map(o => {
              const on = deltaHedge === o.v;
              return (
                <button key={o.v} onClick={() => setDeltaHedge(o.v)}
                  style={{ padding: '8px 14px', borderRadius: 'var(--radius)', border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`, background: on ? 'var(--accent-soft)' : 'transparent', color: on ? 'var(--accent-hover)' : 'var(--text-soft)', font: '600 12px/1 var(--font-sans)', cursor: 'pointer' }}>
                  {o.l}{strategy && (strategy.deltaHedge || 'none') === o.v ? ' ·✓' : ''}
                </button>
              );
            })}
          </div>
          {deltaHedge === 'index' && (
            <div style={{ flexBasis: '100%', font: 'var(--type-caption)', color: 'var(--text-soft)', borderTop: '1px solid var(--border-subtle)', paddingTop: 10, marginTop: 2 }}>
              {hedgeN >= 1 ? (
                <><strong style={{ color: 'var(--text)' }}>Taille du hedge à exécuter :</strong>{' '}
                  {model.netDelta >= 0 ? 'vendre' : 'acheter'} <strong style={{ color: 'var(--accent-hover)' }}>~{hedgeN} part{hedgeN > 1 ? 's' : ''} de {hedgeEtf}</strong>{' '}
                  pour neutraliser le delta net ({fmtS(model.netDelta)} {dxSym()}/1%). <span style={{ color: 'var(--text-dim)' }}>Delta en dollars → {hedgeN} part(s), pas {Math.abs(Math.round(model.netDelta))}.</span></>
              ) : (
                <><strong style={{ color: 'var(--text)' }}>Taille du hedge :</strong> delta net déjà négligeable (&lt; 1 part de {hedgeEtf}) — couverture superflue.</>
              )}
            </div>
          )}
          {deltaHedge === 'legs' && (
            <div style={{ flexBasis: '100%', font: 'var(--type-caption)', color: 'var(--text-soft)', borderTop: '1px solid var(--border-subtle)', paddingTop: 10, marginTop: 2 }}>
              <strong style={{ color: 'var(--text)' }}>Taille du hedge par sous-jacent :</strong>{' '}
              {legHedges.length ? (
                <>chaque jambe couverte par des parts de son action —{' '}
                  {legHedges.map((h, i) => (
                    <span key={h.sym}>{i > 0 ? ' · ' : ' '}{h.shares >= 0 ? 'vendre' : 'acheter'} <strong style={{ color: 'var(--accent-hover)' }}>~{Math.round(Math.abs(h.shares))} {h.sym}</strong></span>
                  ))}.</>
              ) : (
                <span style={{ color: 'var(--text-dim)' }}>tous les deltas de jambe sont négligeables (&lt; 1 part) — rien à couvrir.</span>
              )}
            </div>
          )}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: 12 }}>
          <MetricCard label="Δ net" value={deltaHedge !== 'none' ? '0 ' + dxSym() + ' ✓' : fmtS(model.netDelta) + ' ' + dxSym() + '/1%'} accent={deltaHedge !== 'none' || Math.abs(model.netDelta) < 50 ? 'var(--pos)' : 'var(--warn)'}
            hint={'Sensibilité au sens du marché ($ pour +1% de l\'indice). Proche de 0 = neutre directionnellement. ' + (deltaHedge === 'index' ? 'Ici : couvert par l\'ETF indice.' : deltaHedge === 'legs' ? 'Ici : couvert par les jambes.' : (Math.abs(model.netDelta) < 50 ? 'Ici : résidu faible.' : 'Ici : résidu directionnel à surveiller.'))} />
          <MetricCard label="Vega net"  value={fmtS(model.netVega) + ' ' + dxSym() + '/1%'} accent={Math.abs(model.netVega) < 60 ? 'var(--pos)' : 'var(--warn)'}
            hint="Sensibilité à la volatilité ($ pour +1 pt d'IV). Le cœur d'une dispersion : idéalement proche de 0 (on parie sur l'écart de corrélation, pas sur le niveau de vol)." />
          <MetricCard label="Θ /jour"   value={fmtS(model.netTheta) + ' ' + dxSym()} accent="var(--warn)"
            hint="Valeur temps perdue (négatif) ou gagnée chaque jour. Un débit de dispersion « brûle » du theta : si la dispersion attendue ne se réalise pas, le portage coûte." />
          <MetricCard label="Vega idx"  value={fmtS(model.idxVega) + ' ' + dxSym() + '/1%'} accent="var(--neg)"
            hint="Vega de la jambe indice (short straddle). Négatif car on est vendeur de volatilité sur l'indice." />
          <MetricCard label="Vega comp" value={fmtS(model.compVega) + ' ' + dxSym() + '/1%'} accent="var(--pos)"
            hint="Vega du panier de composants (long straddles). Positif car on est acheteur de volatilité sur les actions." />
          <MetricCard label="Prime nette" value={fmtMoney(model.netPremium)} accent="var(--accent)"
            hint={'Prime encaissée sur l\'indice moins prime payée sur les composants. ' + (model.netPremium >= 0 ? 'Ici : crédit net.' : 'Ici : débit net (coût d\'entrée de la dispersion).')} />
        </div>
      </section>

      {/* ── Simulateur interactif ── */}
      <section>
        <ScenarioSimulator key={listId} model={hModel} storageKey={'dx-risk-scen-' + listId} />
      </section>

      {/* ── Exposition par composant ── */}
      <section>
        <div style={{ marginBottom: 12 }}>
          <h2 style={{ font: 'var(--type-h2)', color: 'var(--text)', margin: 0 }}>Exposition par composant</h2>
          <p style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', margin: '4px 0 0' }}>Grecs ATM straddle par jambe · quantités {strategy ? 'réelles' : 'vega-neutres'}</p>
        </div>
        <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', overflow: 'hidden' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '150px 64px 104px 56px 92px 88px 44px 80px', gap: 0, padding: '10px 16px', borderBottom: '1px solid var(--border)', background: 'var(--bg-elevated)' }}>
            {['Action', 'Prix', 'IV / HV', 'Beta', 'Vega ' + dxSym() + '/1%', 'Theta/j', 'Lots', 'Prime'].map(h => (
              <div key={h} style={{ font: '600 9px/1 var(--font-mono)', color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>{h}</div>
            ))}
          </div>
          {model.perTicker.map((t, idx) => {
            const ivPos = t.hv == null || t.iv >= t.hv;
            const vega = t.greeks.vega * t.nContracts;
            const theta = t.greeks.theta * t.nContracts;
            const prem = t.greeks.premium * t.nContracts;
            return (
              <div key={t.ticker} style={{ display: 'grid', gridTemplateColumns: '150px 64px 104px 56px 92px 88px 44px 80px', gap: 0, padding: '10px 16px', borderBottom: idx < model.perTicker.length - 1 ? '1px solid var(--border-subtle)' : 'none', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <div style={{ width: 22, height: 22, borderRadius: 6, background: 'var(--bg-elevated)', border: '1px solid var(--border)', overflow: 'hidden', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <img src={`https://assets.parqet.com/logos/symbol/${t.ticker.split('.')[0]}`} alt="" style={{ width: 16, height: 16, objectFit: 'contain' }}
                      onError={e => { e.currentTarget.style.display = 'none'; }} />
                  </div>
                  <span style={{ font: '600 11px/1 var(--font-mono)', color: 'var(--text)' }}>{t.ticker}</span>
                </div>
                <span style={{ font: '600 11px/1 var(--font-mono)', color: 'var(--text-soft)' }}>{Math.round(window.DXMoney ? window.DXMoney.convert(t.price) : t.price)} {dxSym()}</span>
                <div>
                  <div style={{ font: '600 11px/1 var(--font-mono)', color: ivPos ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>
                    {t.iv.toFixed(1)}% <span style={{ color: 'var(--text-dim)', fontWeight: 400 }}>/ {t.hv != null ? t.hv.toFixed(1) + '%' : '—'}</span>
                  </div>
                  <div style={{ font: '9px/1 var(--font-sans)', color: ivPos ? 'var(--pos)' : 'var(--neg)', marginTop: 2 }}>{t.hv != null ? (ivPos ? '+' : '') + (t.iv - t.hv).toFixed(1) + ' pts' : ''}</div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={{ font: '600 11px/1 var(--font-mono)', color: t.beta == null ? 'var(--text-dim)' : Math.abs(t.beta - 1.1) < 0.3 ? 'var(--pos-bright)' : 'var(--warn)' }}>{t.beta != null ? t.beta.toFixed(2) : '—'}</span>
                  <GreekBar value={t.beta || 0} max={2.5} pos={t.beta <= 1.4} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={{ font: '600 11px/1 var(--font-mono)', color: 'var(--accent)' }}>{fmtS(vega)} {dxSym()}</span>
                  <GreekBar value={vega} max={maxVega} pos={vega > 0} />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={{ font: '600 11px/1 var(--font-mono)', color: theta >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>{fmtS(theta)} {dxSym()}</span>
                  <GreekBar value={theta} max={maxTheta} pos={theta > 0} />
                </div>
                <span style={{ font: '700 11px/1 var(--font-mono)', color: 'var(--accent)' }}>{t.nContracts}</span>
                <span style={{ font: '700 11px/1 var(--font-mono)', color: 'var(--text-soft)' }}>{fmtMoney(prem).replace(/\s[$€]$/, '')}</span>
              </div>
            );
          })}
        </div>
      </section>

      {/* ── Scénarios ── */}
      <section>
        <div style={{ marginBottom: 14 }}>
          <h2 style={{ font: 'var(--type-h2)', color: 'var(--text)', margin: 0 }}>Scénarios de marché</h2>
          <p style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', margin: '4px 0 0' }}>Cliquez pour filtrer l'attribution P&L ci-dessous</p>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
          {scenarios.map((s, i) => {
            const on = scenario === i;
            return (
              <button key={s.name} onClick={() => setScenario(i)} style={{
                textAlign: 'left', cursor: 'pointer', transition: 'all 0.15s',
                background: on ? 'var(--bg-elevated)' : 'var(--bg-card)',
                border: `1px solid ${on ? 'var(--border-strong)' : 'var(--border)'}`,
                borderRadius: 'var(--radius-lg)', padding: 16, boxShadow: on ? 'var(--shadow)' : 'none',
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ font: 'var(--type-title)', color: 'var(--text)' }}>{s.name}</span>
                  <RiskBadge level={s.risk} size="sm" />
                </div>
                <div style={{ font: '700 20px/1 var(--font-mono)', color: s.up ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>{fmtMoney(s.pnl)}</div>
                <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 6 }}>
                  {(s.params.spot > 0 ? '+' : '') + s.params.spot}% en {s.params.days} j · IV idx {s.params.dIVidx >= 0 ? '+' : ''}{s.params.dIVidx} · IV titres {s.params.dIVcomp >= 0 ? '+' : ''}{s.params.dIVcomp} · ρ {s.params.rho}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* ── Courbes de sensibilité ── */}
      <section>
        <div style={{ marginBottom: 16 }}>
          <h2 style={{ font: 'var(--type-h2)', color: 'var(--text)', margin: 0 }}>Analyse de sensibilité</h2>
          <p style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', margin: '4px 0 0' }}>P&L estimé sous chaque type de choc, isolé (mêmes formules que le simulateur)</p>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
          <SensChart title="P&L jambe indice (short straddle)" subtitle={`À l'échéance : prime gardée si l'indice finit au strike, rendue au-delà de ±${model.beIdx.toFixed(1)} %`} bars={charts.spotBars} diverging />
          <SensChart title="P&L total par mouvement de l'indice" subtitle={`Toutes jambes, à l'échéance, si les titres réalisent leur volatilité implicite à ρ ${model.rhoBase.toFixed(2)}`} bars={charts.netSpot} diverging />
          {charts.rhoBars
            ? <SensChart title="P&L espéré selon la corrélation réalisée de l'indice" subtitle={`À l'échéance, si chaque titre réalise sa volatilité implicite · nul à la corrélation implicite (${model.rhoImpl.toFixed(2)})`} bars={charts.rhoBars} diverging />
            : <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 16, font: 'var(--type-body-sm)', color: 'var(--text-muted)' }}>P&L espéré par corrélation : indisponible, la corrélation implicite de {model.indexSym} n'est pas mesurable (pas d'options accessibles sur ses composants).</div>}
          <SensChart title="P&L par choc de vol indice" subtitle="Variation de l'IV indice (short straddle → baisse d'IV = gain)" bars={charts.ivIdxBars} diverging />
          <SensChart title="P&L par choc de vol composants" subtitle="Variation de l'IV des composants (jambes long), en points" bars={charts.ivCompBars} diverging />
          <SensChart title="Sensibilité IV par composant" subtitle="Gain si l'IV de ce composant monte de +10 pts" bars={charts.compMov} diverging />
        </div>
        <div style={{ marginTop: 14 }}>
          <SensChart title={`Attribution · ${selScen.name}`} subtitle="Décomposition du P&L par jambe sous le scénario sélectionné" bars={charts.selloff} diverging />
        </div>
      </section>

      {/* ── Attribution du P&L ── */}
      <section>
        <div style={{ marginBottom: 14 }}>
          <h2 style={{ font: 'var(--type-h2)', color: 'var(--text)', margin: 0 }}>Attribution du P&L</h2>
          <p style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', margin: '4px 0 0' }}>
            Sous : <strong style={{ color: selScen.up ? 'var(--pos)' : 'var(--neg)' }}>{selScen.name}</strong> · total <strong style={{ color: selScen.up ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>{fmtMoney(selScen.pnl)}</strong>
          </p>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: 16 }}>
          <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18 }}>
            <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 14 }}>Par jambe</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {pnlByName.map(r => <AttribRow key={r.t} label={r.t} pnl={r.pnl} max={maxByName} logo={!r.t.includes('short') && !r.t.includes('Couverture') ? r.t : null} />)}
            </div>
          </div>
          <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18 }}>
            <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 14 }}>Par secteur</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {pnlBySector.map(r => <AttribRow key={r.s} label={r.s} pnl={r.pnl} max={maxBySec} />)}
            </div>
          </div>
        </div>
      </section>

      {/* ── Alertes ── */}
      <section>
        <h2 style={{ font: 'var(--type-h2)', color: 'var(--text)', margin: '0 0 12px' }}>Alertes</h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 10 }}>
          {warnings.map((w, i) => <WarningPanel key={i} tone={w.tone} title={w.title}>{w.msg}</WarningPanel>)}
        </div>
      </section>

      {(() => {
        const r = scenarioPnL(hModel, scenarios[0].params), idx = r.idxPnL + r.vegaIdxPnL, comp = r.dispPnL + r.vegaCompPnL;
        return (
          <WarningPanel tone={r.total < 0 ? 'neg' : 'warn'} title="Le risque principal : un sell-off corrélé">
            L'indice perd 6 % en {scenarios[0].params.days} jours, sa volatilité s'envole et les actions tombent ensemble. Vos straddles achetés {comp >= 0 ? 'gagnent' : 'perdent'} <strong>{fmtMoney(comp)}</strong>, la jambe indice vendue {idx >= 0 ? 'gagne' : 'perd'} <strong>{fmtMoney(idx)}</strong>{r.deltaPnL ? <>, la couverture {fmtMoney(r.deltaPnL)}</> : null} : au total <strong style={{ color: r.total >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>{fmtMoney(r.total)}</strong>. Un krach plus violent ou une IV d'indice qui monte plus que celle des titres creuse la perte : testez-le dans le simulateur.
          </WarningPanel>
        );
      })()}

    </div>
  );
}

window.RiskLab = RiskLab;
// Moteur + affichage, réutilisés par Construction, l'auto-chercheur et la checklist. Seuils partagés
// par tous les écrans : |vega net| < VEGA_NEUTRAL → quasi-neutre ✓ · > VEGA_ALERT → alerte.
window.DXRisk = { ...window.DXRiskEngine, loadModel, fmtMoney, VEGA_NEUTRAL: 60, VEGA_ALERT: 250 };
