/* ─── OpportunityFinder (Pro) : auto-chercheur d'opportunités de dispersion ───
   Cherche les meilleurs paniers d'un indice en combinant le score de dispersion
   par action et la prime de corrélation du panier. Recherche HEURISTIQUE (glouton
   + échanges), pas exhaustive : la matrice de corrélation est récupérée UNE fois
   (endpoint /api/correlation), puis des milliers de paniers sont évalués en local.
   Résultats indicatifs sur données différées/estimées — à valider manuellement. */

const OPP_POOL_MAX = 25;     // vivier max (= limite de l'endpoint de corrélation)
const OPP_SIZE_MIN = 5;

/* ── Porte de coût : ne proposer que des paniers EXÉCUTABLES ────────────────
   Le score classe la qualité BRUTE d'un composant. Il ne connaît pas le coût —
   et c'est délibéré : mettre le coût DANS le score dégrade son pouvoir de
   classement (testé), et la forme de V2 a été backtestée sans lui. On ne touche
   donc pas au score : on restreint l'UNIVERS auquel il s'applique.

   Sans cette porte, l'auto-chercheur proposait les noms les plus volatils de
   l'indice — précisément ceux dont les options coûtent le plus cher. Mesuré sur
   la table ThetaData : un panier « vol maximale » coûte 6,3 points de vol
   round-trip, quand la prime de dispersion disponible plafonne vers 3-4 points.
   Ces paniers étaient donc perdants par construction, quoi que fasse le marché.

   Seuil : 2 points de vol. Mesuré comme la zone où la couverture du spread est
   maximale (31 % contre 21-24 % sans porte) — ce n'est PAS la rentabilité, mais
   c'est le meilleur arbitrage constatable entre prime et coût.

   Un nom ABSENT de la table passe la porte : sans mesure, pas de verdict (même
   règle que le panneau de coût). Et si la porte laisse trop peu de noms, elle est
   levée plutôt que de casser la recherche. */
const OPP_COST_GATE = 2.0;   // coût round-trip max, en points de vol
// Le coût dépend de l'ÉCHÉANCE : la table le mesure aux tenors [30, 60, 90] j, et
// une option longue coûte nettement moins cher par point de vol (AAPL : 0,86 à
// 30 j contre 0,54 à 60 j). Lire systématiquement la colonne 30 j écartait 115
// noms sur 509 (23 %) à l'horizon 60 — tous dans le sens « exclus à tort », donc
// un vivier 3× trop petit. Même correspondance que api/stocks/auto-score.js.
const oppTenorIdx = d => (d <= 45 ? 0 : d <= 75 ? 1 : 2);
const oppCostOf = (t, duration) => {
  const e = (window.DXCostComp || {})[t];
  const c = e && Array.isArray(e.cv) ? e.cv[oppTenorIdx(duration || 30)] : null;
  return (typeof c === 'number' && isFinite(c) && c > 0) ? c : null;
};
const OPP_SIZE_MAX = 20;
const OPP_TOP = 5;           // nombre d'opportunités affichées
const _oppCache = {};        // index -> { at, results, ctx }

// Poids de l'objectif « mix équilibré » (ajustables).
const W_PRIME = 0.45, W_SCORE = 0.30, W_DIV = 0.15, W_OVERFIT = 0.10;

/* ── Échelle du score : ramener le modèle ACTIF sur l'échelle V1 ──────────────
   W_SCORE et la constante de centrage d'`oppScoreOf` ont été calibrés en juillet
   2026 sur la distribution de V1 (médiane 46, panier retenu ≈ 60). Sous V2 la
   distribution n'a plus rien à voir — médiane 5, vivier top-25 à 17,5 — et ces
   constantes deviennent fausses sans que rien ne le signale :

     • le score d'opportunité AFFICHÉ perdait 9 à 27 points selon la seule TAILLE
       du panier (amplitude 17,5 pts contre 7,6 en V1) ;
     • dans l'objectif, l'avantage mécanique des petits paniers passait de +0,038
       à +0,088 alors que le contrepoids `sizePen` vaut 0,0375 — soit un garde-fou
       anti-surajustement 2,3× trop faible, et un finder qui préfère
       systématiquement les petits paniers.

   Plutôt que d'inventer une seconde table de constantes par modèle, on réutilise
   la calibration que le serveur PUBLIE déjà : `score_thresholds`. Les seuils de
   V2 (62/19) ont été calés pour reproduire les proportions de V1 (75/55) — ce
   sont donc deux points d'ancrage équivalents d'un modèle à l'autre, et une
   interpolation linéaire entre eux transporte n'importe quelle échelle vers
   celle de V1. Sur V1 la transformation est l'IDENTITÉ exacte (55↦55, 75↦75) :
   aucun changement de comportement, par construction.

   Vérifié sur les 13 138 observations mesurées (backtest/*_scored.csv) :
   l'amplitude de taille de V2 revient à 8,1 pts (V1 : 7,6) et l'équilibre de
   l'objectif à +0,003 (V1 : +0,000). */
const OPP_REF = { fort: 75, mod: 55 };   // échelle de référence = V1
function oppScaler(thresholds) {
  const th = thresholds && thresholds.fort > thresholds.mod ? thresholds : OPP_REF;
  const span = (OPP_REF.fort - OPP_REF.mod) / (th.fort - th.mod);
  return x => OPP_REF.mod + (x - th.mod) * span;
}

/* Bornes de la corrélation implicite. Atteindre l'une d'elles n'est PAS une
   mesure : c'est la formule qui sort de son domaine (typiquement quand l'IV de
   l'indice est très éloignée de celles des composants). La valeur rendue ne
   contient alors aucune information — d'où oppSaturated, qui permet de refuser
   de s'en servir plutôt que de la traiter comme un chiffre de marché. */
const OPP_RHO_MIN = 0.05, OPP_RHO_MAX = 0.95;
const oppSaturated = r => r == null || r <= OPP_RHO_MIN + 1e-9 || r >= OPP_RHO_MAX - 1e-9;

// Corrélation implicite d'un panier (formule CBOE) — miroir navigateur de
// api/_lib/dispersion-math.js. names = [{ w, sigma }], w normalisés ici, σ décimal.
function oppImpliedCorr(sigmaI, names) {
  const valid = names.filter(n => n.w > 0 && n.sigma > 0);
  if (!(sigmaI > 0) || valid.length < 2) return null;
  const wsum = valid.reduce((s, n) => s + n.w, 0) || 1;
  let A = 0, B = 0;
  for (const n of valid) { const w = n.w / wsum; A += w * n.sigma; B += w * w * n.sigma * n.sigma; }
  const denom = A * A - B;
  if (denom <= 1e-9) return null;
  return Math.max(OPP_RHO_MIN, Math.min(OPP_RHO_MAX, (sigmaI * sigmaI - B) / denom));
}

