// Réchauffeur (/api/warm) : à chaque passage les indices, plus une tranche tournante de
// l'univers US. Si une tranche ne passait jamais, ses titres n'auraient pas de spread mesuré
// en séance et seraient classés sur une autre base que les autres.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { warmBatch } from '../api/warm.js';

const t0 = Date.UTC(2026, 11, 22, 15);
const tour = (min) => new Set(Array.from({ length: 11 }, (_, i) => warmBatch(t0 + i * min * 60000)).flat());

test('tout l’univers US passe en 11 exécutions, quelle que soit la cadence du cron', () => {
  const all = [...tour(1)].sort();
  for (const min of [2, 3, 5, 10, 15, 20, 30, 60]) assert.deepEqual([...tour(min)].sort(), all, `cadence ${min} min`);
  assert.ok(all.length > 450, `${all.length} titres`);
  for (const t of ['AAPL', 'BRK.B', 'KO', 'SHOP']) assert.ok(all.includes(t), t);
});

test('les 5 indices à chaque passage, jamais de titre européen, des tranches de taille raisonnable', () => {
  for (let i = 0; i < 11; i++) {
    const batch = warmBatch(t0 + i * 60000);
    for (const ix of ['SPX', 'NDX', 'DJI', 'CAC', 'DAX']) assert.ok(batch.includes(ix), ix);
    assert.ok(!batch.some(t => /\.[A-Z]{2,}$/.test(t)));
    assert.ok(batch.length <= 60, `${batch.length} titres`);
  }
});
