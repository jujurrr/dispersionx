// L'application ASSEMBLÉE démarre. Les autres tests chargent les écrans un par un, dans l'ordre qu'ils
// choisissent : ils ne voient pas une globale définie trop tard dans src/main.jsx, qui donne une page
// blanche à tout le monde.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('le site assemblé se monte sans erreur', () => {
  const r = spawnSync(process.execPath, ['scripts/smoke-mount.mjs'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