// Évalue un panier (liste de tickers) : prime, score, diversification, objectif.
// Une dispersion se dimensionne au VEGA, et l'auto-chercheur donne à chaque jambe la même part du vega
// (cf. oppRisk) : toutes les moyennes du panier sont donc équipondérées — comme la ρ réalisée de
// l'écran « liste » et du Correlation Lab. Pondérer par le vega PAR ACTION, comme avant, donnait
// vingt fois plus de poids à un titre à 1 300 $ qu'à un titre à 65 $.
function oppEval(members, ctx) {
  const k = members.length;
  let rnum = 0;
  for (let i = 0; i < k; i++) for (let j = i + 1; j < k; j++) rnum += ctx.corr[members[i]][members[j]];
  const rhoReal = k > 1 ? rnum / (k * (k - 1) / 2) : 0;

  // ρ implicite de CE panier (formule CBOE), si toutes ses IV sont RÉELLES. Une IV déduite de la
  // volatilité historique rendrait une « corrélation implicite » qui n'est que du réalisé déguisé.
  const rhoImpl = members.every(m => ctx.iv[m] > 0)
    ? oppImpliedCorr(ctx.sigmaIdx, members.map(m => ({ w: 1, sigma: ctx.iv[m] / 100 }))) : null;
  /* ── RÉFÉRENCE DE LA PRIME : l'ancre de l'INDICE ───────────────────────────
     ρ_impl est le prix que le marché met sur la corrélation de l'INDICE — pas une
     propriété des 5 à 20 noms qu'on vient de sélectionner. La calculer sur le
     sous-panier est la MÊME erreur que celle retirée du scoring : la formule CBOE
     suppose que le panier EST l'indice, ce qu'un sous-panier n'est pas. Elle se
     trompait dans les deux sens selon l'indice :
       · NDX : ρ_impl sous-panier ≈ 0,73 contre 0,298 d'ancre réelle → prime
         affichée de 73 points, absurde mais sans jamais toucher de borne ;
       · SPX : elle s'effondre sous la borne basse (σ_indice 14,7 % contre 31,4 %
         de médiane composants — le S&P est bien plus diversifié que le Nasdaq)
         → clamp → « n.d. » sur la plupart des petits paniers.
     Mesuré sur 45 dates, ρ réalisée du panier APRÈS l'entrée (model-free) :
       NDX 0,161 → 0,086 · t Newey-West −4,52 · t sans recouvrement −2,89 (n=8)
       SPX 0,164 → 0,122 · t Newey-West −2,05 · t sans recouvrement −0,54 (n=8)
     NDX passe les deux corrections ALORS QU'IL NE SATURAIT JAMAIS : le gain ne
     vient donc pas de la disparition du clamp, mais bien d'une meilleure
     référence. SPX seul ne serait pas concluant — à revérifier sur l'échantillon
     2020 (krach) en cours de collecte.
     Repli : sans ancre d'indice connue, on garde le calcul sur le panier ET son
     garde-fou de saturation. Ni l'un ni l'autre (CAC, DAX) → prime « n.d. ». */
  const rhoImplRef = ctx.rhoImplIndex != null ? ctx.rhoImplIndex : rhoImpl;
  // Une ancre d'indice est toujours dans le domaine de la formule : la saturation
  // ne concerne que le repli sur sous-panier.
  const rhoSaturated = ctx.rhoImplIndex != null ? false : oppSaturated(rhoImpl);
  const prime = rhoImplRef != null ? (rhoImplRef - rhoReal) * 100 : null;

  const avgScore = members.reduce((s, m) => s + (ctx.score[m] || 0), 0) / k;
  // Ramené sur l'échelle V1 : c'est ce niveau-là que W_SCORE et le centrage
  // d'oppScoreOf savent lire (cf. oppScaler). Identité sous V1.
  const scale = ctx.scale || (x => x);
  const avgScaled = scale(avgScore);

  const diversification = 1 - Math.max(0, rhoReal);
  const sizePen = Math.max(0, (8 - k)) / 8;   // paniers < 8 légèrement pénalisés (anti-sur-optimisation)
  // Une prime issue d'une ρ implicite saturée ne rapporte rien : on ne classe pas
  // sur un artefact. Les autres termes (score, diversification, taille) continuent
  // de départager ces paniers normalement.
  const objective = W_PRIME * (rhoSaturated ? 0 : prime / 15) + W_SCORE * (avgScaled / 100) + W_DIV * diversification - W_OVERFIT * sizePen;
  // `rhoImpl` = valeur du sous-panier, conservée à titre informatif ; `rhoImplRef`
  // = celle qui a RÉELLEMENT servi à la prime, et donc celle qu'affiche l'écran.
  return { members: members.slice(), k, rhoReal, rhoImpl, rhoImplRef, rhoSaturated, prime, avgScore, avgScaled, diversification, objective };
}

// Glouton (départ = seed) puis échanges locaux, pour une taille k donnée.
function oppSearchSize(k, pool, ctx, seed) {
  let basket = [seed[0]];
  while (basket.length < k) {
    let best = null, bestObj = -Infinity;
    for (const c of pool) {
      if (basket.includes(c)) continue;
      const obj = oppEval([...basket, c], ctx).objective;
      if (obj > bestObj) { bestObj = obj; best = c; }
    }
    if (best == null) break;
    basket.push(best);
  }
  let improved = true, guard = 0, curObj = oppEval(basket, ctx).objective;
  while (improved && guard++ < 24) {
    improved = false;
    for (let bi = 0; bi < basket.length; bi++) {
      for (const c of pool) {
        if (basket.includes(c)) continue;
        const trial = basket.slice(); trial[bi] = c;
        const obj = oppEval(trial, ctx).objective;
        if (obj > curObj + 1e-9) { basket = trial; curObj = obj; improved = true; }
      }
    }
  }
  return oppEval(basket, ctx);
}

// Meilleur panier de CHAQUE taille 5..20, puis un par TRANCHE de taille pour
// garantir la diversité (sinon le « top par objectif » ne renvoie que des petits
// paniers : score moyen + prime sont mécaniquement plus élevés sur peu d'actions).
const OPP_BUCKETS = [[5, 7], [8, 10], [11, 13], [14, 16], [17, 20]];
function oppFind(ctx) {
  const byScore = ctx.pool.slice().sort((a, b) => (ctx.score[b] || 0) - (ctx.score[a] || 0));
  const kmax = Math.min(OPP_SIZE_MAX, ctx.pool.length);
  const bestPerK = {};
  for (let k = OPP_SIZE_MIN; k <= kmax; k++) {
    const cands = [oppSearchSize(k, ctx.pool, ctx, byScore)];
    if (byScore.length > k + 2) cands.push(oppSearchSize(k, ctx.pool, ctx, byScore.slice(2)));
    cands.sort((a, b) => b.objective - a.objective);
    bestPerK[k] = cands[0];
  }
  const seen = new Set(), picked = [];
  for (const [lo, hi] of OPP_BUCKETS) {
    let best = null;
    for (let k = lo; k <= Math.min(hi, kmax); k++) {
      const r = bestPerK[k];
      if (r && (!best || r.objective > best.objective)) best = r;
    }
    if (best) {
      const key = best.members.slice().sort().join(',');
      if (!seen.has(key)) { seen.add(key); picked.push(best); }
    }
  }
  picked.sort((a, b) => b.objective - a.objective);   // meilleure opportunité en tête
  return picked.slice(0, OPP_TOP);
}

// 62 = niveau typique du panier retenu SUR L'ÉCHELLE V1. On centre donc sur
// `avgScaled` (déjà ramené à cette échelle), pas sur le score brut du modèle
// actif — sinon sous V2 le nombre affiché chute de 9 à 27 points selon la seule
// taille du panier. Identique à l'existant quand V1 est actif.
function oppScoreOf(o) {
  const avg = o.avgScaled != null ? o.avgScaled : o.avgScore;
  // Même règle que l'objectif : une prime issue d'une ρ implicite saturée n'entre
  // pas dans le nombre affiché. Le score repose alors sur la seule qualité des
  // composants — moins informatif, mais pas faux.
  const prime = o.rhoSaturated ? 0 : o.prime;
  return Math.max(0, Math.min(100, Math.round(50 + prime * 2.2 + (avg - 62) * 0.6)));
}

// Cache module des backtests (à la demande, lourd) : clé = panier+indice+horizon.
const _btCache = {};
function btKey(members, index, dur) { return index + '|' + dur + '|' + members.slice().sort().join(','); }

