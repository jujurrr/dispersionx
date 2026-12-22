// En-tête d'analyse d'une liste : ce qui est affiché doit être MESURÉ, et doit
// s'accorder avec les scores des lignes juste en dessous.
//
// Deux défauts corrigés ici, tous deux visibles sur le même écran :
//
//  1. Les scores étaient ancrés sur la ρ implicite du SOUS-PANIER de la liste
//     (ou, sous 12 noms, sur le fail-safe serveur 0,65), alors que l'écran
//     Indices les ancrait sur la ρ de l'indice complet. Le même titre valait
//     jusqu'à 23 points de plus selon le chemin de navigation.
//
//  2. Les cartes d'analyse venaient de DXApi.getListAnalysis(), qui interroge un
//     endpoint /lists/:id/analysis INEXISTANT. L'appel échouait donc toujours et
//     retombait sur des constantes de démonstration : toute liste, quel que soit
//     son contenu, affichait « Edge moyen +11,2 · ρ implicite 0,52 · ρ̂ réalisée
//     0,45 », un signal « FAVORABLE » et des recommandations parlant d'un
//     résultat AAPL — à côté de scores, eux, bien réels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browser, mount as mountScreen, SCORE_LIBS } from './_helpers.js';

const ANCHOR = 0.24;     // ρ implicite de l'indice (ancre canonique)
const BASKET_RHO = 0.51; // ρ̂ réalisée mesurée du panier

// Liste VOLONTAIREMENT courte (3 noms) : c'est le cas qui n'obtenait aucune
// ancre auparavant et retombait sur le fail-safe 0,65.
const LIST = {
  id: 'L1', name: 'Tech NDX', index_symbol: 'NDX',
  items: [
    // Scores PERSISTÉS à l'ajout, volontairement gonflés (ancre 0,65 d'alors).
    { ticker: 'AAPL', score: 78, score_data: { score: 78 }, added: '2026-07-01' },
    { ticker: 'MSFT', score: 74, score_data: { score: 74 }, added: '2026-07-01' },
    { ticker: 'NVDA', score: 81, score_data: { score: 81 }, added: '2026-07-01' },
  ],
};
// Score canonique renvoyé par le serveur quand l'ancre correcte est passée.
const CANON = { AAPL: 31, MSFT: 28, NVDA: 35 };

// L'indice compte assez de noms pour avoir une ancre ; les trois de la liste en font partie.
const COMPS = [...Object.keys(CANON), 'AMZN', 'META', 'GOOGL', 'TSLA', 'AVGO', 'COST', 'NFLX', 'AMD', 'PEP'].map(ticker => ({ ticker, weight: 5 }));

async function mount({ anchor = ANCHOR, capture, duration = 30, list = LIST, saved } = {}) {
  const win = browser([...SCORE_LIBS, 'js/screens/ListDetail.jsx'], { api: {
    getList: () => Promise.resolve(JSON.parse(JSON.stringify(list))),
    getIndex: () => Promise.resolve({ symbol: 'NDX' }), getSnapshot: () => Promise.resolve(null),
    getComponents: () => Promise.resolve(COMPS),
    batchQuotes: () => Promise.resolve([]), getListAudit: () => Promise.resolve([]),
    impliedCorrelation: () => Promise.resolve(anchor == null ? null : { rho_impl: anchor }),
    getCorrelation: () => Promise.resolve({ rho_real: BASKET_RHO }),
    autoScore: (idx, ticker, d, x, rho) => {
      capture && capture.push({ ticker, dur: d, rho });
      return Promise.resolve({ scoring: { score_model: 'V1', score_v1: CANON[ticker] ?? 0, score: CANON[ticker] ?? 0 }, stock: { iv: 30, hv: 28, beta: 1 } });
    },
    addListItem: (id, ticker, data) => { saved && saved.push({ ticker, data }); return Promise.resolve({ success: true }); },
  } });
  return mountScreen(win.ListDetail, { listId: 'L1', onNav: () => {}, addToast: () => {}, mode: 'Avancé', duration });
}

