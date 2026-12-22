/* ─── Construction : répartition des contrats (sizing de la position) ───
   Module indépendant. À partir d'une liste (composants choisis), il calcule
   le nombre de contrats par jambe d'une dispersion : SHORT straddle indice +
   LONG straddles composants, dimensionnée vega-neutre. Sauvegarde la
   stratégie que le Risk Lab analyse ensuite (clé localStorage dx-strategy-<id>).
   Les grecs sont calculés localement (mêmes formules que le Risk Lab via
   window.DXRisk) → fonctionne hors-ligne, sur de vrais prix/IV, sans aléatoire.
   ───────────────────────────────────────────────────────────────────────── */
// Persiste la stratégie de la liste : via DXApi (write-through cloud si connecté,
// voir js/api.js + src/cloud.js), avec repli localStorage direct si l'API n'est
// pas encore chargée.
function persistStrategy(listId, s) {
  if (window.DXApi && DXApi.saveStrategy) return DXApi.saveStrategy(listId, s);
  try { localStorage.setItem('dx-strategy-' + listId, JSON.stringify(s)); } catch {}
}
// Cache SESSION des données marché/grecs de base, par liste : évite de tout
// refetcher en re-entrant tant que (liste, indice, durée, composants) n'ont pas
// changé. Recalcul si la signature change ou après 15 min (fraîcheur marché).
const _constrCache = {};
const CONSTR_TTL = 15 * 60 * 1000;

