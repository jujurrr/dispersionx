// Maths PURES de dispersion (aucun réseau) — testables et réutilisées par
// api/correlation/implied.js, le scoring, et les tests. Aucune dépendance.

// ── Corrélation implicite moyenne d'un panier (formule CBOE) ────────────────
// Dérive la corrélation « moyenne » que le marché price, à partir de la vol
// IMPLICITE de l'indice et des vols implicites des composants :
//
//   ρ_impl = [ σ_I² − Σ wᵢ²σᵢ² ] / [ (Σ wᵢσᵢ)² − Σ wᵢ²σᵢ² ]
//
//   sigmaI : vol implicite de l'indice (décimal, ex. 0.18 pour 18 %)
//   names  : [{ w, sigma }] — w = poids (normalisés ici Σw=1), sigma décimal
// Retour : ρ borné [0.05, 0.95], ou null si non calculable (dénominateur nul,
// moins de 2 noms, données invalides). C'est l'ancre de la prime de dispersion
// (ρ_impl − ρ_réalisée) — le vrai signal « la corrélation est-elle chère ? ».
export function impliedCorrelation(sigmaI, names) {
  if (!(sigmaI > 0) || !Array.isArray(names)) return null;
  const valid = names.filter(n => n && n.w > 0 && n.sigma > 0);
  if (valid.length < 2) return null;
  const wsum = valid.reduce((s, n) => s + n.w, 0);
  if (!(wsum > 0)) return null;
  let A = 0, B = 0;                       // A = Σwσ (normalisé), B = Σw²σ²
  for (const n of valid) {
    const w = n.w / wsum;
    A += w * n.sigma;
    B += w * w * n.sigma * n.sigma;
  }
  const denom = A * A - B;               // = variance « de corrélation » du panier
  if (denom <= 1e-9) return null;
  const rho = (sigmaI * sigmaI - B) / denom;
  if (!isFinite(rho)) return null;
  return Math.max(0.05, Math.min(0.95, rho));
}

// ── Poids VEGA-pondérés ─────────────────────────────────────────────────────
// Le P&L d'une dispersion est piloté par le VEGA. Le vega coté est PAR ACTION, donc
// proportionnel au cours : on le rapporte au spot (vega par dollar investi). Sans cela un
// titre à 1 300 $ pèserait 20 fois plus qu'un titre à 65 $ de même poids dans l'indice, et un
// simple split déplacerait la corrélation implicite de tout l'indice.
//   names : [{ w, sigma, vega, spot }]  → mêmes noms avec w = poids vega normalisés (Σ=1),
//   sigma conservé. null si moins de 2 noms exploitables.
export function vegaWeights(names) {
  if (!Array.isArray(names)) return null;
  const valid = names.filter(n => n && n.w > 0 && n.vega > 0 && n.spot > 0 && n.sigma > 0);
  if (valid.length < 2) return null;
  const raw = valid.map(n => ({ ...n, _vw: n.w * n.vega / n.spot }));
  const s = raw.reduce((a, n) => a + n._vw, 0);
  if (!(s > 0)) return null;
  return raw.map(n => ({ ticker: n.ticker, sigma: n.sigma, vega: n.vega, w: n._vw / s }));
}

// Termes de la formule ci-dessus pour un panier : A = Σwσ et B = Σw²σ² (poids normalisés).
// Ils suffisent à reconstruire la vol d'indice pour toute corrélation : σ_I(ρ) = √(B + ρ(A²−B)).
export function basketTerms(names) {
  const valid = (names || []).filter(n => n && n.w > 0 && n.sigma > 0);
  const W = valid.reduce((s, n) => s + n.w, 0);
  if (valid.length < 2 || !(W > 0)) return null;
  let a = 0, b = 0;
  for (const n of valid) { const x = n.w / W * n.sigma; a += x; b += x * x; }
  return { a, b };
}

// ── Corrélation RÉALISÉE canonique (Pearson) ────────────────────────────────
// Une seule implémentation partagée (score, matrice, baromètre) au lieu de
// copies dupliquées. x, y = séries de rendements alignées. Retour ∈ [−1,1],
// null si trop court (< 5 points). L'appelant choisit la FENÊTRE (via slice).
export function pearson(x, y) {
  const n = Math.min((x && x.length) || 0, (y && y.length) || 0);
  if (n < 5) return null;
  const xi = x.slice(-n), yi = y.slice(-n);
  const mx = xi.reduce((a, b) => a + b, 0) / n;
  const my = yi.reduce((a, b) => a + b, 0) / n;
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) { cov += (xi[i] - mx) * (yi[i] - my); vx += (xi[i] - mx) ** 2; vy += (yi[i] - my) ** 2; }
  return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : 0;
}