test("les actions d'une liste sont scorées sur l'ancre de l'INDICE", async () => {
  const capture = [];
  const { unmount } = await mount({ capture });
  assert.ok(capture.length >= 3, 'les 3 actions ont été rescorées');
  for (const c of capture) {
    assert.equal(c.rho, ANCHOR, `${c.ticker} doit être scoré sur l'ancre de l'indice, pas sur un sous-panier`);
    assert.equal(c.dur, 30);
  }
  await unmount();
});

test('la liste affiche le score canonique, pas celui figé à l\'ajout', async () => {
  const { unmount, text } = await mount();
  const t = text();
  // Les scores gonflés persistés (78/74/81) doivent avoir été remplacés.
  for (const v of Object.values(CANON)) assert.ok(t.includes(String(v)), `score canonique ${v} attendu`);
  assert.ok(!/\b78\b/.test(t) && !/\b81\b/.test(t), 'les scores figés à l\'ancre 0,65 ne sont plus affichés');
  await unmount();
});

test('la moyenne affichée est celle des scores affichés', async () => {
  const { unmount, text } = await mount();
  const attendu = ((CANON.AAPL + CANON.MSFT + CANON.NVDA) / 3).toFixed(1);
  assert.match(text(), new RegExp('Score pondéré: ' + attendu.replace('.', '\\.')));
  await unmount();
});

test('plus aucune constante de démonstration dans l\'en-tête', async () => {
  const { unmount, text } = await mount();
  const t = text();
  // Les constantes qui s'affichaient pour TOUTE liste.
  assert.ok(!t.includes('11.2'), 'l\'« Edge moyen +11,2 » inventé a disparu');
  assert.ok(!t.includes('0.52'), 'la « ρ implicite 0,52 » inventée a disparu');
  assert.ok(!t.includes('0.45'), 'la « ρ̂ réalisée 0,45 » inventée a disparu');
  assert.ok(!t.includes('AAPL (6j)'), 'la recommandation inventée sur AAPL a disparu');
  assert.ok(!t.includes('Dispersion'), 'la carte « Dispersion » sans source a été retirée');
  await unmount();
});

test('ρ implicite = ancre du scoring, ρ̂ réalisée = mesure du panier, prime = écart', async () => {
  const { unmount, text } = await mount();
  const t = text();
  assert.match(t, /ρ implicite: 0\.24/, "l'en-tête montre l'ancre qui a réellement servi à scorer");
  assert.match(t, /ρ̂ réalisée: 0\.51/, 'la corrélation réalisée est celle mesurée sur le panier');
  // Prime = (0,24 − 0,51) × 100 = −27,0 pts → défavorable, et dit comme tel.
  assert.match(t, /Prime ρ: -27\.0 pts/);
  assert.match(t, /Défavorable — /);
  await unmount();
});

test("sans ancre disponible, on affiche « — » plutôt qu'un chiffre inventé", async () => {
  const { unmount, text } = await mount({ anchor: null });
  const t = text();
  assert.match(t, /ρ implicite: —/, 'pas d\'ancre → pas de valeur affichée');
  assert.match(t, /Prime ρ: —/, 'pas de prime calculable sans les deux termes');
  await unmount();
});

test('liste partagée en lecture seule : notée comme les autres, sans rien écrire', async () => {
  const saved = [];
  const { unmount, text } = await mount({ list: { ...LIST, shared: true, role: 'viewer' }, saved });
  assert.match(text(), /31/, 'les scores du jour sont affichés');
  assert.equal(saved.length, 0, 'aucune écriture sur la liste de quelqu’un d’autre');
  await unmount();
});

test('IV et HV viennent du score lui-même', async () => {
  const { unmount, text } = await mount();
  assert.match(text(), /30\.0 \/ 28\.0/);
  await unmount();
});
