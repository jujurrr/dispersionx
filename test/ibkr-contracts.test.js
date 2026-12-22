// Résolution de contrats réels pour l'export IBKR — api/options/contracts.js.
// Teste la logique PURE (choix échéance/strike) sur des surfaces ATM synthétiques,
// sans réseau. (Le choix du strike ATM lui-même est testé dans market-data.test.js.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveOne, expMapOf, commonExpiryOf, commonExpiriesOf } from '../api/options/contracts.js';

// Surface synthétique : 2 échéances (mensuelle 21/08 + weekly 28/08), chacune avec
// son propre strike ATM. Spot 192.3.
const surface = () => ({ spot: 192.3, exps: [{ exp: '2026-08-21', k: 190 }, { exp: '2026-08-28', k: 192.5 }] });

test('resolveOne : échéance cible listée + strike ATM de CETTE échéance', () => {
  const r = resolveOne(surface(), '20260821');
  assert.equal(r.expiry, '20260821');
  assert.equal(r.strike, 190);
  assert.equal(r.exactExpiry, true);
  assert.equal(resolveOne(surface(), '20260828').strike, 192.5);
});

test('resolveOne : échéance cible NON listée → échéance listée la plus proche', () => {
  // Cible 20260820 (jeudi, non cotée) → l'échéance listée la plus proche = 20260821.
  const r = resolveOne(surface(), '20260820');
  assert.equal(r.expiry, '20260821');
  assert.equal(r.exactExpiry, false);
});

test('resolveOne : titre sans options → null (le client retombe sur l\'heuristique)', () => {
  assert.equal(resolveOne({ spot: 100, exps: [] }, '20260821'), null);
  assert.equal(resolveOne(null, '20260821'), null);
});

// Échéance COMMUNE : intersection des échéances de plusieurs sous-jacents.
const chainWith = (exps) => ({ spot: 100, exps: exps.map(e => ({ exp: `20${e.slice(0, 2)}-${e.slice(2, 4)}-${e.slice(4)}`, k: 100 })) });

test('commonExpiryOf : intersection des échéances, la plus proche de la cible', () => {
  const a = expMapOf(chainWith(['260807', '260821', '260918']));   // weekly + 2 mensuelles
  const b = expMapOf(chainWith(['260821', '260918']));             // pas de weekly 07/08
  const c = expMapOf(chainWith(['260717', '260821', '260918']));
  // Cible 20260807 : seule 20260821 est commune aux trois et la plus proche.
  assert.equal(commonExpiryOf([a, b, c], '20260807'), '20260821');
  // Cible 20260918 → l'autre échéance commune.
  assert.equal(commonExpiryOf([a, b, c], '20260918'), '20260918');
});

test('commonExpiryOf : aucune échéance commune → null (repli per-symbole côté endpoint)', () => {
  const a = expMapOf(chainWith(['260807']));
  const b = expMapOf(chainWith(['260821']));
  assert.equal(commonExpiryOf([a, b], '20260807'), null);
  assert.equal(commonExpiryOf([], '20260807'), null);
});

test('commonExpiriesOf : liste TRIÉE des échéances cotées par tous', () => {
  const a = expMapOf(chainWith(['260807', '260821', '260918']));
  const b = expMapOf(chainWith(['260821', '260918', '261016']));   // pas 07/08
  const c = expMapOf(chainWith(['260717', '260821', '260918']));
  assert.deepEqual(commonExpiriesOf([a, b, c]), ['20260821', '20260918']);   // intersection triée
  assert.deepEqual(commonExpiriesOf([]), []);
  // Aucune intersection → []
  assert.deepEqual(commonExpiriesOf([expMapOf(chainWith(['260807'])), expMapOf(chainWith(['260821']))]), []);
});
