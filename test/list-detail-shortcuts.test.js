// Raccourcis de modules dans l'en-tête d'une liste.
//
// « Régime & Structure » y manquait : le module existe, la barre latérale y mène,
// le Builder et l'auto-chercheur passent par lui — mais depuis une liste, il était
// injoignable. Ce test verrouille la liste des raccourcis pour qu'un module ajouté
// au parcours ne soit plus oublié ici.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { browser, mount as mountScreen, SCORE_LIBS } from './_helpers.js';

const LIST = { id: 'L1', name: 'Tech NDX', index_symbol: 'NDX', items: [] };

async function mount(nav) {
  const win = browser([...SCORE_LIBS, 'js/screens/ListDetail.jsx'], { api: {
    getList: () => Promise.resolve(LIST), getListAudit: () => Promise.resolve([]), batchQuotes: () => Promise.resolve([]),
    getIndex: () => Promise.resolve(null), getSnapshot: () => Promise.resolve(null), getComponents: () => Promise.resolve(null),
  } });
  return mountScreen(win.ListDetail, { listId: 'L1', onNav: (s, p) => nav.push([s, p]), addToast: () => {}, mode: 'Avancé' });
}

const byLabel = (container, re) =>
  Array.from(container.querySelectorAll('button')).find(b => re.test(b.textContent));

test("tout le parcours d'analyse est joignable depuis une liste", async () => {
  const { container, unmount } = await mount([]);
  // L'ordre suit le parcours réel : corréler → choisir la structure → dimensionner.
  for (const re of [/Corrélation/, /Régime & Structure/, /Risk Lab/, /Construction/]) {
    assert.ok(byLabel(container, re), `raccourci manquant : ${re}`);
  }
  await unmount();
});

test('« Régime & Structure » ouvre le module sur CETTE liste', async () => {
  const nav = [];
  const { container, unmount } = await mount(nav);
  await React.act(async () => { byLabel(container, /Régime & Structure/).click(); });

  assert.equal(nav.length, 1);
  assert.equal(nav[0][0], 'regime');
  assert.equal(nav[0][1].listId, 'L1');
  // Aucune échéance inventée : la Construction gardera la sienne (contrairement à
  // l'entrée par l'auto-chercheur, qui elle transmet l'horizon retenu).
  assert.equal('duration' in nav[0][1], false);
  await unmount();
});

test('le Régime précède la Construction dans la barre de raccourcis', async () => {
  const { container, unmount } = await mount([]);
  const labels = Array.from(container.querySelectorAll('button')).map(b => b.textContent);
  const at = re => labels.findIndex(l => re.test(l));
  assert.ok(at(/Corrélation/) < at(/Régime & Structure/));
  assert.ok(at(/Régime & Structure/) < at(/Construction/), 'on choisit la structure AVANT de dimensionner');
  await unmount();
});