// Part de vega de chaque nom dans le panier (cf. vegaWeights), normalisée.
// Sert à pondérer la CONTRIBUTION de dispersion d'un composant (UI / finder).
export function vegaShares(names) {
  const vw = vegaWeights(names);
  if (!vw) return null;
  const out = {};
  for (const n of vw) out[n.ticker] = n.w;
  return out;
}

// ── Séries DATÉES : [{ d:'AAAA-MM-JJ', c }], chronologiques ─────────────────
// Deux places n'ont ni les mêmes jours fériés ni les mêmes horaires. Apparier deux séries par
// leur POSITION décale tout dès qu'un jour manque d'un côté : avant l'ouverture de New York, une
// action française comparée jour J à un cours américain de J−1 paraît décorrélée (ρ ≈ 0 au lieu
// de 0,5). On apparie donc TOUJOURS par date.

// Rendements log de a et b sur leurs dates communes (les `window` derniers).
export function alignedReturns(a, b, window = Infinity) {
  const cb = new Map((b || []).map(p => [p.d, p.c]));
  const both = (a || []).filter(p => cb.has(p.d));
  const ra = [], rb = [];
  for (let i = Math.max(1, both.length - window); i < both.length; i++) {
    ra.push(Math.log(both[i].c / both[i - 1].c));
    rb.push(Math.log(cb.get(both[i].d) / cb.get(both[i - 1].d)));
  }
  return [ra, rb];
}
export const correlationOf = (a, b, window) => pearson(...alignedReturns(a, b, window));
export function betaOf(a, b, window) {
  const [x, y] = alignedReturns(a, b, window), n = x.length;
  if (n < 15) return null;
  const mx = x.reduce((s, v) => s + v, 0) / n, my = y.reduce((s, v) => s + v, 0) / n;
  let cov = 0, vy = 0;
  for (let i = 0; i < n; i++) { cov += (x[i] - mx) * (y[i] - my); vy += (y[i] - my) ** 2; }
  return vy > 0 ? cov / vy : null;
}

// Rendements d'un panier sur un calendrier commun : { dates, ret } — ret[i][t] est NaN quand le
// titre i n'a pas coté ce jour-là. Base de toutes les corrélations de paires (matrice, baromètre,
// backtest) : une seule façon de les calculer.
export function returnsGrid(list) {
  const dates = [...new Set((list || []).flatMap(s => s.map(p => p.d)))].sort();
  const at = new Map(dates.map((d, i) => [d, i]));
  const ret = (list || []).map(s => {
    const r = new Float64Array(dates.length).fill(NaN);
    for (let i = 1; i < s.length; i++) r[at.get(s[i].d)] = Math.log(s[i].c / s[i - 1].c);
    return r;
  });
  return { dates, ret };
}
// Corrélation de deux lignes de la grille sur les séances from..to incluses. null si moins de
// 70 % des séances sont communes (titre trop récent, longue suspension).
export function gridCorrelation(x, y, from, to) {
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let t = Math.max(0, from); t <= to; t++) {
    const a = x[t], b = y[t];
    if (a !== a || b !== b) continue;                 // NaN
    n++; sx += a; sy += b; sxx += a * a; syy += b * b; sxy += a * b;
  }
  if (n < 5 || n < 0.7 * (to - from + 1)) return null;
  const vx = sxx - sx * sx / n, vy = syy - sy * sy / n;
  return vx > 0 && vy > 0 ? (sxy - sx * sy / n) / Math.sqrt(vx * vy) : null;
}
// ρ réalisée d'un panier : moyenne des corrélations de paires. null sans au moins la moitié des paires.
export function averagePairCorrelation({ ret }, from, to) {
  let s = 0, n = 0;
  for (let i = 0; i < ret.length; i++) for (let j = i + 1; j < ret.length; j++) {
    const c = gridCorrelation(ret[i], ret[j], from, to);
    if (c != null) { s += c; n++; }
  }
  return n && n >= ret.length * (ret.length - 1) / 4 ? s / n : null;
}