// Stats d'un ensemble de fenêtres (primes captées, en pts) : nombre, réussite, moyenne et son erreur-type.
function btStatsOf(edges) {
  const n = edges.length;
  if (!n) return { n: 0, hit: 0, avg: 0, se: 0 };
  const avg = edges.reduce((a, b) => a + b, 0) / n;
  const se = n > 1 ? Math.sqrt(edges.reduce((a, e) => a + (e - avg) ** 2, 0) / (n - 1) / n) : Infinity;
  return { n, hit: Math.round(edges.filter(e => e > 0).length / n * 100), avg, se };
}

// Mini courbe d'équité (prime cumulée capturée) en SVG, largeur fluide.
function BtChart({ pts }) {
  if (!pts || pts.length < 2) return null;
  const W = 560, H = 92, P = 6;
  const min = Math.min(0, ...pts), max = Math.max(0, ...pts);
  const range = (max - min) || 1;
  const x = i => P + (i / (pts.length - 1)) * (W - 2 * P);
  const y = v => P + (1 - (v - min) / range) * (H - 2 * P);
  const d = pts.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const up = pts[pts.length - 1] >= 0;
  const col = up ? 'var(--pos-bright)' : 'var(--neg-bright)';
  const area = `${d} L${x(pts.length - 1).toFixed(1)},${y(0).toFixed(1)} L${x(0).toFixed(1)},${y(0).toFixed(1)} Z`;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ width: '100%', height: 92, display: 'block' }}>
      <path d={area} fill={col} opacity="0.08" />
      <line x1={P} y1={y(0).toFixed(1)} x2={W - P} y2={y(0).toFixed(1)} stroke="var(--border)" strokeWidth="1" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
      <path d={d} fill="none" stroke={col} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

async function oppGather(index, dur) {
  await window.DXStore.loadIndex(index);
  await window.DXStore.scoreIndex(index, dur);
  const d = window.DXStore.getIndexData(index) || {};
  const comps = d.components || [];
  const scores = window.DXStore.getScores(index, dur) || {};
  const scored = comps.map(c => c.ticker).filter(t => scores[t] != null).sort((a, b) => scores[b] - scores[a]);

  // Porte de coût AVANT le classement par score : on restreint l'univers aux noms
  // exécutables, puis le score choisit librement à l'intérieur. Le score lui-même
  // est inchangé (cf. OPP_COST_GATE).
  const tradable = scored.filter(t => { const c = oppCostOf(t, dur); return c == null || c <= OPP_COST_GATE; });
  const excluded = scored.length - tradable.length;
  // Fail-safe : une porte qui vide le vivier casserait la recherche pour les indices
  // dont les composants ne sont pas dans la table (NDX partiel, CAC, DAX). Mieux vaut
  // un résultat sans porte qu'aucun résultat — mais on le SIGNALE.
  const gateOn = tradable.length >= Math.max(OPP_SIZE_MIN * 2, 10);
  const poolTickers = (gateOn ? tradable : scored).slice(0, OPP_POOL_MAX);
  if (poolTickers.length < OPP_SIZE_MIN) throw new Error('pas assez d\'actions scorées pour cet indice — réessayez dans quelques secondes (scoring en cours).');
  const gate = { on: gateOn, excluded: gateOn ? excluded : 0, threshold: OPP_COST_GATE, scanned: scored.length };

  // Ancre CANONIQUE de l'indice — la même que celle qui a servi à scorer chaque nom, calculée sur le
  // panier COMPLET. C'est elle qui sert de référence à la prime (cf. oppEval).
  const S = window.DXStore;
  let rhoImplIndex = await S.resolveRhoImpl(index, dur).catch(() => null), anchorDur = dur;
  /* Repli d'ANCRE par HORIZON : à 60/90 j l'ancre peut ne pas se calculer (couverture insuffisante).
     Sans elle, la prime devient « n.d. » et l'objectif, perdant son terme de prime, retient des paniers
     dégénérés (5-7 noms ; constaté sur NDX à 60 j). La corrélation d'INDICE varie peu selon l'horizon
     → celle à 30 j reste une bonne référence. */
  if (rhoImplIndex == null && dur !== S.DEFAULT_DUR) { anchorDur = S.DEFAULT_DUR; rhoImplIndex = await S.resolveRhoImpl(index, anchorDur).catch(() => null); }
  const anchor = rhoImplIndex != null ? S.getAnchor(index, anchorDur) : null;

  const [corrData, volData, quotes] = await Promise.all([
    DXApi.getCorrelation(poolTickers, index),
    DXApi.getBatchVol(poolTickers, index),
    DXApi.batchQuotes(poolTickers),
  ]);
  if (!corrData) throw new Error('données de corrélation indisponibles — réessayez.');
  const corr = {};
  corrData.matrixTickers.forEach((a, i) => { corr[a] = {}; corrData.matrixTickers.forEach((b, j) => { corr[a][b] = corrData.matrix[i][j]; }); });
  // `iv` : IV RÉELLES seulement (celles qui fondent une corrélation implicite). `ivAny` : y compris
  // celles déduites de la volatilité historique (titres européens), pour le risque.
  const hv = {}, iv = {}, ivAny = {}, beta = {}, price = {}, sector = {};
  (volData?.results || []).forEach(r => {
    if (!r || r.error) return;
    hv[r.ticker] = r.hv30; ivAny[r.ticker] = r.iv_est; beta[r.ticker] = r.beta;
    if (r.iv_src !== 'hv_estimate') iv[r.ticker] = r.iv_est;
  });
  quotes.forEach(q => { price[q.ticker] = parseFloat(q.price) || null; });
  comps.forEach(c => { if (c.ticker) sector[c.ticker] = c.sector || 'Autre'; });
  // Un titre entre dans le vivier si TOUT est mesuré : score, volatilité, cours, et sa corrélation avec
  // chacun des autres. Une paire manquante valait auparavant 0,5, un cours manquant 100 $.
  let pool = corrData.matrixTickers.filter(t => ivAny[t] > 0 && price[t] > 0 && scores[t] != null);
  for (;;) {
    const holes = pool.map(a => pool.filter(b => corr[a][b] == null).length), worst = Math.max(0, ...holes);
    if (!worst) break;
    pool = pool.filter((_, i) => i !== holes.indexOf(worst));
  }
  if (pool.length < OPP_SIZE_MIN) throw new Error('vivier trop maigre (cours ou volatilités manquants) — réessayez.');
  const snap = d.snap || {};
  if (!(snap.etf_price > 0) || !(snap.iv_est > 0)) throw new Error('cours ou volatilité de l\'indice indisponibles — réessayez.');
  // Modèle de score actif (V1/V2) + convertisseur vers l'échelle V1, sur laquelle
  // W_SCORE et le centrage d'oppScoreOf ont été calibrés. Identité sous V1.
  const sm = window.DXStore.getScoreModel ? window.DXStore.getScoreModel(index, dur) : null;
  return {
    index, pool, corr, hv, iv, ivAny, beta, score: scores, price, sector, gate,
    sigmaIdx: (anchor && anchor.sigma_index > 0 ? anchor.sigma_index : snap.iv_source === 'estimated' ? 0 : snap.iv_est) / 100,
    scoreModel: sm ? sm.model : 'V1', scale: oppScaler(sm && sm.thresholds),
    rhoImplIndex, anchor, indexPrice: snap.etf_price, indexIV: snap.iv_est, indexEtf: snap.etf || index,
  };
}

