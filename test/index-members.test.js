// Compositions des indices. Elles décident de l'ancre de corrélation (50 plus gros poids) et de la corrélation
// réalisée (20 plus gros). Avec la liste périmée du Nasdaq, sa prime s'affichait à +4 points, « Favorable » ;
// avec la vraie composition elle vaut −12.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browser, source } from './_helpers.js';
import { INDEX_DATA as D, INDEX_ASOF } from '../api/indices/[symbol]/components.js';
import { IMPLIED_CORR_DATA } from '../api/_lib/implied-corr-data.js';
import { cleanSymbol } from '../api/_lib/symbols.js';
import { isEuroTicker } from '../api/_lib/fx.js';

const names = (k) => D[k].map(r => r[0]), has = (k, ...t) => t.forEach(x => assert.ok(names(k).includes(x), `${x} dans ${k}`)), not = (k, ...t) => t.forEach(x => assert.ok(!names(k).includes(x), `${x} hors de ${k}`));

test('nombre de titres officiel, poids qui font 100, du plus gros au plus petit', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(D).map(([k, a]) => [k, a.length])), { SPX: 503, NDX: 101, DJI: 30, CAC: 40, DAX: 40 });
  for (const [k, a] of Object.entries(D)) {
    assert.equal(new Set(names(k)).size, a.length, `${k} : aucun doublon`);
    assert.ok(Math.abs(a.reduce((s, r) => s + r[1], 0) - 100) < 0.2, k);
    a.forEach((r, i) => { assert.ok(r[1] > 0 && r[2] && r[3], r.join()); if (i) assert.ok(r[1] <= a[i - 1][1], `${k} : ${r[0]} mal classé`); assert.equal(cleanSymbol(r[0]), r[0]); });
    assert.equal(a.every(r => isEuroTicker(r[0])), ['CAC', 'DAX'].includes(k));
  }
  assert.deepEqual([...new Set(Object.values(D).flat().map(r => r[3]))].sort(), ['Communications', 'Consumer Disc.', 'Consumer Staples', 'Energy', 'Financials', 'Health Care', 'Industrials', 'Materials', 'Real Estate', 'Technology', 'Utilities']);
});

test('changements officiels de 2026 pris en compte', () => {
  has('SPX', 'LNG', 'ROIV', 'RKT', 'SN', 'OKTA', 'TWLO', 'RDDT', 'HONA', 'GOOG', 'GOOGL'); not('SPX', 'ARE', 'MOS', 'TECH', 'AES', 'KVUE', 'WBD', 'EA');
  has('NDX', 'ANT', 'GM', 'HLT', 'KMB', 'MDLN', 'ASML', 'SPCX', 'WMT'); not('NDX', 'ALNY', 'CRWV', 'DXCM', 'MCHP', 'ODFL', 'ANSS', 'WBA', 'ZS');
  has('DJI', 'AMZN', 'GOOGL', 'NVDA', 'SHW'); not('DJI', 'DOW', 'VZ', 'INTC', 'WBA');
  has('CAC', 'ENX.PA', 'FGR.PA', 'MT.AS'); not('CAC', 'EDEN.PA', 'TEP.PA', 'WLN.PA');
  has('DAX', 'HOT.DE', 'G1A.DE', 'G24.DE', 'FME.DE'); not('DAX', 'PAH3.DE', 'P911.DE', 'SRT3.DE');
});

test('le Dow est pondéré par les cours, pas par la taille', () => {
  const w = Object.fromEntries(D.DJI);
  assert.ok(w.GS > w.AAPL * 2, 'Goldman, trois fois plus cher, pèse plus qu’Apple, vingt fois plus grosse');
});

test('un titre porte le même nom et le même secteur dans tous ses indices', () => {
  const seen = new Map();
  for (const [k, a] of Object.entries(D)) for (const [t, , n, s] of a) { if (seen.has(t)) assert.deepEqual([n, s], seen.get(t), `${t} (${k})`); else seen.set(t, [n, s]); }
});

test('l’écran annonce le bon nombre de titres et la date de la liste', () => {
  const ix = browser(['js/data.js']).DXIndices;
  for (const i of ix) { assert.equal(i.n_components, D[i.symbol].length, i.symbol); assert.equal(i.asof, INDEX_ASOF); }
  assert.ok(/fmtExpiry\(index\.asof\)/.test(source('js/screens/IndexDetail.jsx')), 'date affichée sur la page de l’indice');
});

test('historique de corrélation : une réalisée en face de chaque implicite, des repères justes', () => {
  for (const [k, h] of Object.entries(IMPLIED_CORR_DATA)) {
    const P = (s) => new Map(s.split(' ').map(x => x.split(':')).map(([d, r]) => [d, +r])), impl = P(h[30]), real = P(h.real);
    assert.ok(impl.size > 200 && [...impl.keys()].every(d => real.has(d)), k);
    for (const m of [impl, real]) for (const v of m.values()) assert.ok(v >= 0.02 && v <= 0.95);
    if (k !== 'DJI') assert.ok(impl.get('20200320') > 0.6 && real.get('20200320') > 0.6, 'tout bouge ensemble pendant le Covid');
    assert.ok(impl.get('20240712') < 0.16 && impl.get('20250411') > 0.4, 'plancher de juillet 2024, choc d’avril 2025');
  }
});