function Construction({ listId: listIdParam, onNav, mode, lists, moduleCtx, onModuleCtx, embedded, indexOverride, durationOverride, onSaved, addToast, sizingOverride }) {
  const _fx = window.useCurrency ? window.useCurrency() : null;   // re-render au changement de devise
  const { MetricCard, WarningPanel, BeginnerExplanationBox } = window.DispersionXDesignSystem_cb86be;
  const CONTRACT  = (window.DXRisk && window.DXRisk.CONTRACT) || 100;
  // Formatage monétaire LOCAL. Il empruntait celui du Risk Lab, avec un repli qui
  // ne convertissait pas et écrivait « $ » en dur : si ce module n'était pas encore
  // chargé, la prime s'affichait en dollars bruts au milieu de valeurs en euros.
  // Aucune raison de dépendre d'un autre écran pour formater un montant.
  const fmtMoney  = n => {
    const M = window.DXMoney;
    const v = M ? M.convert(n) : n;
    return Math.round(v).toLocaleString('fr-FR') + ' ' + (M ? M.symbol() : '$');
  };
  const fmtNot    = v => { const c = window.DXMoney ? window.DXMoney.convert(v) : v; const y = window.DXMoney ? window.DXMoney.symbol() : '$'; return Math.abs(c) >= 1e6 ? (c / 1e6).toFixed(2) + ' M' + y : Math.round(c / 1000) + ' k' + y; };
  const fmtS      = n => { const v = window.DXMoney ? window.DXMoney.convert(n) : n; return (v >= 0 ? '+' : '−') + Math.abs(Math.round(v)); };
  const dxSym     = () => window.DXMoney ? window.DXMoney.symbol() : '$';
  const dxN       = n => Math.round(window.DXMoney ? window.DXMoney.convert(n) : n);   // magnitude convertie
  const fmtQty    = q => { const a = Math.abs(q); return a >= 0.01 ? a.toFixed(2) : a.toFixed(3); };

  const listId  = listIdParam || moduleCtx?.listId || null;
  const ctx     = moduleCtx || {};
  const hasCtx  = !!listId;
  // `listId` privilégie le PARAMÈTRE, donc l'indice doit venir de la MÊME liste.
  // Il était lu sur le contexte, qui peut encore décrire la liste précédente :
  // on analysait alors le nouveau panier contre l'ancien indice (jambe indice,
  // poids et ρ implicite faux). On ne retient le contexte que s'il parle bien de
  // cette liste-ci.
  const listMeta = (lists || []).find(l => String(l.id) === String(listId));
  const ctxIsThisList = ctx.listId != null && String(ctx.listId) === String(listId);
  const indexSym = indexOverride || listMeta?.index_symbol
    || (ctxIsThisList ? (ctx.listIndex || ctx.index) : null) || 'SPX';

  const [loading,  setLoading]  = React.useState(true);
  const [base,     setBase]     = React.useState(null);
  const [problem,  setProblem]  = React.useState(null);   // 'empty' (liste vide) | 'market' (cours indisponibles)
  const [attempt,  setAttempt]  = React.useState(0);
  const [nIndex,   setNIndex]   = React.useState(1);
  /* Structure choisie POUR CETTE LISTE, mémorisée. La consigne venue du playbook
     Régime (« Construire en theta-flat ») n'existait que le temps de la navigation :
     un aller-retour par le menu la perdait et on retombait en vega-neutre sans
     rien dire, alors que la stratégie n'était simplement pas encore enregistrée.
     Priorité : consigne explicite > dernier choix pour cette liste > structure de
     la stratégie enregistrée > défaut. */
  const SIZINGS = ['vega_neutral', 'gamma_flat', 'theta_flat', 'premium_neutral', 'equal_weight'];
  const sizingKey = id => 'dx-sizing-' + id;
  const rememberedSizing = React.useMemo(() => {
    if (!listId) return null;
    try { const v = localStorage.getItem(sizingKey(listId)); return SIZINGS.includes(v) ? v : null; } catch { return null; }
  }, [listId]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [sizing, setSizing] = React.useState(
    SIZINGS.includes(sizingOverride) ? sizingOverride : (rememberedSizing || 'vega_neutral'));
  // Une liste change → reprendre SA structure, pas celle de la liste précédente.
  React.useEffect(() => {
    if (SIZINGS.includes(sizingOverride)) setSizing(sizingOverride);
    else if (rememberedSizing) setSizing(rememberedSizing);
  }, [listId, sizingOverride, rememberedSizing]);   // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => {
    if (listId) { try { localStorage.setItem(sizingKey(listId), sizing); } catch {} }
  }, [listId, sizing]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [weightBasis, setWeightBasis] = React.useState('capped');  // capped (défaut) | index (w_i) | variance (w_i²) | equal
  // Échéances proposées : les 4 dates réelles (les plus proches de 15/30/45/60 j)
  // COTÉES PAR TOUS les sous-jacents du panier — calculées une fois au chargement
  // (voir l'effet plus bas). Repli calendaire (vendredis) tant que la chaîne
  // n'a pas répondu ou en cas d'indisponibilité. On stocke la DATE (expiry) ;
  // duration = DTE jusqu'à elle → tout le site suit cette date unique.
  const TARGETS = [15, 30, 45, 60];
  const calendarOpts = React.useMemo(() => (window.DXExpiry ? window.DXExpiry.expiriesFor(TARGETS) : []), []);
  const [expiryOpts, setExpiryOpts] = React.useState(calendarOpts);
  const [expiryCommon, setExpiryCommon] = React.useState(false);   // true = options cotées par TOUS (chaîne réelle)
  const nearestOpt = (days, opts) => (opts || expiryOpts).reduce((best, o) => (!best || Math.abs(o.dte - days) < Math.abs(best.dte - days) ? o : best), null);
  const initOpt = nearestOpt(durationOverride || 30, calendarOpts);
  const [duration, setDuration] = React.useState(initOpt ? initOpt.dte : (durationOverride || 30));
  const [expiry,   setExpiry]   = React.useState(initOpt ? initOpt.date : null);
  const [deltaHedge, setDeltaHedge] = React.useState('none');      // none | index | legs
  // Qualité d'exécution : fraction du spread bid/ask réellement payée. 1 = on traverse (ordre au
  // marché) — l'hypothèse de nos backtests, donc la BORNE HAUTE du coût. C'est le seul levier de
  // coût qu'un particulier contrôle, et la littérature le désigne comme l'endroit où vit l'edge.
  const [fill, setFill] = React.useState(1);
  const [anchor, setAnchor] = React.useState(null);                // ancre de l'INDICE : { rho_impl, terms } (DXStore)
  const [savedTick, setSavedTick] = React.useState(0);
  const [importMsg, setImportMsg] = React.useState(null);
  const [shareOpen, setShareOpen] = React.useState(false);
  const [ibkrOpen, setIbkrOpen] = React.useState(false);   // export IBKR (What-If) — Pro
  const [expiryChecking, setExpiryChecking] = React.useState(false);   // calcul des échéances communes en cours
  // Partage de la construction = partage de sa liste (cloud uniquement).
  const canShare = !!(window.DXCloud && window.DXCloud.enabled) && !!listId;
  const isProUser = !!(window.DXCloud && window.DXCloud.pro);   // partage réservé à Pro
  const shareList = listId ? { id: listId, name: (lists || []).find(l => l.id === listId)?.name || (moduleCtx && moduleCtx.listName) || 'la construction' } : null;

  function pickExpiry(o) { if (!o) return; setExpiry(o.date); setDuration(Math.max(1, o.dte)); }

  // Préremplir depuis une stratégie déjà construite pour cette liste
  React.useEffect(() => {
    if (!listId) return;
    try {
      const raw = localStorage.getItem('dx-strategy-' + listId);
      if (raw) {
        const s = JSON.parse(raw);
        if (s) {
          setNIndex(s.nIndex || 1);
          // Une structure imposée à l'arrivée (playbook Régime → « Construire en
          // theta-flat ») est une CONSIGNE : elle doit primer sur la structure
          // d'une construction antérieure, sinon on retombait silencieusement en
          // vega-neutre. Même règle que `durationOverride` juste en dessous.
          if (!sizingOverride && !rememberedSizing) setSizing(s.sizingMethod || 'vega_neutral');
          if (s.weightBasis) setWeightBasis(s.weightBasis);
          if (s.deltaHedge) setDeltaHedge(s.deltaHedge);
          if (!durationOverride) {
            // Reprendre l'échéance réelle si encore dans le futur, sinon défaut
            const dte = s.expiry && window.DXExpiry ? window.DXExpiry.dteTo(s.expiry) : null;
            if (dte != null && dte > 0) { setExpiry(s.expiry); setDuration(dte); }
            else pickExpiry(nearestOpt(s.duration || 30));
          }
        }
      }
    } catch {}
  }, [listId]);

  React.useEffect(() => { if (durationOverride) pickExpiry(nearestOpt(durationOverride)); }, [durationOverride]);

  // Synchronise la barre de contexte (haut de page) avec la liste RÉELLEMENT
  // ouverte : arrivée depuis Opportunités avec un nouveau listId, ou liste
  // renommée ailleurs → le sélecteur affiche la bonne liste et son nom courant.
  React.useEffect(() => {
    if (embedded || !onModuleCtx || !listId) return;
    const l = (lists || []).find(x => x.id === listId);
    if (!l) return;   // liste pas encore chargée → on retentera au prochain lists
    if (moduleCtx?.listId !== listId || moduleCtx?.listName !== l.name) {
      onModuleCtx({ listId, listName: l.name, listIndex: l.index_symbol || 'SPX', index: l.index_symbol || 'SPX', ticker: null });
    }
  }, [listId, lists, embedded]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Charger données marché + grecs locaux (recalcul si durée change)
  React.useEffect(() => {
    if (!hasCtx) return;
    let cancelled = false; setLoading(true); setProblem(null);
    const stop = (why) => { if (!cancelled) { setBase(null); setProblem(why); setLoading(false); } };
    (async () => {
      const sg = window.DXRisk && window.DXRisk.straddleGreeks;
      if (!sg) return stop('market');
      let tickers = []; const weightMap = {}; let listIdx = null;
      try {
        const list = await DXApi.getList(listId);
        const items = list?.items || [];
        tickers = items.map(i => i.ticker).filter(Boolean);
        items.forEach(i => { if (i.ticker) weightMap[i.ticker] = i.weight ?? null; });
        listIdx = list?.index_symbol || null;
      } catch {}
      if (!tickers.length) return stop('empty');
      // Source AUTORITAIRE de l'indice : la liste qu'on vient de charger. Les props
      // (`lists`) peuvent ne pas encore contenir une liste tout juste créée, et le
      // contexte peut retarder — composants et indice viennent ainsi du même objet.
      const idxSym = indexOverride || listIdx || indexSym;

      // Cache : signature basée sur la liste RÉELLE (composants + poids) + indice
      // + durée. Si identique et fraîche (< 15 min), on réutilise → on saute le
      // fetch COÛTEUX (prix, market caps, vol). La liste (léger) est déjà chargée.
      const _sig = listId + '|' + idxSym + '|' + duration + '|' + tickers.map(t => t + ':' + (weightMap[t] ?? '')).join(',');
      const _cached = _constrCache[listId];
      if (_cached && _cached.sig === _sig && Date.now() - _cached.at < CONSTR_TTL) {
        if (!cancelled) { setBase(_cached.base); setLoading(false); }
        return;
      }

      // Prix négociable de l'indice = ETF proxy (QQQ, SPY…), pas le niveau
      // d'indice synthétique : primes, notionnels et hedge collent au broker.
      const sn = await DXApi.getSnapshot(idxSym).catch(() => null);
      const tr = sn && window.DXProxy ? window.DXProxy.tradableIndex(sn, idxSym) : sn;
      const indexPrice = tr?.price ?? null, indexEtf = tr?.etf || idxSym, indexIV = sn?.iv_est ?? null;
      // Sans cours ni IV d'indice, aucun dimensionnement : 600 $ et 18 % de repli donnaient un nombre de
      // contrats d'apparence normale, et faux.
      if (!(indexPrice > 0) || !(indexIV > 0)) return stop('market');
      // Spread bid/ask réel du straddle ATM de l'ETF proxy — la jambe BON MARCHÉ de la
      // dispersion. Sert au panneau « Coût réel ». null si non coté → repli sur la table.
      const indexSpreadPct = sn.atm_spread_pct ?? null;

      // Prix + capitalisations boursières + volatilités réelles (en parallèle).
      const quoteMap = {}, mcapMap = {}, volLive = {};
      const [quotes, mcaps, volBatch, impl] = await Promise.all([
        DXApi.batchQuotes(tickers).catch(() => null),
        DXApi.getMarketCaps(tickers).catch(() => null),
        DXApi.getBatchVol(tickers, idxSym).catch(() => null),
        // IV d'option RÉELLE par composant (même source que le reprix du suivi & le score).
        // Sert d'IV d'entrée → le mark-to-market compare enfin réel↔réel, plus proxy-HV↔réel.
        (DXApi.impliedCorrelation ? DXApi.impliedCorrelation(idxSym, tickers, null, duration).catch(() => null) : Promise.resolve(null)),
        window.DXStore ? window.DXStore.loadIndex(idxSym).catch(() => null) : null,
      ]);
      (quotes || []).forEach(r => { if (r?.ticker) quoteMap[r.ticker] = r; });
      (mcaps || []).forEach(r => { if (r?.ticker && r.mcap != null && r.mcap > 0) mcapMap[r.ticker] = r.mcap; });
      (volBatch?.results || []).forEach(r => { if (r?.ticker && !r.error) volLive[r.ticker] = r; });
      // Vraie IV d'option par nom (repli sur le proxy HV si absente — non-cassant).
      const realIvMap = {};
      if (impl && Array.isArray(impl.per_name)) impl.per_name.forEach(p => { if (p && p.ticker && p.iv > 0) realIvMap[p.ticker] = p.iv; });

      // Composition réelle de l'indice : secteur, et poids quand la capitalisation manque (Europe).
      const comps = new Map(((window.DXStore && window.DXStore.getIndexData(idxSym)?.components) || []).map(c => [c.ticker, c]));

      const idxG = sg(indexPrice, indexIV, duration);
      const excluded = [];
      const perTicker = tickers.map(t => {
        const live = volLive[t] || {}, q = quoteMap[t] || {}, comp = comps.get(t) || {};
        const price = parseFloat(q.price) || null;
        // IV = vraie IV d'option à l'échéance choisie (comme le suivi/le score), sinon celle à 30 j.
        const iv = realIvMap[t] ?? live.iv_est ?? null;
        if (!(price > 0) || !(iv > 0)) { excluded.push(t); return null; }
        // spread_pct = spread bid/ask RÉEL du straddle ATM (% du mid), mesuré sur les options cotées
        // à ~30 j. null sans mesure récente en séance → le panneau de coût se replie sur DXCostComp.
        return { ticker: t, price, priceLocal: parseFloat(q.price_local) || null, currency: q.currency || 'USD',
          iv, ivEst: realIvMap[t] == null && live.iv_src === 'hv_estimate', hv: live.hv30 ?? null, beta: live.beta ?? null,
          mcap: mcapMap[t] ?? null, sector: comp.sector || 'Autre', weight: weightMap[t] ?? comp.weight ?? null, g: sg(price, iv, duration), spreadPct: live.spread_pct ?? null };
      }).filter(Boolean);
      if (!perTicker.length) return stop('market');
      // La clé reste `indexSym` : c'est sous ce nom que le reste du module lit
      // l'indice de la base (`base.indexSym`).
      if (!cancelled) { const _b = { indexSym: idxSym, indexEtf, indexPrice, indexIV, indexSpreadPct, idxG, perTicker, excluded }; _constrCache[listId] = { sig: _sig, base: _b, at: Date.now() }; setBase(_b); setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [listId, indexSym, duration, attempt]);

  // Dimensionnement : chaque jambe reçoit une part du vega indice selon la
  // base de pondération choisie, puis on convertit cette cible de vega en
  // nombre de contrats entiers.
  // Mesure de taille (priorité) : capitalisation boursière réelle (cap-weighted,
  // valable pour tout ticker) → sinon poids réel de l'indice → sinon estimé par
  // la plus petite taille connue du panier. L'action participe toujours, jamais
  // de valeur aléatoire.
  const sized = React.useMemo(() => {
    if (!base) return null;
    const haveMcap = base.perTicker.some(t => t.mcap > 0);
    // sizeOf renvoie une mesure de taille homogène (cap si dispo, sinon poids idx)
    const sizeRaw = base.perTicker.map(t => haveMcap ? (t.mcap > 0 ? t.mcap : null)
                                                     : (t.weight != null && t.weight > 0 ? t.weight : null));
    const known   = sizeRaw.filter(s => s != null && s > 0);
    const estS    = known.length ? Math.min(...known) : 1;     // titre hors base ≈ plus petit connu
    const resolveW = sizeRaw.map(s => ({ w: (s != null && s > 0) ? s : estS, est: !(s != null && s > 0) }));
    const sumLin   = resolveW.reduce((a, r) => a + r.w, 0) || 1;  // pour le poids % affiché (linéaire)
    // Pondération « Capée » : capitalisation plafonnée à 20 % du vega total
    // par jambe (comme un indice capped) — l'excédent des méga-caps est
    // redistribué proportionnellement aux autres. Évite qu'une dispersion
    // devienne un pari sur 2-3 titres. Si N ≤ 5, le plafond devient 1/N
    // (équipondération, seule répartition possible).
    function capWeights(wNorm, cap) {
      let out = wNorm.slice();
      for (let iter = 0; iter < 20; iter++) {
        const over = out.map(x => x > cap + 1e-9);
        const excess = out.reduce((s, x, i) => s + (over[i] ? x - cap : 0), 0);
        if (excess < 1e-9) break;
        const freeSum = out.reduce((s, x, i) => s + (over[i] ? 0 : x), 0);
        if (freeSum <= 0) break;
        out = out.map((x, i) => (over[i] ? cap : x + excess * (x / freeSum)));
      }
      return out;
    }
    let wNormArr;
    if (weightBasis === 'capped') {
      const lin = resolveW.map(r => r.w);
      const s = lin.reduce((a, b) => a + b, 0) || 1;
      wNormArr = capWeights(lin.map(x => x / s), Math.max(0.20, 1 / lin.length));
    } else {
      const rawW = resolveW.map(r => {
        if (weightBasis === 'equal') return 1;
        return weightBasis === 'variance' ? r.w * r.w : r.w;
      });
      const sumW = rawW.reduce((a, b) => a + b, 0) || 1;
      wNormArr = rawW.map(x => x / sumW);
    }
    const targetVega = base.idxG.vega * nIndex;          // magnitude vega (idxVega, coût — toujours)
    // Structure choisie = quel grec on neutralise (BNP « risk-flat » + GS premium-neutral) :
    //   vega-neutre : Σ vega = vega indice · gamma-flat : Σ gamma = gamma indice ·
    //   theta-flat : Σ theta = theta indice · premium-neutral : Σ prime = prime indice.
    //   equal_weight : 1 lot/jambe (aucune neutralisation). Répartition par poids identique.
    const GKEY = { vega_neutral: 'vega', gamma_flat: 'gammaK', theta_flat: 'theta', premium_neutral: 'premium' }[sizing] || null;
    const targetG = GKEY ? base.idxG[GKEY] * nIndex : 0;
    const comps = base.perTicker.map((t, i) => {
      const wNorm = wNormArr[i];
      const gi = GKEY ? t.g[GKEY] : 0;
      const n = (GKEY && gi && Math.abs(gi) > 1e-12)
        ? Math.max(1, Math.round(Math.abs(targetG * wNorm / gi)))
        : 1;
      return {
        ...t, weightUsed: resolveW[i].w / sumLin * 100, weightEst: resolveW[i].est, share: wNorm * 100,
        nContracts: n, vega: t.g.vega * n, theta: t.g.theta * n, premium: t.g.premium * n,
        delta: t.g.delta1pct * n, gamma: t.g.gammaK * n, notional: t.price * CONTRACT * n,
        // Couverture par jambe : actions du sous-jacent à trader pour annuler
        // le delta de ce straddle (long straddle → delta positif → vendre).
        hedgeShares: -(t.g.deltaSh * CONTRACT * n),
        hedgeNotional: Math.abs(t.g.deltaSh * CONTRACT * n) * t.price,
      };
    });
    const compVega  = comps.reduce((s, c) => s + c.vega, 0);
    const compTheta = comps.reduce((s, c) => s + c.theta, 0);
    const compGamma = comps.reduce((s, c) => s + c.gamma, 0);
    const compPrem  = comps.reduce((s, c) => s + c.premium, 0);
    const compDelta = comps.reduce((s, c) => s + c.delta, 0);
    const idxVega      = base.idxG.vega * nIndex;         // magnitude (jambe short)
    const idxThetaGain = -base.idxG.theta * nIndex;       // short → theta positif
    const idxGamma     = base.idxG.gammaK * nIndex;       // convexité de la jambe indice (short)
    const idxPrem      = base.idxG.premium * nIndex;
    const idxDelta     = -base.idxG.delta1pct * nIndex;   // short → delta opposé
    const netDelta     = compDelta + idxDelta;
    // Couverture : $ delta par contrat de future indice (≈ sous-jacent) pour +1%
    const idxUnitDelta = base.indexPrice * 0.01 * CONTRACT;
    const hedgeUnits   = idxUnitDelta ? -netDelta / idxUnitDelta : 0;  // contrats future indice à trader
    // Couverture par jambe : la jambe indice se neutralise avec son propre future
    const idxLegHedgeUnits  = idxUnitDelta ? -idxDelta / idxUnitDelta : 0;
    const legsHedgeNotional = comps.reduce((s, c) => s + c.hedgeNotional, 0)
      + Math.abs(idxLegHedgeUnits) * base.indexPrice * CONTRACT;
    return {
      comps, compVega, compTheta, compPrem, compDelta,
      idxVega, idxThetaGain, idxPrem, idxDelta, netDelta,
      idxUnitDelta, hedgeUnits, idxLegHedgeUnits, legsHedgeNotional,
      indexHedgeNotional: Math.abs(hedgeUnits) * base.indexPrice * CONTRACT,
      nEstimated: comps.filter(c => c.weightEst).length,
      weightSource: base.perTicker.some(t => t.mcap > 0) ? 'cap' : 'idx',
      // Concentration : part du vega composants portée par la plus grosse jambe
      topComp: comps.reduce((a, c) => (c.vega > (a ? a.vega : -1) ? c : a), null),
      topVegaShare: compVega > 0 ? Math.max(...comps.map(c => c.vega)) / compVega : 0,
      netVega: compVega - idxVega,
      netTheta: compTheta + idxThetaGain,
      // Gamma net $ : long composants (+convexité) − short indice (−convexité).
      compGamma, idxGamma, netGamma: compGamma - idxGamma,
      netPremium: idxPrem - compPrem,
      // Exposés pour rejouer le dimensionnement à d'autres tailles sans le dupliquer
      // (cf. `fit` : quelle taille rend la structure réellement atteignable).
      wNormArr, GKEY,
      idxNotional: base.indexPrice * CONTRACT * nIndex,
      compNotional: comps.reduce((s, c) => s + c.notional, 0),
      totalLots: comps.reduce((s, c) => s + c.nContracts, 0),
    };
  }, [base, nIndex, sizing, weightBasis]);

  /* ── ATTEIGNABILITÉ DE LA STRUCTURE À CETTE TAILLE ─────────────────────────
     On n'achète pas 0,34 contrat. Le nombre de lots d'une jambe vaut
     `max(1, round(cible × poids / grec))` : quand la cible par composant pèse
     moins d'un contrat, l'arrondi tombe à 0 et le PLANCHER force 1 lot — on
     achète alors plusieurs fois trop de chaque jambe et le grec censé être
     neutralisé ne l'est pas du tout.

     Mesuré sur un cas type (indice 7 507 $, composant 2 235 $, 10 noms) : à
     1 contrat indice la prime nette vaut −14 846 $ au lieu de ≈ 0. Le plancher
     mord aussi sur vega (×3,3 de trop) et theta (×6,7) — ce n'est pas propre au
     premium-neutral, c'est juste là qu'on le voit puisque c'est la grandeur
     affichée.

     Pire, ce n'est PAS monotone : 3 contrats tombent juste, 4 et 5 non, 12 de
     nouveau. Ajouter des jambes au hasard ne converge pas — d'où une recherche à
     tâtons côté utilisateur. On balaie donc les tailles et on désigne celle qui
     neutralise vraiment, au lieu de le laisser deviner.

     On ne touche PAS au dimensionnement : le plancher à 1 lot existe pour ne
     jamais faire disparaître silencieusement un composant du panier. */
  const fit = React.useMemo(() => {
    if (!sized || !sized.GKEY || !base) return null;
    const { GKEY, wNormArr } = sized;
    const gIdx = base.idxG[GKEY];
    if (!gIdx || !isFinite(gIdx)) return null;

    // Rejoue EXACTEMENT la formule du dimensionnement pour une taille donnée.
    const netAt = (ni) => {
      const target = gIdx * ni;
      let comp = 0;
      base.perTicker.forEach((t, i) => {
        const gi = t.g[GKEY];
        const n = (gi && Math.abs(gi) > 1e-12)
          ? Math.max(1, Math.round(Math.abs(target * wNormArr[i] / gi)))
          : 1;
        comp += gi * n;
      });
      // Mêmes conventions de signe que le sizing : la prime s'inverse (on encaisse
      // l'indice, on paie les composants), les autres grecs se soustraient.
      return GKEY === 'premium' ? (gIdx * ni) - comp : comp - (gIdx * ni);
    };

    const ref = Math.abs(gIdx * nIndex) || 1;
    const cur = netAt(nIndex);
    const curPct = Math.abs(cur) / ref;

    let best = null;
    for (let ni = 1; ni <= 24; ni++) {
      const pct = Math.abs(netAt(ni)) / (Math.abs(gIdx * ni) || 1);
      if (!best || pct < best.pct) best = { ni, pct, net: netAt(ni) };
    }
    // Ne rien proposer si la taille courante est déjà bonne, ou si aucune ne l'est.
    const bon = 0.10;   // résidu < 10 % de la cible = structure tenue
    return {
      curNet: cur, curPct,
      ok: curPct <= bon,
      suggestion: (curPct > bon && best && best.pct <= bon && best.ni !== nIndex) ? best : null,
    };
  }, [sized, base, nIndex]);

  // ── ρ implicite de l'INDICE (DXStore) : le chiffre du Dashboard, du score et du Correlation Lab. Sert
  //    au seuil de rentabilité plus bas. Calculée jusqu'ici sur les seuls titres du panier, elle donnait un
  //    second « prix de marché » de la corrélation, différent de celui de tous les autres écrans.
  React.useEffect(() => {
    const S = window.DXStore;
    setAnchor(null);
    if (!base || !S || !S.getAnchor) return;
    let cancelled = false;
    const D = [14, 30, 45, 60, 90].reduce((b, x) => (Math.abs(x - duration) < Math.abs(b - duration) ? x : b));
    S.resolveRhoImpl(base.indexSym, D).then(r => { if (!cancelled && r != null) setAnchor(S.getAnchor(base.indexSym, D)); }).catch(() => {});
    return () => { cancelled = true; };
  }, [base, duration]);
  const implRho = anchor ? anchor.rho_impl : null;

  // ── COÛT RÉEL D'EXÉCUTION (brique 3) ────────────────────────────────────────
  // Le chiffre décisif de toute la recherche : la dispersion est structurellement LONGUE la jambe
  // chère (composants, spread médian ~11,8 % du straddle ATM à 30 j) et COURTE la jambe bon marché
  // (SPY ~0,6 %) — ~19× d'asymétrie sur ce qu'on trade. Mesuré sur vrais spreads ThetaData
  // 2022-2026, krachs inclus (backtest/NETCOST_REPORT.md). On le rend visible AVANT le trade.
  //
  // Source du spread, par ordre de préférence :
  //   1. RÉEL — mesuré en pleine séance depuis moins d'une semaine (base.perTicker[].spreadPct,
  //      ~30 j) ; jamais une cotation de clôture, 2 à 3 fois plus large
  //   2. Historique — window.DXCostComp (médiane 2022-2026) sans mesure récente en séance
  //   3. Rien — la jambe est marquée non chiffrable et le total n'est PAS affiché (jamais de
  //      coût sous-estimé : l'utilisateur en tirerait la conclusion inverse de la bonne).
  const costModel = React.useMemo(() => {
    if (!base || !sized || !window.DXCost) return null;
    const { legCost, basketCost, rhoBreakeven } = window.DXCost;
    const TAB = window.DXCostComp || {};
    // La table porte les tenors [30,60,90] ; le spread live est mesuré à ~30 j quel que soit le
    // DTE choisi. On corrige donc le live par la déformation MESURÉE du spread avec l'échéance
    // (sp[tenor]/sp[30]) : sans ça, un trade à 60 j verrait son coût surestimé de ~30 %.
    const ti = duration <= 45 ? 0 : duration <= 75 ? 1 : 2;
    const tenorLabel = [30, 60, 90][ti];
    const spreadOf = (ticker, live) => {
      const tab = TAB[ticker];
      if (live != null && live > 0) {
        const scale = (tab && tab.sp[0] > 0) ? tab.sp[ti] / tab.sp[0] : 1;
        return { sp: live * scale, src: 'live' };
      }
      if (tab && tab.sp[ti] > 0) return { sp: tab.sp[ti], src: 'hist' };
      return { sp: null, src: null };
    };

    const legs = sized.comps.map(c => {
      const { sp, src } = spreadOf(c.ticker, c.spreadPct);
      return { ticker: c.ticker, sp, src, cost: legCost({ spreadPct: sp, straddlePremium: c.g.premium, contracts: c.nContracts, fill }) };
    });
    const idxSpread = spreadOf(base.indexEtf || base.indexSym, base.indexSpreadPct);
    const idxCost = legCost({ spreadPct: idxSpread.sp, straddlePremium: base.idxG.premium, contracts: nIndex, fill });
    if (idxCost == null || legs.some(l => l.cost == null)) {
      return { unpriced: legs.filter(l => l.cost == null).map(l => l.ticker).concat(idxCost == null ? [base.indexEtf || base.indexSym] : []) };
    }

    const bc = basketCost({ compLegs: legs, indexCost: idxCost, vegaIndex: sized.idxVega });
    if (!bc) return null;

    // ── Coût d'exécution de la COUVERTURE Δ (spread des actions/future) ──
    // Petit vs les options, mais réel : on franchit aussi le bid/ask sur l'ETF (mode indice)
    // ou les actions (mode par jambe) de couverture. Spread equity ≈ 4 bps aller-retour sur
    // sous-jacents liquides — estimation honnête, faute de flux equity live. 0 si pas de couverture.
    const HEDGE_SPREAD = 0.0004;
    const hedgeNotional = deltaHedge === 'index' ? (sized.indexHedgeNotional || 0)
                        : deltaHedge === 'legs'  ? (sized.legsHedgeNotional || 0) : 0;
    const hedgeCost = Number((hedgeNotional * HEDGE_SPREAD).toFixed(1));
    const totalAll = Number((bc.total + hedgeCost).toFixed(1));

    // Seuil de rentabilité : jusqu'où la corrélation réalisée de l'indice doit tomber, sous ce que le marché
    // price, pour que la jambe indice rapporte de quoi couvrir le spread. Termes de l'indice COMPLET (ancre) :
    // la formule Cboe ne vaut que pour un panier qui EST l'indice.
    const terms = anchor && anchor.terms;
    // Nombre EFFECTIF de titres (Herfindahl inverse) : 30 noms dont un pèse 80 % n'en valent pas 30. Ce
    // seuil suppose que les titres réalisent leur volatilité implicite, ce qui n'est vrai qu'en moyenne :
    // sous une douzaine de noms, c'est leur sort propre qui décide. Nos backtests en utilisent 29-30.
    const nEff = 1 / sized.comps.reduce((s, c) => s + (c.share / 100) ** 2, 0);

    // ── Neutralité vega (garde-fou) ──
    // Tout ce modèle exprime le P&L par $1 de vega INDICE : le gain de dispersion vient du short
    // indice qui réalise moins que son implicite quand la corrélation baisse. Ça ne tient que si
    // le vega des composants compense celui de l'indice. Si le panier est net long vega (cas
    // courant : `nContracts` a un plancher à 1 contrat, donc 30 jambes contre 1 lot d'indice
    // pèsent ~10× le vega indice), le P&L est piloté par la volatilité des composants et plus du
    // tout par la corrélation → le seuil de rentabilité, lui, deviendrait faux.
    const vegaBalanced = Math.abs(sized.netVega) <= 0.25 * sized.idxVega;
    const be = (terms && vegaBalanced)
      ? rhoBreakeven({ rhoImpl: implRho, names: terms, vegaIndex: sized.idxVega, cost: totalAll }) : null;
    // Marge MAXIMALE théoriquement captable : la vol que l'indice perdrait si la corrélation
    // passait de ce que le marché price à zéro (le meilleur cas absolu d'une dispersion). Si le
    // spread dépasse ça, le trade est perdant par construction — le chiffre qui le dit.
    const sImpl = terms ? window.DXCost.sigmaIndexAt(implRho, terms) : null;
    const maxCapturePts = (sImpl != null && be) ? sImpl * 100 - be.floorSigmaPts : null;
    // Prime de corrélation à capturer (en points) = ce que ρ doit céder rien que pour rentrer dans
    // ses frais. On la situe dans SON histoire via la même baseline que le panneau Régime du
    // Correlation Lab → « ce trade exige une prime au Xᵉ percentile juste pour couvrir le spread ».
    const bl = (window.DXCorrBaseline || {})[(indexSym || 'SPX').toUpperCase()];
    const needPremiumPts = (be && be.reachable && implRho != null) ? (implRho - be.rho) * 100 : null;
    let needPct = null;
    if (bl && needPremiumPts != null) {
      const q = bl.premiumPts;
      if (needPremiumPts <= q[0]) needPct = 0;
      else if (needPremiumPts >= q[q.length - 1]) needPct = 100;
      else for (let i = 0; i < q.length - 1; i++) {
        if (needPremiumPts >= q[i] && needPremiumPts <= q[i + 1]) {
          const span = q[i + 1] - q[i];
          needPct = i * 5 + (span > 0 ? (needPremiumPts - q[i]) / span * 5 : 0);
          break;
        }
      }
    }
    const nLive = legs.filter(l => l.src === 'live').length;
    return {
      legs, idxSpread, ...bc, total: totalAll, optionCost: bc.total, hedgeCost, be, needPremiumPts, needPct, tenorLabel, maxCapturePts,
      vegaBalanced, nEff,
      medianPremiumPts: bl ? bl.premiumPts[10] : null,
      baseline: bl,
      nLive, nHist: legs.length - nLive,
      // % de la prime nette encaissée que le spread (options + couverture Δ) consomme.
      premiumBurn: sized.netPremium > 0 ? totalAll / sized.netPremium : null,
    };
  }, [base, sized, duration, fill, nIndex, anchor, indexSym, deltaHedge]);

  // ── Échéances COMMUNES à tous les sous-jacents, calculées 1× au chargement ──
  // Dès que le panier est prêt, on récupère (sur la vraie chaîne d'options)
  // les échéances cotées par TOUTES les actions, et on propose les 4 dates les
  // plus proches de 15/30/45/60 j. L'utilisateur choisit alors parmi des dates
  // déjà valables pour tout le monde → aucune vérification/ajustement ailleurs :
  // `s.expiry` est universelle et tout le site (suivi, monitor, DTE, reprise,
  // export IBKR) suit. Une seule requête par panier (garde `optsRef`).
  // Non-cassant : indisponible → repli calendaire (vendredis). Vaut aussi pour
  // le Builder (Construction embarquée avec durationOverride).
  const compKey = sized ? sized.comps.map(c => c.ticker).join(',') : '';
  const optsRef = React.useRef('');   // panier déjà résolu → une seule requête
  React.useEffect(() => {
    if (!base || !compKey || optsRef.current === compKey || !(window.DXIbkr && window.DXIbkr.resolveCommonExpiries)) { setExpiryChecking(false); return; }
    let cancelled = false;
    setExpiryChecking(true);
    const symbols = [base.indexEtf || base.indexSym, ...compKey.split(',')];
    window.DXIbkr.resolveCommonExpiries(symbols).then(list => {
      if (cancelled) return;
      setExpiryChecking(false);
      optsRef.current = compKey;
      const opts = (list && list.length && window.DXExpiry) ? window.DXExpiry.optionsFromDates(list, TARGETS) : [];
      if (!opts.length) return;                       // indispo → on garde le repli calendaire
      setExpiryOpts(opts);
      setExpiryCommon(true);
      // Cale l'échéance courante sur une option universelle (la plus proche de
      // la durée visée) si elle n'en fait pas déjà partie.
      if (!opts.some(o => o.date === expiry)) {
        const target = durationOverride || duration || 30;
        const pick = opts.reduce((b, o) => (!b || Math.abs(o.dte - target) < Math.abs(b.dte - target) ? o : b), null);
        if (pick) { setExpiry(pick.date); setDuration(pick.dte); }
      }
    }).catch(() => { if (!cancelled) setExpiryChecking(false); });
    return () => { cancelled = true; };
  }, [base, compKey]);   // eslint-disable-line react-hooks/exhaustive-deps

  function buildStrategy() {
    if (!base || !sized) return null;
    return {
      listId, listName: (lists || []).find(l => l.id === listId)?.name || (moduleCtx && moduleCtx.listName) || null,
      index: base.indexSym, indexEtf: base.indexEtf, indexPrice: base.indexPrice,
      duration, expiry, builtAt: new Date().toISOString(),
      nIndex, sizingMethod: sizing, weightBasis, deltaHedge,
      // Contrats de future indice à trader : couverture globale (index) ou de la
      // seule jambe indice (legs — les composants sont couverts en actions).
      hedgeUnits: deltaHedge === 'index' ? sized.hedgeUnits : (deltaHedge === 'legs' ? sized.idxLegHedgeUnits : 0),
      hedgeNotional: deltaHedge === 'index' ? sized.indexHedgeNotional : (deltaHedge === 'legs' ? sized.legsHedgeNotional : 0),
      components: sized.comps.map(c => ({
        ticker: c.ticker, price: c.price, iv: c.iv, ivEst: c.ivEst, hv: c.hv, beta: c.beta,
        ...(c.currency !== 'USD' ? { priceLocal: c.priceLocal, currency: c.currency } : null),   // strikes IBKR dans la devise de cotation
        sector: c.sector, weight: c.weightUsed, weightEst: c.weightEst, nContracts: c.nContracts,
        vega: c.vega, theta: c.theta, premium: c.premium, delta: c.delta,
        gamma: c.gamma,   // convexité par jambe : P&L gamma = gamma · (ΔS/S)²
        hedgeShares: deltaHedge === 'legs' ? c.hedgeShares : 0,
      })),
      portfolio: {
        idxVega: sized.idxVega, idxTheta: sized.idxThetaGain, idxPrem: sized.idxPrem,
        compVega: sized.compVega, compTheta: sized.compTheta, compPrem: sized.compPrem,
        netVega: sized.netVega, netTheta: sized.netTheta, netGamma: sized.netGamma, netPremium: sized.netPremium,
        idxDelta: sized.idxDelta, compDelta: sized.compDelta,
        netDelta: deltaHedge !== 'none' ? 0 : sized.netDelta,
        netDeltaRaw: sized.netDelta,
        idxGamma: sized.idxGamma,   // référence de la jambe indice → mesure du résidu gamma-flat
        idxVegaPerLot: base.idxG.vega, idxThetaPerLot: -base.idxG.theta, idxPremPerLot: base.idxG.premium,
        idxIV: base.indexIV,   // IV d'entrée de l'indice — pour la reprise réelle (mark-to-market)
      },
    };
  }

  function save(goRisk) {
    const s = buildStrategy();
    if (!s || !listId) return;
    persistStrategy(listId, s);
    setSavedTick(t => t + 1);
    if (onSaved) onSaved(s);
    if (goRisk && onNav) onNav('risk', { listId });
  }

  // Export : télécharge la stratégie courante en .json (ré-importable).
  function exportStrategy() {
    if (!isProUser) { addToast && addToast("Le téléchargement de stratégie est réservé à l'offre Pro.", 'info'); onNav && onNav('pricing'); return; }
    const s = buildStrategy();
    if (!s) return;
    const blob = new Blob([JSON.stringify(s, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `dx-strategie-${s.index}-${(s.expiry || '').replace(/-/g, '') || s.duration + 'j'}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // Import : recharge une stratégie exportée dans la liste courante — les
  // réglages (contrats, sizing, pondération, couverture, échéance) sont
  // adoptés et la stratégie est enregistrée telle quelle pour cette liste.
  function importStrategy(file) {
    if (!isProUser) { addToast && addToast("L'import de stratégie est réservé à l'offre Pro.", 'info'); onNav && onNav('pricing'); return; }
    if (!file || !listId) return;
    file.text().then(txt => {
      let s = null;
      try { s = JSON.parse(txt); } catch {}
      if (!s || !Array.isArray(s.components) || !s.portfolio) {
        setImportMsg({ tone: 'err', text: 'Fichier invalide — attendu : un export de stratégie DispersionX (.json).' });
        return;
      }
      s.listId = listId;   // la stratégie importée s'applique à la liste courante
      persistStrategy(listId, s);
      setNIndex(s.nIndex || 1);
      setSizing(s.sizingMethod || 'vega_neutral');
      if (s.weightBasis) setWeightBasis(s.weightBasis);
      setDeltaHedge(s.deltaHedge || 'none');
      if (!durationOverride) {
        const dte = s.expiry && window.DXExpiry ? window.DXExpiry.dteTo(s.expiry) : null;
        if (dte != null && dte > 0) { setExpiry(s.expiry); setDuration(dte); }
        else pickExpiry(nearestOpt(s.duration || 30));
      }
      setSavedTick(t => t + 1);
      if (onSaved) onSaved(s);
      setImportMsg({ tone: 'ok', text: `Stratégie importée (${s.index} · ${(s.components || []).length} composants) — réglages adoptés et enregistrés pour cette liste.` });
    }).catch(() => setImportMsg({ tone: 'err', text: 'Lecture du fichier impossible.' }));
  }

  // Embarqué dans le Builder : on persiste automatiquement à chaque ajustement,
  // pour que l'étape de synthèse dispose toujours de la stratégie courante.
  React.useEffect(() => {
    if (!embedded || !sized || !listId) return;
    const s = buildStrategy();
    if (!s) return;
    persistStrategy(listId, s);
    if (onSaved) onSaved(s);
  }, [embedded, sized, listId, deltaHedge, expiry]);

  // ── États sans contexte ──
  if (!hasCtx) {
    if (embedded) {
      return (
        <div style={{ padding: 28, textAlign: 'center', background: 'var(--bg-card)', border: '1px dashed var(--border)', borderRadius: 'var(--radius-lg)', color: 'var(--text-muted)', font: 'var(--type-body-sm)' }}>
          Sélectionnez une liste de composants pour dimensionner la position.
        </div>
      );
    }
    return (
      <window.ModuleCtxPicker
        lists={lists}
        onCtx={upd => onModuleCtx && onModuleCtx(upd)}
        title="Construction"
        subtitle="Répartissez les contrats de votre dispersion : short straddle indice + long straddles composants, dimensionnés vega-neutre. La stratégie alimente ensuite le Risk Lab."
      />
    );
  }

  if (!loading && problem) return (
    <div style={{ padding: 40, textAlign: 'center', background: 'var(--bg-card)', border: '1px dashed var(--border)', borderRadius: 'var(--radius-lg)', color: 'var(--text-muted)', font: 'var(--type-body)' }}>
      {problem === 'empty'
        ? 'Cette liste est vide : ajoutez des actions pour dimensionner une position.'
        : 'Cours ou volatilité indisponibles pour le moment : rien à dimensionner sans prix réels.'}
      <div style={{ marginTop: 14 }}>
        <button onClick={() => problem === 'empty' ? onNav && onNav('list-detail', { listId }) : setAttempt(a => a + 1)} style={{ font: '600 12px/1 var(--font-sans)', padding: '9px 18px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>{problem === 'empty' ? 'Ouvrir la liste' : 'Réessayer'}</button>
      </div>
    </div>
  );
  if (loading || !sized) return (
    window.DXLoader ? (
      <window.DXLoader title="Construction de la stratégie" steps={[
        'Récupération des cours et de la volatilité réelle…',
        'Calcul des grecs de chaque jambe (indice + composants)…',
        // Le dimensionnement dépend de la STRUCTURE choisie : annoncer « vega-neutre »
        // en gamma-flat ou theta-flat décrivait un calcul qui n'a pas lieu.
        ({
          vega_neutral:    'Dimensionnement vega-neutre — égalisation du vega…',
          gamma_flat:      'Dimensionnement gamma-flat — égalisation de la convexité…',
          theta_flat:      'Dimensionnement theta-flat — égalisation du portage…',
          premium_neutral: 'Dimensionnement premium-neutral — égalisation des primes…',
          equal_weight:    'Répartition à 1 lot par composant…',
        }[sizing]) || 'Dimensionnement du panier…',
        'Recherche des échéances cotées par tous les sous-jacents…',
      ]} />
    ) : (
      <div style={{ padding: 80, textAlign: 'center', color: 'var(--text-muted)', font: 'var(--type-body)' }}>Calcul du dimensionnement…</div>
    )
  );

  // Libellé de la jambe indice : l'ETF réellement tradé (QQQ, SPY…) + l'indice
  const idxLabel = base.indexEtf && base.indexEtf !== base.indexSym ? `${base.indexEtf} (${base.indexSym})` : base.indexSym;

  const BtnStyle = { width: 34, height: 34, borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'var(--bg-elevated)', color: 'var(--text)', font: '700 18px/1 var(--font-mono)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: embedded ? 16 : 24 }}>

      {!embedded && lists && onModuleCtx && ctx.listId && (
        <window.ModuleCtxBar ctx={ctx} lists={lists}
          onCtx={upd => { onModuleCtx(upd); if (upd.listId && upd.listId !== listId && onNav) onNav('construction', { listId: upd.listId }); }}
          onClear={() => { onModuleCtx({ listId: null, listName: null }); if (onNav) onNav('construction'); }} />
      )}

      {!embedded && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 16 }}>
          <div>
            <h1 style={{ font: 'var(--type-h1)', letterSpacing: 'var(--track-snug)', color: 'var(--text)', margin: '0 0 6px' }}>Construction</h1>
            <p style={{ font: 'var(--type-body)', color: 'var(--text-muted)', margin: 0, maxWidth: 660 }}>
              Combien de contrats par jambe ? On fixe le short straddle indice, puis on dimensionne les long straddles composants pour neutraliser le vega. Quasi delta-neutre (straddles ATM) — le résidu directionnel se mesure et se couvre plus bas.
            </p>
          </div>
        </div>
      )}

      {mode === 'Débutant' && !embedded && (
        <BeginnerExplanationBox>
          La position est <strong>quasi delta-neutre</strong> (straddles ATM, peu sensibles à un petit mouvement directionnel) — le résidu se couvre dans la section « Neutraliser le delta ». Le sizing <strong>vega-neutre</strong> ajuste le nombre de contrats composants pour que leur sensibilité à la volatilité compense celle de la jambe indice short — il ne reste que le pari sur la <strong>dispersion</strong> et la corrélation.
        </BeginnerExplanationBox>
      )}

      {(base.excluded.length > 0 || base.perTicker.some(t => t.ivEst)) && (
        <WarningPanel tone="warn" title="Données incomplètes">
          {base.excluded.length > 0 && <div>Absents du dimensionnement, faute de cours ou de volatilité : <strong>{base.excluded.join(', ')}</strong>.</div>}
          {base.perTicker.some(t => t.ivEst) && <div>IV estimée depuis la volatilité historique, sans options accessibles : <strong>{base.perTicker.filter(t => t.ivEst).map(t => t.ticker).join(', ')}</strong>. Vérifiez-la chez votre courtier avant de vous fier au nombre de contrats.</div>}
        </WarningPanel>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.25fr', gap: 18, alignItems: 'start' }}>
        {/* ── Config ── */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Jambe indice */}
          <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18 }}>
            <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 12 }}>Jambe indice · short straddle {idxLabel}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <button onClick={() => setNIndex(n => Math.max(1, n - 1))} style={BtnStyle}>−</button>
              <input type="number" min={1} max={999} value={nIndex}
                onChange={e => { const v = parseInt(e.target.value, 10); setNIndex(isNaN(v) ? 1 : Math.max(1, Math.min(999, v))); }}
                style={{ font: '800 38px/1 var(--font-mono)', color: 'var(--text)', width: 96, textAlign: 'center', background: 'transparent', border: 'none', borderBottom: '2px solid var(--border)', outline: 'none', MozAppearance: 'textfield' }} />
              <button onClick={() => setNIndex(n => Math.min(999, n + 1))} style={BtnStyle}>+</button>
              <div style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', marginLeft: 4 }}>contrat{nIndex > 1 ? 's' : ''} <span style={{ color: 'var(--text-dim)' }}>(saisie directe possible · max 999)</span></div>
            </div>
            <div style={{ marginTop: 12, padding: '8px 10px', background: 'var(--bg-elevated)', borderRadius: 'var(--radius)', font: 'var(--type-caption)', color: 'var(--text-muted)' }}>
              Vega short : <strong style={{ color: 'var(--neg-bright)' }}>−{dxN(sized.idxVega)} {dxSym()}/1%</strong> · Theta : <strong style={{ color: 'var(--pos-bright)' }}>+{dxN(sized.idxThetaGain)} {dxSym()}/j</strong> · Notionnel {fmtNot(sized.idxNotional)}
            </div>
          </div>

          {/* Échéance — vraies dates d'expiration options (vendredis) */}
          <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18 }}>
            <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 4 }}>Échéance{durationOverride ? ' (définie dans le Builder)' : ''}</div>
            <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginBottom: 12 }}>
              {expiryCommon
                ? <>Dates les plus proches de 15/30/45/60 j <strong style={{ color: 'var(--pos-bright)' }}>cotées par TOUS les sous-jacents</strong> — exécutables à la même échéance. Le DTE, le suivi et l'export IBKR sont comptés par rapport à cette date.</>
                : <>Vendredis d'expiration proches de 15/30/45/60 j.{expiryChecking ? ' Recherche des dates cotées par tous les sous-jacents…' : ''} Le DTE et le suivi sont comptés par rapport à cette date.</>}
            </div>
            {expiryChecking && (
              <div style={{ marginBottom: 10, display: 'flex', alignItems: 'center', gap: 8, font: 'var(--type-caption)', color: 'var(--text-muted)' }}>
                <span className="dx-pulse" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--warn)', flexShrink: 0 }} />
                Calcul des échéances cotées par tous les sous-jacents…
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {expiryOpts.map(o => {
                const on = expiry === o.date;
                return (
                  <button key={o.date} onClick={() => !durationOverride && pickExpiry(o)} disabled={!!durationOverride}
                    style={{ flex: 1, minWidth: 84, padding: '9px 4px', borderRadius: 'var(--radius)', border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`, background: on ? 'var(--accent-soft)' : 'transparent', color: on ? 'var(--accent-hover)' : 'var(--text-soft)', cursor: durationOverride ? 'default' : 'pointer', textAlign: 'center' }}>
                    <div style={{ font: '700 12px/1 var(--font-mono)' }}>{window.DXExpiry ? window.DXExpiry.fmtExpiry(o.date).replace(/ \d{4}$/, '') : o.date}</div>
                    <div style={{ font: '9px/1.4 var(--font-mono)', color: expiryCommon ? 'var(--pos-bright)' : (o.monthly ? 'var(--pos-bright)' : 'var(--text-dim)'), marginTop: 3 }}>{o.dte} DTE{expiryCommon ? '' : (o.monthly ? ' · mensuel ✓' : ' · hebdo')}</div>
                  </button>
                );
              })}
            </div>
            {expiry && (
              <div style={{ marginTop: 10, font: 'var(--type-caption)', color: 'var(--text-muted)' }}>
                Expiration : <strong style={{ color: 'var(--text)' }}>{window.DXExpiry ? window.DXExpiry.fmtExpiry(expiry) : expiry}</strong> · {duration} jours restants{expiryCommon ? <span style={{ color: 'var(--pos-bright)' }}> · cotée par tous les sous-jacents</span> : null}
              </div>
            )}
          </div>

          {/* Sizing */}
          <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18 }}>
            <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 12 }}>Méthode de sizing</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {[
                { v: 'vega_neutral', label: 'Vega-neutre (vega-flat)', desc: 'Σ vega composants = vega indice. Le pari = corrélation pure. Régime calme / vol basse.' },
                { v: 'gamma_flat', label: 'Gamma-flat', desc: 'Σ gamma composants = gamma indice. Dispersion statistique pure. Régime range / récession.' },
                { v: 'theta_flat', label: 'Theta-flat', desc: 'Σ theta composants = theta indice. Portage (carry) de la prime. Régime haussier / tendance.' },
                { v: 'premium_neutral', label: 'Premium-neutral (GS)', desc: 'Σ prime composants = prime indice. Jeu de covariance : signe du P&L = réalisé vs implicite.' },
                { v: 'equal_weight', label: 'Poids égaux · 1 lot', desc: '1 contrat par composant. Simple, mais aucun grec neutralisé.' },
              ].map(opt => (
                <div key={opt.v} onClick={() => setSizing(opt.v)} style={{ display: 'flex', gap: 10, padding: '12px 14px', borderRadius: 'var(--radius)', border: `1px solid ${sizing === opt.v ? 'var(--accent)' : 'var(--border)'}`, background: sizing === opt.v ? 'var(--bg-elevated)' : 'transparent', cursor: 'pointer' }}>
                  <div style={{ width: 16, height: 16, borderRadius: '50%', border: `2px solid ${sizing === opt.v ? 'var(--accent)' : 'var(--text-dim)'}`, marginTop: 1, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {sizing === opt.v && <div style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--accent)' }} />}
                  </div>
                  <div>
                    <div style={{ font: 'var(--type-title)', color: 'var(--text)', marginBottom: 2 }}>{opt.label}</div>
                    <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)' }}>{opt.desc}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Pondération du panier */}
          <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18, opacity: sizing === 'equal_weight' ? 0.5 : 1 }}>
            <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 4 }}>Pondération du panier</div>
            <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginBottom: 12 }}>Comment répartir la neutralisation entre composants. « Capée 20 % » (recommandée) : par {sized.weightSource === 'cap' ? 'capitalisation' : 'poids indice'} mais plafonnée à 20 % par jambe — les méga-caps ne monopolisent pas la dispersion. Actif sauf en mode « 1 lot ».</div>
            <div style={{ display: 'flex', gap: 8 }}>
              {[
                { v: 'capped', label: 'Capée 20 %', sub: 'min(w_i, 20 %)' },
                { v: 'index', label: sized.weightSource === 'cap' ? 'Capitalisation' : 'Poids indice', sub: 'w_i' },
                { v: 'variance', label: 'Variance', sub: 'w_i²' },
                { v: 'equal', label: 'Égale', sub: '1/N' },
              ].map(opt => {
                const on = weightBasis === opt.v;
                return (
                  <button key={opt.v} onClick={() => sizing !== 'equal_weight' && setWeightBasis(opt.v)} disabled={sizing === 'equal_weight'}
                    style={{ flex: 1, padding: '10px 6px', borderRadius: 'var(--radius)', border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`, background: on ? 'var(--accent-soft)' : 'transparent', color: on ? 'var(--accent-hover)' : 'var(--text-soft)', cursor: sizing !== 'equal_weight' ? 'pointer' : 'default', textAlign: 'center' }}>
                    <div style={{ font: '600 12px/1 var(--font-sans)' }}>{opt.label}</div>
                    <div style={{ font: '9px/1.4 var(--font-mono)', color: 'var(--text-dim)', marginTop: 3 }}>{opt.sub}</div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* ── Aperçu des quantités ── */}
        <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', overflow: 'hidden' }}>
          <div style={{ padding: '11px 16px', background: 'var(--bg-elevated)', borderBottom: '1px solid var(--border)' }}>
            <span style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>Répartition des contrats · {sized.comps.length} composants · poids {sized.weightSource === 'cap' ? 'capitalisation réelle' : 'indice'}{sized.nEstimated > 0 ? ` (${sized.nEstimated} estimé${sized.nEstimated > 1 ? 's' : ''})` : ''}</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 58px 50px 74px 86px', padding: '7px 16px', borderBottom: '1px solid var(--border-subtle)' }}>
            {['Composant', 'Poids', 'Lots', 'Vega/lot', 'Total vega'].map(h => (
              <span key={h} style={{ font: '600 9px/1 var(--font-mono)', color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.07em', textAlign: h === 'Composant' ? 'left' : 'right' }}>{h}</span>
            ))}
          </div>
          {sized.comps.map((c, i) => (
            <div key={c.ticker} style={{ display: 'grid', gridTemplateColumns: '1fr 58px 50px 74px 86px', padding: '9px 16px', borderBottom: i < sized.comps.length - 1 ? '1px solid var(--border-subtle)' : 'none', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <div style={{ width: 18, height: 18, borderRadius: 4, background: 'var(--bg-elevated)', border: '1px solid var(--border)', overflow: 'hidden', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <img src={`https://assets.parqet.com/logos/symbol/${c.ticker.split('.')[0]}`} alt="" style={{ width: 13, height: 13, objectFit: 'contain' }} onError={e => { e.currentTarget.style.display = 'none'; }} />
                </div>
                <span style={{ font: '600 12px/1 var(--font-mono)', color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.ticker}</span>
              </div>
              <span style={{ font: '11px/1 var(--font-mono)', color: c.weightEst ? 'var(--text-dim)' : 'var(--text-soft)', textAlign: 'right' }} title={c.weightEst ? 'Poids estimé (hors base connue) — plus petite taille connue du panier' : (sized.weightSource === 'cap' ? 'Poids réel par capitalisation' : 'Poids réel dans l\'indice')}>{(c.weightEst ? '~' : '') + c.weightUsed.toFixed(1) + '%'}</span>
              <span style={{ font: '700 13px/1 var(--font-mono)', color: 'var(--accent)', textAlign: 'right' }}>{c.nContracts}</span>
              <span style={{ font: '11px/1 var(--font-mono)', color: 'var(--text-muted)', textAlign: 'right' }}>+{dxN(c.g.vega)} {dxSym()}</span>
              <span style={{ font: '600 11px/1 var(--font-mono)', color: 'var(--pos-bright)', textAlign: 'right' }}>+{dxN(c.vega)} {dxSym()}/1%</span>
            </div>
          ))}
          {/* Totaux */}
          <div style={{ padding: '11px 16px', borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', font: 'var(--type-caption)', color: 'var(--text-muted)' }}>
              <span>Vega composants (long)</span><span style={{ color: 'var(--pos-bright)', fontWeight: 700 }}>+{dxN(sized.compVega)} {dxSym()}/1%</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', font: 'var(--type-caption)', color: 'var(--text-muted)' }}>
              <span>Vega indice (short · {nIndex} lot{nIndex > 1 ? 's' : ''})</span><span style={{ color: 'var(--neg-bright)', fontWeight: 700 }}>−{dxN(sized.idxVega)} {dxSym()}/1%</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', font: '700 12px/1 var(--font-mono)', marginTop: 3, paddingTop: 7, borderTop: '1px solid var(--border-subtle)' }}>
              <span style={{ color: 'var(--text-soft)' }}>Vega net</span>
              <span style={{ color: Math.abs(sized.netVega) < 60 ? 'var(--pos-bright)' : 'var(--warn-bright)' }}>{fmtS(sized.netVega)} {dxSym()}/1% {Math.abs(sized.netVega) < 60 ? '· neutre ✓' : ''}</span>
            </div>
          </div>
        </div>
      </div>

      {/* ── Récap grecs ── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 12 }}>
        <MetricCard label="Vega net" value={fmtS(sized.netVega) + ' ' + dxSym() + '/1%'} hint={sizing === 'vega_neutral' ? (Math.abs(sized.netVega) < 60 ? 'Quasi-neutre ✓' : 'À rééquilibrer') : 'Libre (structure ≠ vega)'} accent={sizing === 'vega_neutral' ? (Math.abs(sized.netVega) < 60 ? 'var(--pos)' : 'var(--warn)') : 'var(--text-soft)'} />
        <MetricCard label="Delta net" value={fmtS(deltaHedge !== 'none' ? 0 : sized.netDelta) + ' ' + dxSym() + '/1%'} hint={deltaHedge === 'index' ? 'Couvert · ETF indice' : deltaHedge === 'legs' ? 'Couvert · par jambe' : (Math.abs(sized.netDelta) < 50 ? 'Résidu faible' : 'Non couvert')} accent={deltaHedge !== 'none' || Math.abs(sized.netDelta) < 50 ? 'var(--pos)' : 'var(--warn)'} />
        <MetricCard label="Theta net /jour" value={fmtS(sized.netTheta) + ' ' + dxSym()} hint={sized.netTheta >= 0 ? 'Portage positif' : 'Coût de portage'} accent="var(--warn)" />
        <MetricCard label="Prime nette" value={fmtMoney(sized.netPremium)} hint={sized.netPremium >= 0 ? 'Crédit net' : 'Débit net'} accent="var(--accent)" />
        <MetricCard label="Lots composants" value={String(sized.totalLots)} hint={'Notionnel ' + fmtNot(sized.compNotional)} accent="var(--info)" />
      </div>

      {/* Structure active : quel grec est neutralisé = le profil d'exposition choisi (BNP/GS). */}
      {sizing !== 'equal_weight' && (
        <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', padding: '2px 2px', lineHeight: 1.5 }}>
          {/* Le gamma est stocké en γ brut (P&L = γ·(ΔS/S)²) : affiché tel quel il
              sortait en millions, à côté de trois autres structures exprimées en
              dollars — on croyait à une anomalie. Converti ici en × 1e-4 = DOLLARS
              pour un mouvement de ±1 %, exactement la convention de la page de la
              stratégie (StrategyDetail, `gammaCell`). Et chaque unité est nommée :
              un « net ≈ » sans unité invite à comparer ce qui ne se compare pas. */}
          {(() => {
            const S = {
              vega_neutral:    { nom: 'Vega-neutre',     grec: 'vega',  val: sized.netVega,               unite: `${dxSym()} pour 1 pt d'IV` },
              gamma_flat:      { nom: 'Gamma-flat',      grec: 'gamma', val: sized.netGamma * 1e-4,       unite: `${dxSym()} pour ±1 %` },
              theta_flat:      { nom: 'Theta-flat',      grec: 'theta', val: sized.netTheta,              unite: `${dxSym()}/jour` },
              premium_neutral: { nom: 'Premium-neutral', grec: 'prime', val: sized.netPremium,            unite: dxSym() },
            }[sizing];
            if (!S) return null;
            return (
              <>
                Structure <strong style={{ color: 'var(--accent-hover)' }}>{S.nom}</strong> — grec neutralisé :{' '}
                <strong style={{ color: 'var(--text-soft)' }}>{S.grec} net ≈ {fmtS(S.val)} <span style={{ fontWeight: 400, color: 'var(--text-dim)' }}>({S.unite})</span></strong>.
                {' '}Les autres grecs sont <strong>libres</strong> : c'est un choix de <strong>profil d'exposition</strong> (ça change l'exposition, pas l'edge net).
              </>
            );
          })()}
        </div>
      )}

      {/* Structure inatteignable à cette taille : le dire, et donner la taille qui marche. */}
      {sizing !== 'equal_weight' && fit && !fit.ok && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '11px 14px', background: 'var(--bg-elevated)', border: '1px dashed var(--warn)', borderRadius: 'var(--radius-lg)' }}>
          <span style={{ color: 'var(--warn)', font: '700 13px/1.3 var(--font-mono)', flexShrink: 0 }}>⚠</span>
          <div style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', lineHeight: 1.55 }}>
            À <strong style={{ color: 'var(--text-soft)' }}>{nIndex} contrat{nIndex > 1 ? 's' : ''} indice</strong>, cette structure n'est <strong>pas atteignable</strong> : le résidu vaut{' '}
            <strong style={{ color: 'var(--warn)' }}>{Math.round(fit.curPct * 100)} %</strong> de la cible.
            {' '}Les options se traitent par <strong>lots entiers</strong> — à cette taille, la part visée par composant pèse moins d'un contrat, et le plancher d'un lot par jambe fait acheter plusieurs fois trop.
            {fit.suggestion ? (
              <>
                {' '}<strong style={{ color: 'var(--text)' }}>{fit.suggestion.ni} contrats indice</strong> ramènent le résidu à {Math.round(fit.suggestion.pct * 100)} %.
                {' '}
                <button onClick={() => setNIndex(fit.suggestion.ni)}
                  style={{ font: '600 11px/1 var(--font-sans)', padding: '5px 10px', marginLeft: 2, borderRadius: 'var(--radius)', border: '1px solid var(--accent)', background: 'var(--accent-soft)', color: 'var(--accent-hover)', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                  Appliquer {fit.suggestion.ni}
                </button>
              </>
            ) : (
              <> Aucune taille jusqu'à 24 contrats ne la neutralise sur ce panier — c'est la granularité des lots qui l'interdit, pas un réglage.</>
            )}
            {' '}<span style={{ color: 'var(--text-dim)' }}>Ça n'affecte pas le coût d'exécution ni l'edge, seulement le profil d'exposition réellement obtenu.</span>
          </div>
        </div>
      )}

      {/* Note poids estimés */}
      {sized.nEstimated > 0 && (
        <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', display: 'flex', gap: 6, alignItems: 'baseline' }}>
          <span style={{ color: 'var(--warn)', fontWeight: 700 }}>~</span>
          <span>{sized.nEstimated} composant(s) hors base de poids connue : poids estimé (plus petit poids connu du panier) — jamais ignoré dans le sizing. Pour un poids exact, partez d'une liste issue d'un indice, ou choisissez la base « Égale ».</span>
        </div>
      )}

      {/* Alerte de concentration : une jambe domine le vega composants */}
      {sizing === 'vega_neutral' && sized.topVegaShare > 0.35 && sized.topComp && (
        <WarningPanel tone="warn" title="Concentration du vega">
          <strong>{sized.topComp.ticker}</strong> porte {Math.round(sized.topVegaShare * 100)} % du vega composants — la « dispersion » repose surtout sur ce titre (un seul earnings domine le P&L).
          {weightBasis !== 'capped' ? ' Passez à la pondération « Capée 20 % » pour répartir le pari.' : ' Ajoutez des composants pour mieux répartir le pari.'}
        </WarningPanel>
      )}

      {/* ── Delta de la stratégie / couverture ── */}
      <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div style={{ maxWidth: 460 }}>
            <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>Delta de la stratégie</div>
            <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 3 }}>Exposition directionnelle nette ($ de P&L pour +1 % du sous-jacent). Les straddles ATM sont quasi delta-neutres, mais un résidu subsiste (vol des composants ≠ vol indice) — on peut l'annuler.</div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ font: '800 22px/1 var(--font-mono)', color: Math.abs(deltaHedge !== 'none' ? 0 : sized.netDelta) < 50 ? 'var(--pos-bright)' : 'var(--warn-bright)' }}>{fmtS(deltaHedge !== 'none' ? 0 : sized.netDelta)} {dxSym()}/1%</div>
            <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>delta net {deltaHedge === 'index' ? '· couvert (ETF indice)' : deltaHedge === 'legs' ? '· couvert (par jambe)' : 'global'}</div>
          </div>
        </div>

        {/* Décomposition par jambe */}
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${deltaHedge !== 'none' ? 5 : 3}, 1fr)`, gap: 10, marginBottom: 16 }}>
          {[
            { l: 'Composants (long)', v: sized.compDelta, c: 'var(--pos-bright)' },
            { l: 'Indice (short)', v: sized.idxDelta, c: 'var(--neg-bright)' },
            { l: 'Net (avant couverture)', v: sized.netDelta, c: Math.abs(sized.netDelta) < 50 ? 'var(--pos-bright)' : 'var(--warn-bright)' },
            ...(deltaHedge !== 'none' ? [
              { l: deltaHedge === 'index' ? 'Couverture (ETF)' : 'Couverture (par jambe)', v: -sized.netDelta, c: 'var(--info)' },
              { l: 'Net final (couvert)', v: 0, c: 'var(--pos-bright)' },
            ] : []),
          ].map(d => (
            <div key={d.l} style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '8px 10px' }}>
              <div style={{ font: '9px/1 var(--font-sans)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-dim)', marginBottom: 5 }}>{d.l}</div>
              <div style={{ font: '700 13px/1 var(--font-mono)', color: d.c }}>{fmtS(d.v)} {dxSym()}/1%</div>
            </div>
          ))}
        </div>

        {/* Choix de couverture */}
        <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 8 }}>Neutraliser le delta</div>
        <div style={{ display: 'flex', gap: 8, marginBottom: deltaHedge !== 'none' ? 12 : 0 }}>
          {[
            { v: 'none', label: 'Aucune', sub: 'garder le résidu' },
            { v: 'index', label: 'Par l\'indice', sub: 'ETF indice · global' },
            { v: 'legs', label: 'Par sous-jacent', sub: 'actions + future · par jambe' },
          ].map(opt => {
            const on = deltaHedge === opt.v;
            return (
              <button key={opt.v} onClick={() => setDeltaHedge(opt.v)}
                style={{ flex: 1, padding: '10px 6px', borderRadius: 'var(--radius)', border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`, background: on ? 'var(--accent-soft)' : 'transparent', color: on ? 'var(--accent-hover)' : 'var(--text-soft)', cursor: 'pointer', textAlign: 'center' }}>
                <div style={{ font: '600 12px/1 var(--font-sans)' }}>{opt.label}</div>
                <div style={{ font: '9px/1.4 var(--font-mono)', color: 'var(--text-dim)', marginTop: 3 }}>{opt.sub}</div>
              </button>
            );
          })}
        </div>

        {deltaHedge === 'index' && (
          <div style={{ padding: '10px 12px', background: 'var(--bg-elevated)', borderRadius: 'var(--radius)', font: 'var(--type-body-sm)', color: 'var(--text-soft)' }}>
            {Math.abs(sized.hedgeUnits * CONTRACT) < 0.5 ? (
              <>Le delta net est déjà quasi nul — aucune couverture à trader.</>
            ) : (
              <>Ordre de couverture : <strong style={{ color: 'var(--text)' }}>{sized.hedgeUnits >= 0 ? 'acheter' : 'vendre'} {Math.round(Math.abs(sized.hedgeUnits) * CONTRACT)} action(s) {base.indexEtf}</strong> (≈ {fmtNot(sized.indexHedgeNotional)} de notionnel, soit {fmtQty(sized.hedgeUnits)} lot(s) de {CONTRACT}) pour annuler le delta net de {fmtS(sized.netDelta)} {dxSym()}/1% → <strong style={{ color: 'var(--pos-bright)' }}>delta net final ≈ 0</strong>. La couverture est intégrée à la stratégie enregistrée et reprise par le Risk Lab.</>
            )}
          </div>
        )}
        {deltaHedge === 'legs' && (
          <div style={{ background: 'var(--bg-elevated)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
            <div style={{ padding: '10px 12px', font: 'var(--type-body-sm)', color: 'var(--text-soft)', borderBottom: '1px solid var(--border-subtle)' }}>
              Couverture <strong>jambe par jambe</strong> : chaque straddle est neutralisé par son propre sous-jacent (actions pour les composants, future pour l'indice) → <strong style={{ color: 'var(--pos-bright)' }}>delta net ≈ 0</strong>. Total ≈ <strong style={{ color: 'var(--text)' }}>{fmtNot(sized.legsHedgeNotional)}</strong> de notionnel directionnel. Intégrée à la stratégie enregistrée et reprise par le Risk Lab.
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px 110px', padding: '7px 12px', borderBottom: '1px solid var(--border-subtle)' }}>
              {['Jambe', 'Ordre', 'Notionnel'].map(h => (
                <span key={h} style={{ font: '600 9px/1 var(--font-mono)', color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.07em', textAlign: h === 'Jambe' ? 'left' : 'right' }}>{h}</span>
              ))}
            </div>
            {sized.comps.map(c => (
              <div key={c.ticker} style={{ display: 'grid', gridTemplateColumns: '1fr 90px 110px', padding: '7px 12px', borderBottom: '1px solid var(--border-subtle)', alignItems: 'center' }}>
                <span style={{ font: '600 11px/1 var(--font-mono)', color: 'var(--text)' }}>{c.ticker} <span style={{ color: 'var(--text-dim)', fontWeight: 400 }}>· actions</span></span>
                <span style={{ font: '600 11px/1 var(--font-mono)', color: c.hedgeShares >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)', textAlign: 'right' }}>{c.hedgeShares >= 0 ? 'Acheter' : 'Vendre'} {Math.round(Math.abs(c.hedgeShares)) || '<1'}</span>
                <span style={{ font: '11px/1 var(--font-mono)', color: 'var(--text-muted)', textAlign: 'right' }}>{fmtNot(c.hedgeNotional)}</span>
              </div>
            ))}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px 110px', padding: '7px 12px', alignItems: 'center' }}>
              <span style={{ font: '600 11px/1 var(--font-mono)', color: 'var(--text)' }}>{base.indexEtf} <span style={{ color: 'var(--text-dim)', fontWeight: 400 }}>· ETF indice</span></span>
              <span style={{ font: '600 11px/1 var(--font-mono)', color: sized.idxLegHedgeUnits >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)', textAlign: 'right' }}>{sized.idxLegHedgeUnits >= 0 ? 'Acheter' : 'Vendre'} {Math.round(Math.abs(sized.idxLegHedgeUnits) * CONTRACT) || '<1'}</span>
              <span style={{ font: '11px/1 var(--font-mono)', color: 'var(--text-muted)', textAlign: 'right' }}>{fmtNot(Math.abs(sized.idxLegHedgeUnits) * base.indexPrice * CONTRACT)}</span>
            </div>
          </div>
        )}
      </div>

      {/* ── Coût réel d'exécution & seuil de rentabilité (brique 3) ── */}
      {costModel && (costModel.unpriced ? (
        <WarningPanel tone="warn" title="Coût d'exécution non chiffrable">
          Pas de spread bid/ask disponible pour {costModel.unpriced.slice(0, 4).join(', ')}{costModel.unpriced.length > 4 ? ` et ${costModel.unpriced.length - 4} autre(s)` : ''} —
          ni en cotation du jour, ni dans notre historique. On préfère ne rien afficher plutôt qu'un coût sous-estimé : il vous ferait conclure l'inverse de la réalité.
        </WarningPanel>
      ) : (
        <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: 18 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
            <div style={{ maxWidth: 520 }}>
              <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>Coût réel d'exécution</div>
              <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 3 }}>
                Le spread bid/ask que vous payez pour entrer <em>et</em> sortir. Une dispersion est structurellement <strong>longue la jambe chère</strong> (les composants) et <strong>courte la jambe bon marché</strong> (l'indice) — c'est le facteur qui décide du résultat, avant tout modèle.
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ font: '800 22px/1 var(--font-mono)', color: 'var(--neg-bright)' }}>−{dxN(costModel.total)} {dxSym()}</div>
              {/* Les « points de vol » normalisent le coût par le vega indice : l'unité de nos
                  backtests, mais elle n'a de sens que si le trade est vega-neutre — sinon on
                  divise par un vega qui ne représente plus la position (on lirait 25 pts au lieu
                  de 3). Trade déséquilibré → on s'en tient aux dollars, qui restent vrais. */}
              <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>aller-retour{costModel.vegaBalanced && costModel.volPts != null ? ` · ${costModel.volPts.toFixed(2)} pts de vol` : ''}</div>
            </div>
          </div>

          {/* Qualité d'exécution — le seul levier de coût réellement à la main de l'utilisateur */}
          <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 6 }}>Qualité d'exécution</div>
          <div style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
            {[
              { v: 1, label: 'Au marché', sub: 'tout le spread' },
              { v: 0.5, label: 'Ordre travaillé', sub: 'moitié du spread' },
              { v: 0, label: 'Au mid', sub: 'spread nul' },
            ].map(opt => {
              const on = fill === opt.v;
              return (
                <button key={opt.v} onClick={() => setFill(opt.v)}
                  style={{ flex: 1, padding: '10px 6px', borderRadius: 'var(--radius)', border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`, background: on ? 'var(--accent-soft)' : 'transparent', color: on ? 'var(--accent-hover)' : 'var(--text-soft)', cursor: 'pointer', textAlign: 'center' }}>
                  <div style={{ font: '600 12px/1 var(--font-sans)' }}>{opt.label}</div>
                  <div style={{ font: '9px/1.4 var(--font-mono)', color: 'var(--text-dim)', marginTop: 3 }}>{opt.sub}</div>
                </button>
              );
            })}
          </div>
          <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginBottom: 14 }}>
            {fill === 1 && <>Hypothèse de nos backtests : vous traversez le spread aux deux bouts. C'est une <strong>borne haute</strong> — le pire cas réaliste.</>}
            {fill === 0.5 && <>Vous placez des ordres limite et obtenez la moitié du spread. Réaliste sur des sous-jacents liquides, avec de la patience.</>}
            {fill === 0 && <>Exécution parfaite au milieu du marché. C'est le privilège du <strong>teneur de marché</strong> : il <em>encaisse</em> le spread au lieu de le payer. Hors de portée en retail — utile comme référence de ce que coûte réellement votre exécution.</>}
          </div>

          {/* Décomposition par jambe : l'asymétrie rendue visible */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, marginBottom: 14 }}>
            {[
              { l: `Composants (${costModel.legs.length} jambes, long)`, v: costModel.comp, c: 'var(--neg-bright)' },
              { l: `Indice · ${base.indexEtf || base.indexSym} (short)`, v: costModel.index, c: 'var(--text-soft)' },
              { l: 'Asymétrie', v: null, c: 'var(--warn-bright)', txt: costModel.ratio != null ? `${costModel.ratio.toFixed(0)}× plus cher` : '—' },
            ].map(d => (
              <div key={d.l} style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '8px 10px' }}>
                <div style={{ font: '9px/1.3 var(--font-sans)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-dim)', marginBottom: 5 }}>{d.l}</div>
                <div style={{ font: '700 13px/1 var(--font-mono)', color: d.c }}>{d.txt || `−${dxN(d.v)} ${dxSym()}`}</div>
              </div>
            ))}
          </div>

          {/* Coût de la couverture Δ (spread actions/future) — inclus dans le total, petit mais réel. */}
          {costModel.hedgeCost > 0 && (
            <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', margin: '-4px 0 14px' }}>
              Dont <strong style={{ color: 'var(--text-soft)' }}>couverture Δ</strong> : −{dxN(costModel.hedgeCost)} {dxSym()} <span style={{ color: 'var(--text-dim)' }}>(spread des actions/future de couverture · ~4 bps estimé — faible mais réel, désormais compté)</span>
            </div>
          )}

          {/* ── LE seuil de rentabilité ── */}
          {costModel.be && implRho != null ? (
            costModel.be.reachable ? (() => {
              const pct = costModel.needPct;
              const tone = pct == null ? 'var(--text-soft)' : pct >= 80 ? 'var(--neg-bright)' : pct >= 50 ? 'var(--warn-bright)' : 'var(--pos-bright)';
              return (
                <div style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 14 }}>
                  <div style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 8 }}>Seuil de rentabilité</div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', font: 'var(--type-body-sm)', color: 'var(--text-soft)', marginBottom: 5 }}>
                    <span>Le marché price la corrélation à</span>
                    <strong style={{ font: '600 12px/1 var(--font-mono)', color: 'var(--text)' }}>{implRho.toFixed(3)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', font: 'var(--type-body-sm)', color: 'var(--text-soft)', marginBottom: 5 }}>
                    <span>Pour couvrir le spread, elle doit se réaliser sous</span>
                    <strong style={{ font: '600 12px/1 var(--font-mono)', color: tone }}>{costModel.be.rho.toFixed(3)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', font: '700 12px/1 var(--font-mono)', marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border-subtle)' }}>
                    <span style={{ color: 'var(--text-soft)' }}>Prime de corrélation à capturer</span>
                    <span style={{ color: tone }}>{costModel.needPremiumPts.toFixed(1)} pts</span>
                  </div>
                  {costModel.nEff < 12 && (
                    <div style={{ font: 'var(--type-caption)', color: 'var(--warn)', marginTop: 8, lineHeight: 1.5 }}>
                      Panier concentré : <strong>{costModel.nEff.toFixed(1)} titres effectifs</strong>. Ce seuil ne porte que sur la jambe indice ; avec si peu de titres, le résultat dépendra surtout de ce que fera chacun d'eux. Une vraie dispersion en demande une trentaine.
                    </div>
                  )}
                  {pct != null && costModel.baseline && (
                    <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', marginTop: 8, lineHeight: 1.5 }}>
                      {pct >= 80
                        ? <>C'est une prime au <strong style={{ color: tone }}>~{Math.round(pct)}ᵉ percentile</strong> de son historique {costModel.baseline.window} — il faudrait un régime de corrélation <strong>exceptionnellement généreux</strong> rien que pour rentrer dans vos frais. La prime médiane est de {costModel.medianPremiumPts} pts.</>
                        : pct >= 50
                          ? <>C'est une prime au <strong style={{ color: tone }}>~{Math.round(pct)}ᵉ percentile</strong> de son historique {costModel.baseline.window} — au-dessus de la médiane ({costModel.medianPremiumPts} pts) : le spread exige un régime plus favorable que la normale.</>
                          : <>C'est une prime au <strong style={{ color: tone }}>~{Math.round(pct)}ᵉ percentile</strong> de son historique {costModel.baseline.window} — sous la médiane ({costModel.medianPremiumPts} pts) : le coût reste franchissable dans un régime ordinaire.</>}
                      {' '}<button onClick={() => onNav && onNav('correlation')} style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'var(--accent)', cursor: 'pointer', textDecoration: 'underline' }}>Voir la prime du jour dans le Correlation Lab →</button>
                    </div>
                  )}
                </div>
              );
            })() : (
              <WarningPanel tone="neg" title="Le spread ne peut pas être couvert">
                Même si la corrélation tombait à <strong>zéro</strong> — les composants bougeant chacun totalement de leur côté, le meilleur cas absolu pour une dispersion — l'indice ne perdrait que <strong>{costModel.maxCapturePts != null ? costModel.maxCapturePts.toFixed(1) : '—'} points de volatilité</strong>, alors que votre spread en coûte <strong>{costModel.volPts.toFixed(1)}</strong>.
                Ce panier, à cette échéance et avec cette exécution, est perdant <strong>par construction</strong> : aucun scénario de marché ne le rend gagnant.
                {' '}Les trois leviers : allonger l'échéance (le spread d'un composant se resserre de ~12 % à 30 j à ~7 % à 90 j), ne garder que les noms les plus liquides, et travailler vos ordres au lieu de traverser le marché.
              </WarningPanel>
            )
          ) : !costModel.vegaBalanced ? (
            sizing === 'vega_neutral' ? (
            <WarningPanel tone="warn" title="Rééquilibrez le vega pour obtenir un seuil de rentabilité">
              Le vega net de la position est de <strong>{fmtS(sized.netVega)} {dxSym()}/1%</strong> face à {dxN(sized.idxVega)} {dxSym()}/1% sur la jambe indice : le panier est loin d'être neutre. Son P&L serait piloté par la <strong>volatilité des composants</strong>, pas par la corrélation — la dispersion n'est plus le pari.
              {' '}Le seuil de rentabilité, qui mesure ce que la corrélation doit vous rapporter, n'aurait donc aucun sens ici.
              <div style={{ marginTop: 8 }}>
                Cause habituelle : chaque jambe reçoit au minimum 1 contrat, donc {sized.comps.length} composants face à {nIndex} lot{nIndex > 1 ? 's' : ''} d'indice pèsent bien plus lourd que lui. <strong>Augmentez le nombre de lots indice</strong> (vers {Math.max(1, Math.round(sized.compVega / (sized.idxVega / Math.max(1, nIndex))))} environ) jusqu'à ce que le vega net repasse près de zéro.
              </div>
            </WarningPanel>
            ) : (
            <div style={{ padding: '12px 16px', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', font: 'var(--type-caption)', color: 'var(--text-muted)', lineHeight: 1.55 }}>
              Structure <strong style={{ color: 'var(--text-soft)' }}>{({ gamma_flat: 'gamma-flat', theta_flat: 'theta-flat', premium_neutral: 'premium-neutral', equal_weight: '1 lot' }[sizing]) || sizing}</strong> : le vega net n'est pas nul <strong>par choix</strong> — le pari n'est pas la corrélation pure. Le seuil de rentabilité (calculé pour une structure vega-neutre) ne s'applique donc pas ici. Le <strong>coût d'exécution</strong> plus haut, lui, reste valide.
            </div>
            )
          ) : (
            <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>
              Seuil de rentabilité indisponible : la corrélation implicite de {base.indexSym} n'est pas mesurable.
            </div>
          )}

          {/* Provenance — le coût affiché est-il réel ou historique ? */}
          <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 10, lineHeight: 1.5 }}>
            Spreads : <strong style={{ color: costModel.nLive > 0 ? 'var(--pos-bright)' : 'var(--text-dim)' }}>{costModel.nLive} réel{costModel.nLive > 1 ? 's' : ''} (en séance)</strong>
            {costModel.nHist > 0 && <> · {costModel.nHist} estimé{costModel.nHist > 1 ? 's' : ''} sur notre historique 2022-2026 (pas de mesure récente en séance)</>}.
            {' '}Mesurés à ~30 j puis rapportés à {duration} j par la déformation constatée du spread avec l'échéance.
            {costModel.premiumBurn != null && costModel.premiumBurn > 0 && <> Ce coût représente <strong style={{ color: 'var(--warn-bright)' }}>{Math.round(costModel.premiumBurn * 100)} %</strong> de la prime nette encaissée.</>}
          </div>

          {mode === 'Débutant' && (
            <div style={{ marginTop: 12 }}>
              <BeginnerExplanationBox>
                Le <strong>spread</strong> est l'écart entre le prix d'achat et le prix de vente d'une option : c'est la commission invisible du teneur de marché. Sur un indice comme {base.indexEtf || base.indexSym} il est minuscule (~0,6 % du prix du straddle), mais sur une action individuelle il est bien plus large (~12 % en moyenne). Or une dispersion <strong>achète</strong> les options chères à traiter et <strong>vend</strong> l'option bon marché — vous franchissez donc l'écart dans le mauvais sens sur chaque jambe. Le « seuil de rentabilité » vous dit combien la corrélation doit vous donner rien que pour rembourser ça.
              </BeginnerExplanationBox>
            </div>
          )}
        </div>
      ))}

      {/* Filet anti-écrasement : en embarqué, l'effet ci-dessus a déjà persisté —
          c'est donc ICI que l'utilisateur apprend qu'il a remplacé quelque chose. */}
      {window.DXPrevStrategyBand && listId && (
        <window.DXPrevStrategyBand listId={listId} addToast={addToast} onRestored={s => {
          // Réaligne les réglages affichés sur la stratégie restaurée.
          setNIndex(s.nIndex || 1);
          setSizing(s.sizingMethod || 'vega_neutral');
          if (s.weightBasis) setWeightBasis(s.weightBasis);
          setDeltaHedge(s.deltaHedge || 'none');
          setSavedTick(t => t + 1);
        }} />
      )}

      {/* ── Actions (mode autonome ; en embarqué le Builder gère le flux) ── */}
      {embedded ? (
        <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>
          La répartition est enregistrée automatiquement — l'étape « Risque » et le Risk Lab l'utiliseront.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <button onClick={() => save(false)} style={{ font: '600 13px/1 var(--font-sans)', padding: '11px 22px', borderRadius: 'var(--radius)', border: 'none', background: 'var(--accent)', color: '#fff', cursor: 'pointer' }}>
              Enregistrer la stratégie
            </button>
            <button onClick={() => save(true)} style={{ font: '600 13px/1 var(--font-sans)', padding: '11px 18px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>
              Enregistrer puis ouvrir le Risk Lab →
            </button>
            {/* Télécharger / importer une stratégie (.json) — réservé Pro (comme le
                partage : sinon le fichier contourne le partage réservé à Pro). */}
            {isProUser ? (
              <button onClick={exportStrategy} style={{ font: '600 13px/1 var(--font-sans)', padding: '11px 18px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>
                ↓ Télécharger (.json)
              </button>
            ) : (
              <button onClick={() => onNav && onNav('pricing')} title="Téléchargement réservé à l'offre Pro"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 7, font: '600 13px/1 var(--font-sans)', padding: '11px 16px', borderRadius: 'var(--radius)', border: '1px dashed var(--border-strong)', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}>
                🔒 Télécharger (.json)
                <span style={{ font: '600 9px/1 var(--font-mono)', padding: '2px 6px', borderRadius: 8, background: 'var(--accent-soft)', color: 'var(--accent-hover)', border: '1px solid var(--accent-border)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Pro</span>
              </button>
            )}
            {isProUser ? (
              <label style={{ font: '600 13px/1 var(--font-sans)', padding: '11px 18px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>
                ↑ Importer une stratégie
                <input type="file" accept=".json,application/json" style={{ display: 'none' }}
                  onChange={e => { const f = e.target.files && e.target.files[0]; if (f) importStrategy(f); e.target.value = ''; }} />
              </label>
            ) : (
              <button onClick={() => onNav && onNav('pricing')} title="Import réservé à l'offre Pro"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 7, font: '600 13px/1 var(--font-sans)', padding: '11px 16px', borderRadius: 'var(--radius)', border: '1px dashed var(--border-strong)', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}>
                🔒 Importer une stratégie
                <span style={{ font: '600 9px/1 var(--font-mono)', padding: '2px 6px', borderRadius: 8, background: 'var(--accent-soft)', color: 'var(--accent-hover)', border: '1px solid var(--accent-border)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Pro</span>
              </button>
            )}
            {/* Export IBKR (Risk Navigator · What-If) — réservé Pro */}
            {isProUser ? (
              <button onClick={() => { save(false); setIbkrOpen(true); }} title="Générer un CSV importable dans le Risk Navigator de TWS (What-If)"
                style={{ font: '600 13px/1 var(--font-sans)', padding: '11px 18px', borderRadius: 'var(--radius)', border: '1px solid var(--accent)', background: 'transparent', color: 'var(--accent-hover)', cursor: 'pointer' }}>
                ⇪ Exporter vers IBKR (What-If)
              </button>
            ) : (
              <button onClick={() => onNav && onNav('pricing')} title="Export IBKR réservé à l'offre Pro — cliquez pour la découvrir"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 7, font: '600 13px/1 var(--font-sans)', padding: '11px 16px', borderRadius: 'var(--radius)', border: '1px dashed var(--border-strong)', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}>
                🔒 Exporter vers IBKR
                <span style={{ font: '600 9px/1 var(--font-mono)', padding: '2px 6px', borderRadius: 8, background: 'var(--accent-soft)', color: 'var(--accent-hover)', border: '1px solid var(--accent-border)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Pro</span>
              </button>
            )}
            {canShare && (isProUser ? (
              <button onClick={() => { save(false); setShareOpen(true); }}
                style={{ font: '600 13px/1 var(--font-sans)', padding: '11px 18px', borderRadius: 'var(--radius)', border: '1px solid var(--accent)', background: 'transparent', color: 'var(--accent-hover)', cursor: 'pointer' }}>
                🔗 Partager la construction
              </button>
            ) : (
              <button onClick={() => onNav && onNav('pricing')} title="Partage réservé à l'offre Pro — cliquez pour la découvrir"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 7, font: '600 13px/1 var(--font-sans)', padding: '11px 16px', borderRadius: 'var(--radius)', border: '1px dashed var(--border-strong)', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}>
                🔒 Partager la construction
                <span style={{ font: '600 9px/1 var(--font-mono)', padding: '2px 6px', borderRadius: 8, background: 'var(--accent-soft)', color: 'var(--accent-hover)', border: '1px solid var(--accent-border)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Pro</span>
              </button>
            ))}
            {savedTick > 0 && !importMsg && (
              <span style={{ font: 'var(--type-body-sm)', color: 'var(--pos-bright)', display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ font: '700 13px/1 var(--font-mono)' }}>✓</span> Stratégie enregistrée — le Risk Lab l'utilisera.
              </span>
            )}
          </div>
          {importMsg && (
            <div style={{ font: 'var(--type-body-sm)', color: importMsg.tone === 'ok' ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>
              {importMsg.tone === 'ok' ? '✓ ' : '✗ '}{importMsg.text}
            </div>
          )}
        </div>
      )}

      {/* Prime de risque / queue de krach — tout en bas, une fois le trade dimensionné : c'est le
          moment où l'utilisateur décide, donc le moment où il doit savoir ce qu'il vend. Masqué en
          embarqué (le Builder a son propre fil de lecture). */}
      {!embedded && window.DXTailWarning && <window.DXTailWarning mode={mode} />}

      {shareOpen && window.ShareDialog && shareList && (
        <window.ShareDialog list={shareList} kind="construction" onClose={() => setShareOpen(false)} addToast={addToast} />
      )}
      {ibkrOpen && window.IbkrExportDialog && (
        <window.IbkrExportDialog strategy={buildStrategy()} onClose={() => setIbkrOpen(false)} />
      )}
    </div>
  );
}

window.Construction = Construction;