// Risque INLINE : le moteur et les scénarios du Risk Lab (window.DXRisk) → mêmes chiffres. Position
// vega-neutre à parts égales, dont le moteur choisit la taille : à un seul contrat d'indice, le plancher
// d'un lot par titre rendait la position fortement acheteuse de volatilité.
function oppRisk(o, ctx, dur) {
  const R = window.DXRisk, volMap = {};
  o.members.forEach(t => { volMap[t] = { iv_est: ctx.ivAny[t], hv30: ctx.hv[t], beta: ctx.beta[t], sector: ctx.sector[t] }; });
  const m = R.buildRiskModel({
    tickers: o.members, priceMap: ctx.price, volMap, anchor: ctx.anchor, rhoReal: o.rhoReal,
    indexSym: ctx.index, indexPrice: ctx.indexPrice, indexIV: ctx.indexIV, duration: dur,
  });
  if (!m) return null;
  const totalContracts = m.perTicker.reduce((s, t) => s + t.nContracts, 0);
  const scen = R.SCENARIOS.map(s => ({ name: s.name, tone: s.tone, pnl: Math.round(R.scenarioPnL(m, R.scenarioParams(s, m)).total) }));
  const selloff = scen[0].pnl, disp = scen[1].pnl;
  const edgeRisk = selloff < 0 ? disp / Math.abs(selloff) : null;
  return { netVega: m.netVega, netTheta: m.netTheta, netDelta: m.netDelta, netPremium: m.netPremium, nIndex: m.nIndex, totalContracts, scen, edgeRisk, cost: oppCost(m, totalContracts, ctx.indexEtf, dur) };
}

// Coûts & capital d'entrée ESTIMÉS (les primes du moteur sont déjà en $ ×100).
// Débours net = prime des straddles longs − prime reçue du short indice.
// Exécution = fourchette bid/ask médiane 2022-2026 de CHAQUE jambe (js/lib/corr-cost-data.js, la table
// de Construction) + commissions ; null si une jambe n'a jamais été mesurée.
// Capital ≈ débours long + marge du short indice (naked straddle, ~15% notionnel).
function oppCost(m, totalContracts, indexEtf, dur) {
  const compPrem = m.compPrem, idxPrem = m.idxPrem;         // $ (long composants, short indice)
  const netDebit = compPrem - idxPrem;
  const spreadOf = t => window.DXCostComp?.[t]?.sp?.[oppTenorIdx(dur)] ?? null;
  const legs = [[indexEtf, idxPrem], ...m.perTicker.map(t => [t.ticker, t.greeks.premium * t.nContracts])];
  const spreadCost = legs.every(([t]) => spreadOf(t) != null) ? legs.reduce((s, [t, prem]) => s + prem * spreadOf(t) / 100, 0) : null;
  const commission = (totalContracts + m.nIndex) * 2 * 0.65;   // call + put par straddle, ~0,65 $/jambe à l'entrée
  const marginIdx = idxPrem + 0.15 * m.indexPrice * window.DXRisk.CONTRACT * m.nIndex;
  return { netDebit, execCost: spreadCost != null ? spreadCost + commission : null, marginIdx, capitalEst: netDebit + marginIdx };
}

function OpportunityFinder({ onNav, lists, addToast, pro, mode }) {
  const _fx = window.useCurrency ? window.useCurrency() : null;   // re-render au changement de devise
  const { MetricCard, Badge, BeginnerExplanationBox } = window.DispersionXDesignSystem_cb86be;
  const t = window.t || ((s) => s);   // pancarte d'accueil traduite (le reste du module reste en FR)
  const INDICES = ['SPX', 'NDX', 'DJI', 'CAC', 'DAX'];
  const DURATIONS = [{ v: 15, l: '15 jours' }, { v: 30, l: '30 jours' }, { v: 45, l: '45 jours' }, { v: 60, l: '60 jours' }];
  const [index, setIndex] = React.useState('SPX');
  const [duration, setDuration] = React.useState(30);
  const [running, setRunning] = React.useState(false);
  const [results, setResults] = React.useState(null);
  const [ctx, setCtx] = React.useState(null);
  const [error, setError] = React.useState('');
  const [bt, setBt] = React.useState({});   // i -> { open, loading, data, error }
  const [manageBusy, setManageBusy] = React.useState(false);
  const subscribed = !!(window.DXCloud && window.DXCloud.proSubscribed);
  async function manageSub() {
    setManageBusy(true);
    try { await window.DXCloud.openProPortal(); }
    catch (e) {
      const m = e && e.message === 'aucun_abonnement' ? 'Aucun abonnement Stripe (accès accordé manuellement).' : ('Portail indisponible : ' + (e && e.message ? e.message : ''));
      addToast && addToast(m, 'error'); setManageBusy(false);
    }
  }

  // Changer d'indice ou d'horizon efface les anciens résultats (pas de confusion).
  function clearResults() { setResults(null); setError(''); setCtx(null); setBt({}); }
  function pickIndex(s) { if (s !== index) { setIndex(s); clearResults(); } }
  function pickDur(d) { if (d !== duration) { setDuration(d); clearResults(); } }

  async function run(force) {
    setError(''); setRunning(true); setResults(null); setBt({});
    try {
      const key = index + '|' + duration;
      if (!force && _oppCache[key] && Date.now() - _oppCache[key].at < 10 * 60 * 1000) {
        setCtx(_oppCache[key].ctx); setResults(_oppCache[key].results); setRunning(false); return;
      }
      const c = await oppGather(index, duration);
      const found = oppFind(c);
      const withPrev = found.map(o => ({ ...o, risk: oppRisk(o, c, duration), opp: oppScoreOf(o) }));
      _oppCache[key] = { at: Date.now(), ctx: c, results: withPrev };
      setCtx(c); setResults(withPrev);
    } catch (e) { setError(e && e.message ? e.message : 'Recherche impossible.'); }
    finally { setRunning(false); }
  }

  async function createAndBuild(o) {
    try {
      const l = await DXApi.createList(`Opportunité ${index} · ${o.k} actions`, index, 'Générée par l\'auto-chercheur d\'opportunités');
      for (const t of o.members) { await DXApi.addListItem(l.id, t, null); }
      window.dispatchEvent(new CustomEvent('dx-lists-changed'));
      addToast && addToast('Liste créée — structure recommandée selon le régime.');
      // On passe par « Régime & Structure » AVANT la Construction : c'est lui qui
      // détermine la structure de dispersion adaptée au régime (theta-flat,
      // gamma-flat…). Aller droit à la Construction retombait sur le vega-neutre
      // par défaut, quel que soit le régime — le même parcours que le Builder,
      // dont l'étape « Structure » précède l'étape « Construction ».
      // L'échéance choisie ici est reportée jusqu'à la Construction.
      onNav('regime', { listId: l.id, duration });
    } catch (e) { addToast && addToast('Création impossible : ' + (e && e.message ? e.message : ''), 'error'); }
  }

  // Pré-remplit le journal depuis une opportunité (find → journal → suivi).
  function journalize(o) {
    onNav('journal', { prefill: { label: `Dispersion ${index} · ${o.k} actions`, index, tickers: o.members, horizon: duration, entry_prime: o.rhoSaturated ? null : Number(o.prime.toFixed(1)) } });
  }

  // Prime de corrélation passée de ce panier (à la demande).
  async function toggleBacktest(i, o) {
    const cur = bt[i];
    if (cur && cur.open) { setBt(p => ({ ...p, [i]: { ...p[i], open: false } })); return; }
    if (cur && (cur.data || cur.error)) { setBt(p => ({ ...p, [i]: { ...p[i], open: true } })); return; }
    const k = btKey(o.members, index, duration);
    if (_btCache[k]) { setBt(p => ({ ...p, [i]: { open: true, loading: false, data: _btCache[k], thr: 60 } })); return; }
    setBt(p => ({ ...p, [i]: { open: true, loading: true } }));
    try {
      const data = await DXApi.backtestDispersion(o.members, index, duration);
      if (data && data.unavailable) throw new Error(`Pas d'historique de corrélation implicite pour ${index} : ses composants n'ont pas d'options accessibles.`);
      if (!data || data.error || !data.cumulative) throw new Error(data && data.error ? 'Historique insuffisant pour ce panier.' : 'Backtest indisponible.');
      _btCache[k] = data;
      setBt(p => ({ ...p, [i]: { open: true, loading: false, data, thr: 60 } }));
    } catch (e) {
      const msg = e && /HTTP (4|5)\d\d/.test(e.message || '')
        ? 'Historique insuffisant ou indisponible pour ce panier (certaines valeurs sont cotées depuis trop peu de temps).'
        : (e && e.message ? e.message : 'Backtest impossible.');
      setBt(p => ({ ...p, [i]: { open: true, loading: false, error: msg } }));
    }
  }

  const fmtS = n => window.DXMoney ? window.DXMoney.value(n) : ((n >= 0 ? '+' : '−') + Math.abs(Math.round(n)).toLocaleString('fr-FR'));
  const dxSym = () => window.DXMoney ? window.DXMoney.symbol() : '$';
  const fmtP = n => (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(1);

  // ── Écran verrouillé (non Pro) : aperçu flouté + carte d'upsell partagée ──
  if (!pro) {
    // Mini-carte factice (aperçu grisé de ce que verrait un abonné).
    const ghostChip = t => <span key={t} style={{ font: '600 11px/1 var(--font-mono)', padding: '4px 9px', borderRadius: 999, background: 'var(--bg-elevated)', border: '1px solid var(--border)', color: 'var(--text-soft)' }}>{t}</span>;
    const ghostCard = (n, score, tickers, prime, avg, rho) => (
      <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 20, overflow: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)' }}>
          <div style={{ width: 46, height: 46, borderRadius: '50%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--accent-soft)', border: '1px solid var(--accent-border)', font: '700 16px/1 var(--font-mono)', color: 'var(--accent-hover)' }}>{score}</div>
          <div style={{ flex: 1, minWidth: 120 }}>
            <div style={{ font: 'var(--type-title)', color: 'var(--text)' }}>Opportunité #{n} · {tickers.length} actions</div>
            <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', marginTop: 2 }}>Score d'opportunité {score}/100</div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, auto)', gap: 18 }}>
            <div style={{ textAlign: 'right' }}><div style={{ font: 'var(--type-data)', color: 'var(--pos-bright)' }}>+{prime} pts</div><div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>Prime ρ</div></div>
            <div style={{ textAlign: 'right' }}><div style={{ font: 'var(--type-data)', color: 'var(--text)' }}>{avg}</div><div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>Score moy.</div></div>
            <div style={{ textAlign: 'right' }}><div style={{ font: 'var(--type-data)', color: 'var(--info)' }}>{rho}</div><div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>ρ réalisée</div></div>
          </div>
        </div>
        <div style={{ padding: '12px 20px', display: 'flex', gap: 6, flexWrap: 'wrap' }}>{tickers.map(ghostChip)}</div>
      </div>
    );
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {/* Titre net, en haut à gauche — cohérent avec les autres modules Pro */}
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
            <h1 style={{ font: 'var(--type-h1)', letterSpacing: 'var(--track-snug)', color: 'var(--text)', margin: 0 }}>Auto-chercheur d'opportunités</h1>
            <Badge tone="accent" size="sm">Pro</Badge>
          </div>
          <p style={{ font: 'var(--type-body)', color: 'var(--text-muted)', margin: 0, maxWidth: 820 }}>
            Teste des milliers de paniers pour trouver les meilleures dispersions — un aperçu de ce que Pro débloque.
          </p>
        </div>
        <div style={{ position: 'relative' }}>
          {/* Aperçu grisé/flouté de la fonction */}
          <div aria-hidden style={{ filter: 'blur(3.5px)', opacity: 0.5, pointerEvents: 'none', userSelect: 'none', display: 'flex', flexDirection: 'column', gap: 20 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {['SPX', 'NDX', 'DJI', 'CAC', 'DAX'].map((s, i) => (
                <span key={s} style={{ padding: '7px 14px', font: '700 12px/1 var(--font-mono)', borderRadius: 'var(--radius)', background: i === 0 ? 'var(--accent)' : 'var(--bg-elevated)', color: i === 0 ? '#fff' : 'var(--text-soft)', border: `1px solid ${i === 0 ? 'var(--accent)' : 'var(--border)'}` }}>{s}</span>
              ))}
            </div>
            {ghostCard(1, 78, ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL'], '9.4', 71, '0.34')}
            {ghostCard(2, 72, ['XOM', 'CVX', 'JPM', 'BAC', 'PFE'], '7.1', 67, '0.41')}
          </div>

          {/* Voile + cadenas */}
          <div style={{ position: 'absolute', inset: 0 }}>
            <div style={{ position: 'absolute', inset: 0, background: 'var(--bg-base)', opacity: 0.42 }} />
            <div style={{ position: 'relative', display: 'flex', justifyContent: 'center', paddingTop: 48 }}>
              <window.ProUpsellCard context="opportunities" onNav={onNav} addToast={addToast} />
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {window.DXGuide && (
        <window.DXGuide
          id="opportunities"
          title={t("L'auto-chercheur d'opportunités")}
          intro={t("Il fait le travail d'analyse à ta place : au lieu de tester des paniers à la main, il en explore des milliers et te classe les meilleures dispersions d'un indice.")}
          steps={[
            [t('Choisis un indice et un horizon'), t('SPX, NDX, DJI, CAC ou DAX, puis l’échéance de référence (15 à 60 jours).')],
            [t('Lance la recherche'), t('Le site évalue des milliers de paniers (5 à 20 actions) en combinant le score de dispersion de chaque action et la prime de corrélation du panier.')],
            [t('Compare les meilleures opportunités'), t('Chaque résultat affiche sa prime, sa diversification et un backtest historique de la prime de corrélation captée.')],
            [t('Ouvre-la pour l’affiner'), t('Un clic l’envoie en Construction — sizing vega-neutre et 3 scénarios de stress déjà calculés, comme au Risk Lab.')],
          ]}
        />
      )}
      {/* En-tête */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 260 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
            <h1 style={{ font: 'var(--type-h1)', letterSpacing: 'var(--track-snug)', color: 'var(--text)', margin: 0 }}>Auto-chercheur d'opportunités</h1>
            <Badge tone="accent" size="sm">Pro</Badge>
          </div>
          <p style={{ font: 'var(--type-body)', color: 'var(--text-muted)', margin: 0, maxWidth: 680 }}>
            Teste des milliers de paniers pour trouver les meilleures dispersions d'un indice : score de dispersion élevé + forte prime de corrélation + diversification.
          </p>
        </div>
        {subscribed && (
          <button onClick={manageSub} disabled={manageBusy} title="Résilier, changer de carte, factures"
            style={{ flexShrink: 0, font: '600 12px/1 var(--font-sans)', padding: '9px 14px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'var(--bg-elevated)', color: 'var(--text-soft)', cursor: manageBusy ? 'default' : 'pointer', opacity: manageBusy ? 0.7 : 1 }}>
            {manageBusy ? 'Ouverture…' : 'Gérer l\'abonnement'}
          </button>
        )}
      </div>

      {/* Bandeau honnête */}
      <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', padding: '10px 16px', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderLeft: '3px solid var(--info)', borderRadius: 'var(--radius-lg)', font: 'var(--type-body-sm)', color: 'var(--text-soft)' }}>
        <span style={{ color: 'var(--info)', font: '700 13px/1 var(--font-mono)', flexShrink: 0 }}>i</span>
        <span>Recherche <strong style={{ color: 'var(--text)' }}>indicative et non personnalisée</strong> sur données différées/estimées. Les paniers sont un <strong style={{ color: 'var(--text)' }}>point de départ à valider</strong> — pas une recommandation, pas un conseil en investissement, ni une garantie de gain.</span>
      </div>

      {/* Contrôles */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)' }}>Indice</span>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {INDICES.map(s => (
            <button key={s} onClick={() => pickIndex(s)} disabled={running}
              style={{ padding: '7px 14px', font: '700 12px/1 var(--font-mono)', borderRadius: 'var(--radius)', cursor: running ? 'default' : 'pointer',
                background: index === s ? 'var(--accent)' : 'var(--bg-elevated)', color: index === s ? '#fff' : 'var(--text-soft)', border: `1px solid ${index === s ? 'var(--accent)' : 'var(--border)'}` }}>{s}</button>
          ))}
        </div>
        <span style={{ font: 'var(--type-label)', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginLeft: 6 }}>Horizon</span>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {DURATIONS.map(o => (
            <button key={o.v} onClick={() => pickDur(o.v)} disabled={running} title={o.v + ' jours'}
              style={{ padding: '7px 12px', font: '600 12px/1 var(--font-sans)', borderRadius: 'var(--radius)', cursor: running ? 'default' : 'pointer',
                background: duration === o.v ? 'var(--accent)' : 'var(--bg-elevated)', color: duration === o.v ? '#fff' : 'var(--text-soft)', border: `1px solid ${duration === o.v ? 'var(--accent)' : 'var(--border)'}` }}>{o.l}</button>
          ))}
        </div>
        <button onClick={() => run(false)} disabled={running}
          style={{ marginLeft: 'auto', font: '600 13px/1 var(--font-sans)', padding: '10px 22px', borderRadius: 'var(--radius)', border: 'none', background: 'var(--accent)', color: '#fff', cursor: running ? 'default' : 'pointer', opacity: running ? 0.7 : 1 }}>
          {running ? 'Recherche…' : '⌕ Chercher les opportunités'}
        </button>
        {results && !running && (
          <button onClick={() => run(true)} title="Relancer avec des données fraîches"
            style={{ font: '600 12px/1 var(--font-sans)', padding: '10px 14px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>↻</button>
        )}
      </div>

      {/* Baromètre compact (le détail + alertes + earnings sont dans Marché Pro) */}
      {window.CorrelationBarometer && <window.CorrelationBarometer index={index} compact onNav={onNav} />}

      {error && (
        <div style={{ font: 'var(--type-body-sm)', color: 'var(--neg-bright)', background: 'var(--neg-soft)', border: '1px solid var(--neg)', borderRadius: 'var(--radius)', padding: '10px 14px' }}>{error}</div>
      )}

      {running && (
        window.DXLoader ? (
          <window.DXLoader title="Recherche des meilleures dispersions" pad={52} steps={[
            'Analyse du vivier d\'actions et de leurs scores…',
            'Construction de la matrice de corrélation…',
            'Recherche gloutonne des meilleurs paniers…',
            'Calcul de la prime de corrélation capturée…',
            'Sizing vega-neutre et stress-tests des candidats…',
          ]} />
        ) : (
          <div style={{ padding: 48, textAlign: 'center', color: 'var(--text-muted)', font: 'var(--type-body)' }}>
            Analyse du vivier, matrice de corrélation, recherche des meilleurs paniers…
          </div>
        )
      )}

      {!running && results && results.length === 0 && (
        <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)', font: 'var(--type-body-sm)', background: 'var(--bg-card)', border: '1px dashed var(--border)', borderRadius: 'var(--radius-lg)' }}>
          Aucune opportunité claire trouvée sur cet indice pour l'instant.
        </div>
      )}

      {/* Résultats */}
      {!running && results && results.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {results.map((o, i) => (
            <div key={i} style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 20, overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '16px 20px', borderBottom: '1px solid var(--border-subtle)', flexWrap: 'wrap' }}>
                <div style={{ width: 46, height: 46, borderRadius: '50%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--accent-soft)', border: '1px solid var(--accent-border)', font: '700 16px/1 var(--font-mono)', color: 'var(--accent-hover)' }}>
                  {o.opp}
                </div>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <div style={{ font: 'var(--type-title)', color: 'var(--text)' }}>Opportunité #{i + 1} · {o.k} actions</div>
                  <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)', marginTop: 2 }}>Score d'opportunité {o.opp}/100 · {index} · horizon {duration}j</div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, auto)', gap: 18 }}>
                  {/* ρ implicite collée à une borne (5 % / 95 %) : la formule est sortie de son
                      domaine, le chiffre ne mesure rien. On affiche « n.d. » plutôt qu'une valeur
                      d'apparence normale — et la prime qui en découle n'est pas montrée non plus. */}
                  <div style={{ textAlign: 'right' }} title={o.rhoSaturated
                    ? "Prime non calculable : la corrélation implicite de l'indice n'est pas mesurable (composants sans options accessibles, ou source momentanément injoignable)."
                    : `Prime de dispersion = ρ implicite de ${index} − ρ réalisée du panier. Positive = le marché price la corrélation plus cher que celle observée.`}>
                    <div style={{ font: 'var(--type-data)', color: o.rhoSaturated ? 'var(--text-dim)' : (o.prime >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)') }}>
                      {o.rhoSaturated ? 'n.d.' : (o.prime >= 0 ? '+' : '') + o.prime.toFixed(1) + ' pts'}
                    </div>
                    <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>Prime ρ</div>
                  </div>
                  {/* On montre la référence RÉELLEMENT utilisée pour la prime : l'ancre de
                      l'indice. La ρ implicite d'un sous-panier n'est pas une grandeur de
                      marché — la formule CBOE suppose que le panier EST l'indice. */}
                  <div style={{ textAlign: 'right' }} title={o.rhoSaturated
                    ? "Corrélation implicite non mesurable : aucune valeur fiable à afficher."
                    : `Corrélation implicite de ${index} à ${duration} j (formule CBOE, IV vega-pondérées) — le prix de marché de la corrélation, et la référence de la prime ci-contre.`}>
                    <div style={{ font: 'var(--type-data)', color: o.rhoSaturated ? 'var(--text-dim)' : 'var(--accent-hover)' }}>
                      {o.rhoSaturated ? 'n.d.' : ((o.rhoImplRef != null ? o.rhoImplRef : o.rhoImpl) * 100).toFixed(0) + '%'}
                    </div>
                    <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>ρ implicite</div>
                  </div>
                  <div style={{ textAlign: 'right' }} title="Score de dispersion moyen du panier, dans le modèle affiché.">
                    <div style={{ font: 'var(--type-data)', color: 'var(--text)' }}>{Math.round(o.avgScore)}</div>
                    <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>Score moy.</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ font: 'var(--type-data)', color: 'var(--info)' }}>{o.rhoReal.toFixed(2)}</div>
                    <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>ρ réalisée</div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                  {window.DXReport && (
                    <button onClick={() => window.DXReport.opportunity({ index, duration, o })} title="Rapport PDF de cette opportunité"
                      style={{ font: '600 12px/1 var(--font-sans)', padding: '10px 12px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>
                      Rapport
                    </button>
                  )}
                  <button onClick={() => journalize(o)} title="Enregistrer dans le journal de trades"
                    style={{ font: '600 12px/1 var(--font-sans)', padding: '10px 14px', borderRadius: 'var(--radius)', border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-soft)', cursor: 'pointer' }}>
                    Journaliser
                  </button>
                  <button onClick={() => createAndBuild(o)} title="Crée la liste, puis détermine la structure adaptée au régime avant de dimensionner"
                    style={{ font: '600 12px/1 var(--font-sans)', padding: '10px 16px', borderRadius: 'var(--radius)', border: 'none', background: 'var(--accent)', color: '#fff', cursor: 'pointer' }}>
                    Créer la liste & choisir la structure →
                  </button>
                </div>
              </div>
              <div style={{ padding: '12px 20px', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {o.members.map(t => (
                  <span key={t} style={{ font: '600 11px/1 var(--font-mono)', padding: '4px 9px', borderRadius: 999, background: 'var(--bg-elevated)', border: '1px solid var(--border)', color: 'var(--text-soft)' }}>{t}</span>
                ))}
              </div>
              {o.risk && (
                <div style={{ padding: '12px 20px 16px', display: 'flex', flexDirection: 'column', gap: 10, borderTop: '1px solid var(--border-subtle)' }}>
                  <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'baseline', font: 'var(--type-caption)', color: 'var(--text-muted)' }}>
                    <span>Construction vega-neutre : <strong style={{ color: 'var(--text-soft)' }}>{o.risk.totalContracts}</strong> contrats long · {o.risk.nIndex} indice short</span>
                    <span>Vega net <strong style={{ color: Math.abs(o.risk.netVega) < 60 ? 'var(--pos-bright)' : 'var(--warn)' }}>{fmtS(o.risk.netVega)} {dxSym()}/1%</strong></span>
                    <span>Theta <strong style={{ color: 'var(--text-soft)' }}>{fmtS(o.risk.netTheta)} {dxSym()}/j</strong></span>
                    <span>Prime <strong style={{ color: o.risk.netPremium >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)' }}>{fmtS(o.risk.netPremium)} {dxSym()}</strong></span>
                    {o.risk.edgeRisk != null && (
                      <span title="Gain du scénario « Dispersion réalisée » rapporté à la perte du scénario « Sell-off corrélé »">Gain / perte des scénarios <strong style={{ color: o.risk.edgeRisk >= 1 ? 'var(--pos-bright)' : 'var(--warn)' }}>{o.risk.edgeRisk.toFixed(2)}×</strong></span>
                    )}
                  </div>
                  {o.risk.cost && (
                    <div title="Exécution : fourchette bid/ask médiane 2022-2026 de chaque jambe, aller-retour, + commissions ~0,65 $/jambe. Capital : marge du short indice ~15 % du notionnel." style={{ display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'baseline', font: 'var(--type-caption)', color: 'var(--text-muted)' }}>
                      <span>{o.risk.cost.netDebit >= 0 ? 'Débours net' : 'Encaissement net'} <strong style={{ color: 'var(--text-soft)' }}>{fmtS(Math.abs(o.risk.cost.netDebit)).slice(1)} {dxSym()}</strong></span>
                      <span>Coût d'exécution est. <strong style={{ color: 'var(--warn)' }}>{o.risk.cost.execCost != null ? fmtS(-o.risk.cost.execCost) + ' ' + dxSym() : 'n.d.'}</strong></span>
                      <span>Capital estimé <strong style={{ color: 'var(--text-soft)' }}>{fmtS(o.risk.cost.capitalEst).slice(1)} {dxSym()}</strong></span>
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {o.risk.scen.map(s => (
                      <div key={s.name} style={{ flex: '1 1 150px', minWidth: 130, padding: '8px 12px', borderRadius: 'var(--radius)', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderLeft: `3px solid var(--${s.tone})` }}>
                        <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)' }}>{s.name}</div>
                        <div style={{ font: 'var(--type-data-sm)', color: s.pnl >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)', marginTop: 2 }}>{fmtS(s.pnl)} {dxSym()}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* ── Prime de corrélation passée (à la demande) ── */}
              <div style={{ borderTop: '1px solid var(--border-subtle)' }}>
                <button onClick={() => toggleBacktest(i, o)}
                  style={{ width: '100%', textAlign: 'left', padding: '10px 20px', background: 'transparent', border: 'none', cursor: 'pointer', font: '600 12px/1 var(--font-sans)', color: 'var(--text-soft)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ font: '700 11px/1 var(--font-mono)', color: 'var(--accent-hover)' }}>{bt[i] && bt[i].open ? '▾' : '▸'}</span>
                  Backtest historique <span style={{ color: 'var(--text-dim)', fontWeight: 400 }}>· corrélation implicite des options de l'époque − corrélation réalisée ensuite</span>
                </button>
                {bt[i] && bt[i].open && (
                  <div style={{ padding: '4px 20px 18px' }}>
                    {bt[i].loading && (
                      window.DXLoader ? <window.DXLoader title="Backtest sur l’historique…" pad={16} size={22} /> : <div style={{ padding: '18px 0', textAlign: 'center', font: 'var(--type-body-sm)', color: 'var(--text-muted)' }}>Calcul sur l'historique…</div>
                    )}
                    {bt[i].error && (
                      <div style={{ font: 'var(--type-body-sm)', color: 'var(--warn)', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '10px 14px' }}>{bt[i].error}</div>
                    )}
                    {bt[i].data && (() => {
                      const D = bt[i].data, st = D.stats;
                      return (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          <div style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: '12px 14px 6px' }}>
                            <BtChart pts={D.cumulative.map(c => c.cum)} />
                            <div style={{ display: 'flex', justifyContent: 'space-between', font: 'var(--type-caption)', color: 'var(--text-dim)', marginTop: 4 }}>
                              <span>{D.cumulative[0] && D.cumulative[0].date}</span>
                              <span>prime cumulée (pts) · {D.n_windows} entrées successives à {D.horizon} j</span>
                              <span>{D.cumulative[D.cumulative.length - 1] && D.cumulative[D.cumulative.length - 1].date}</span>
                            </div>
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(96px, 1fr))', gap: 8 }}>
                            {[
                              { l: 'Réussite', v: st.hit_rate + '%', c: 'var(--text)', t: "part des entrées où la corrélation réalisée est restée sous l'implicite" },
                              { l: 'Prime moy.', v: `${fmtP(st.avg_edge)} ± ${st.margin.toFixed(1)} pts`, c: Math.abs(st.avg_edge) <= st.margin ? 'var(--text)' : st.avg_edge > 0 ? 'var(--pos-bright)' : 'var(--neg-bright)', t: "moyenne par entrée, avec sa marge d'erreur à 95 %" },
                              { l: 'Meilleure', v: fmtP(st.best) + ' pts', c: 'var(--text-soft)', t: 'meilleure entrée' },
                              { l: 'Pire', v: fmtP(st.worst) + ' pts', c: 'var(--text-soft)', t: 'pire entrée' },
                            ].map(m => (
                              <div key={m.l} title={m.t} style={{ padding: '8px 10px', borderRadius: 'var(--radius)', background: 'var(--bg-card)', border: '1px solid var(--border)' }}>
                                <div style={{ font: 'var(--type-caption)', color: 'var(--text-muted)' }}>{m.l}</div>
                                <div style={{ font: 'var(--type-data-sm)', color: m.c, marginTop: 2 }}>{m.v}</div>
                              </div>
                            ))}
                          </div>
                          <div style={{ font: 'var(--type-body-sm)', color: 'var(--text-soft)' }}>
                            {Math.abs(st.avg_edge) <= st.margin
                              ? `Prime moyenne indiscernable de zéro : ${fmtP(st.avg_edge)} pts, pour une marge d'erreur de ${st.margin.toFixed(1)} pts sur ${D.n_windows} entrées.`
                              : st.avg_edge > 0
                                ? `Sur cette période, le marché a fait payer la corrélation de ce panier plus cher qu'elle ne s'est réalisée : ${fmtP(st.avg_edge)} ± ${st.margin.toFixed(1)} pts en moyenne.`
                                : `Sur cette période, ce panier s'est corrélé davantage que ce que price l'indice : ${fmtP(st.avg_edge)} ± ${st.margin.toFixed(1)} pts en moyenne.`}
                          </div>
                          {/* ── Backtest filtré par signal (corrélation chère) ── */}
                          {(() => {
                            const scored = (D.windows || []).filter(w => w.pct != null);
                            if (scored.length < 4) return null;
                            const thr = bt[i].thr != null ? bt[i].thr : 60;
                            const always = btStatsOf(scored.map(w => w.edge));
                            const filtered = btStatsOf(scored.filter(w => w.pct >= thr).map(w => w.edge));
                            // L'écart ne compte que face à son propre bruit : filtre contre reste des entrées.
                            const rest = btStatsOf(scored.filter(w => w.pct < thr).map(w => w.edge));
                            const gapAvg = filtered.avg - rest.avg, gapMargin = 2 * Math.sqrt(filtered.se ** 2 + rest.se ** 2);
                            const testable = filtered.n > 1 && rest.n > 1, better = testable && gapAvg > gapMargin;
                            const cell = (l, v, c) => (
                              <div><div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>{l}</div>
                                <div style={{ font: 'var(--type-data-sm)', color: c || 'var(--text-soft)', marginTop: 2 }}>{v}</div></div>
                            );
                            const box = (title, s, hero) => (
                              <div style={{ flex: '1 1 190px', padding: '12px 14px', borderRadius: 'var(--radius)', background: 'var(--bg-card)', border: `1px solid ${hero ? 'var(--accent-border)' : 'var(--border)'}` }}>
                                <div style={{ font: '600 12px/1 var(--font-sans)', color: hero ? 'var(--accent-hover)' : 'var(--text-muted)', marginBottom: 10 }}>{title}</div>
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                                  {cell('Fenêtres', s.n)}
                                  {cell('Réussite', s.n ? s.hit + '%' : '—')}
                                  {cell('Prime moy.', s.n ? fmtP(s.avg) + ' pts' : '—', !s.n ? null : s.avg >= 0 ? 'var(--pos-bright)' : 'var(--neg-bright)')}
                                </div>
                              </div>
                            );
                            return (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 14px', borderRadius: 'var(--radius-lg)', background: 'var(--bg-elevated)', border: '1px solid var(--border)' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                                  <span style={{ font: '600 12px/1 var(--font-sans)', color: 'var(--text-soft)' }}>N'entrer qu'au-dessus du</span>
                                  <span style={{ font: '700 13px/1 var(--font-mono)', color: 'var(--accent-hover)', minWidth: 52 }}>{thr}<sup>e</sup> pct</span>
                                  <input type="range" min={0} max={90} step={5} value={thr}
                                    onChange={e => { const v = Number(e.target.value); setBt(p => ({ ...p, [i]: { ...p[i], thr: v } })); }}
                                    style={{ flex: 1, minWidth: 140, accentColor: 'var(--accent)' }} />
                                  <span style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>de corrélation implicite</span>
                                </div>
                                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                                  {box('Toujours investi', always, false)}
                                  {box(`Filtré · ≥ ${thr}e pct`, filtered, true)}
                                </div>
                                <div style={{ font: 'var(--type-caption)', color: better ? 'var(--pos-bright)' : 'var(--text-dim)', lineHeight: 1.5 }}>
                                  {filtered.n === 0
                                    ? 'Aucune entrée au-dessus de ce seuil — baissez le percentile.'
                                    : !testable ? 'Trop peu d\'entrées pour comparer.'
                                    : better
                                      ? `Entrer quand la corrélation est chère a rapporté ${fmtP(gapAvg)} pts de plus par entrée, au-delà de la marge d'erreur (± ${gapMargin.toFixed(1)} pts). C'est le passé de ce panier, pas une garantie.`
                                      : `Écart de ${fmtP(gapAvg)} pts avec les autres entrées, dans la marge d'erreur (± ${gapMargin.toFixed(1)} pts) : rien ne montre que ce filtre aide.`}
                                  {' '}<span style={{ color: 'var(--text-dim)' }}>Rang calculé sur le seul passé connu à chaque date.</span>
                                </div>
                              </div>
                            );
                          })()}
                          {D.skipped && D.skipped.length > 0 && (
                            <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)' }}>Sans historique exploitable : {D.skipped.join(', ')}</div>
                          )}
                          <div style={{ font: 'var(--type-caption)', color: 'var(--text-dim)', lineHeight: 1.5 }}>
                            <strong style={{ color: 'var(--text-muted)' }}>Lecture.</strong> Prime = corrélation implicite de {index}, lue sur les options cotées à la date d'entrée, moins la corrélation que ce panier a réalisée jusqu'à l'échéance. Entrées du {D.history.from} au {D.history.to}, sans recouvrement ; les 60 dernières séances, qui ont servi à choisir le panier, sont exclues.
                            Ce n'est <strong>pas</strong> un P&L : ni primes exactes, ni coûts d'exécution, ni volatilité propre des titres.
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Porte de coût : une exclusion silencieuse serait une décision cachée. On dit
          combien de noms ont été écartés, et pourquoi. */}
      {!running && results && results.length > 0 && ctx?.gate && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '11px 14px', background: 'var(--bg-elevated)', border: '1px dashed var(--border-strong)', borderRadius: 'var(--radius-lg)' }}>
          <span style={{ font: '13px/1.3 var(--font-sans)', flexShrink: 0 }}>⚖</span>
          <div style={{ font: 'var(--type-body-sm)', color: 'var(--text-muted)', lineHeight: 1.55 }}>
            {ctx.gate.on ? (
              <>
                <strong style={{ color: 'var(--text-soft)' }}>{ctx.gate.excluded} action{ctx.gate.excluded > 1 ? 's' : ''} écartée{ctx.gate.excluded > 1 ? 's' : ''}</strong> sur {ctx.gate.scanned} :
                leurs options coûtent plus de <strong style={{ color: 'var(--text-soft)' }}>{ctx.gate.threshold} points de vol</strong> à l'aller-retour,
                soit davantage que la prime de dispersion disponible. Elles sont souvent bien classées par le score — qui mesure la qualité
                <em> brute</em> — mais perdantes une fois le spread payé. Le classement reste inchangé à l'intérieur des noms exécutables.
              </>
            ) : (
              <>Porte de coût <strong style={{ color: 'var(--text-soft)' }}>inactive</strong> sur cet indice : trop peu de composants figurent dans la table
              de coûts mesurés pour filtrer sans vider le vivier. Vérifiez le panneau « Coût réel » avant d'engager un panier.</>
            )}
          </div>
        </div>
      )}

      {/* Prime de risque / queue de krach : le chercheur classe des candidats — il ne dit pas ce
          qu'on vend en les tradant. L'avertissement n'apparaît qu'avec des résultats à l'écran,
          soit au moment où l'utilisateur s'apprête à en retenir un. */}
      {!running && results && results.length > 0 && window.DXTailWarning && <window.DXTailWarning mode={mode} />}
    </div>
  );
}

window.OpportunityFinder = OpportunityFinder;
