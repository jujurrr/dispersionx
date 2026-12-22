// Données d'options — fonctions PURES (aucun réseau) : surface ATM, interpolation par
// terme, IV recalculée depuis les cotations, fraîcheur selon la séance US.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ivAtDte, atmSurface, bundleAt, fillMissingIv, parityForward, isFresh, isSessionQuote } from '../api/_lib/market-data.js';
import { bsStraddle } from '../api/_lib/bs.js';

test('ivAtDte : renvoie l’IV exacte à un point connu', () => {
  const term = [{ dte: 7, iv: 20 }, { dte: 30, iv: 18 }, { dte: 60, iv: 17 }];
  assert.equal(ivAtDte(term, 30), 18);
});

test('ivAtDte : interpole entre deux échéances (en variance)', () => {
  const term = [{ dte: 30, iv: 20 }, { dte: 60, iv: 20 }];
  // IV plate → l’interpolation doit rester ~20 au milieu.
  assert.equal(ivAtDte(term, 45), 20);
});

test('ivAtDte : liste vide → null', () => {
  assert.equal(ivAtDte([], 30), null);
  assert.equal(ivAtDte(null, 30), null);
});

test('ivAtDte : au-delà des bornes, se rabat sur l’extrémité', () => {
  const term = [{ dte: 30, iv: 18 }];
  assert.equal(ivAtDte(term, 5), 18);
  assert.equal(ivAtDte(term, 200), 18);
});

// Contrat au format de la source : occ('261218', 'C', 150) → « XYZ261218C00150000 ».
const occ = (exp, type, k) => `XYZ${exp}${type}${String(Math.round(k * 1000)).padStart(8, '0')}`;
const IN_SESSION = '2026-12-21T19:00:00Z', AT_CLOSE = '2026-12-21T20:59:59Z';   // lundi, 14:00 et 15:59:59 à New York
const leg = (exp, type, k, iv, bid, ask, delta, t = IN_SESSION) => ({ option: occ(exp, type, k), iv, bid, ask, delta, t });

test('atmSurface : moyenne calls+puts à ±1 %, strike et spread au plus près du spot', () => {
  const [e] = atmSurface(100, [
    leg('270115', 'C', 100, 0.20, 2.0, 2.2, 0.52), leg('270115', 'P', 100, 0.24, 1.9, 2.1, -0.48),
    leg('270115', 'C', 105, 0.50, 0.5, 0.6, 0.20),   // hors bande : ne doit pas peser
  ]);
  assert.equal(e.exp, '2027-01-15');
  assert.equal(e.iv, 22);             // (20 + 24) / 2
  assert.equal(e.k, 100);
  assert.equal(e.delta, 0.52);        // grecs du CALL
  assert.equal(e.mid, 2.1);
  assert.equal(e.spreadPct, 9.8);     // (4,3 − 3,9) / 4,1
  assert.equal(e.spreadOn, '2026-12-21');
});

test('atmSurface : cotation de clôture → IV gardée, spread écarté (il s’élargit de 2 à 10 fois)', () => {
  const [e] = atmSurface(100, [leg('270115', 'C', 100, 0.20, 1.5, 3.0, 0.52, AT_CLOSE), leg('270115', 'P', 100, 0.24, 1.4, 2.9, -0.48, AT_CLOSE)]);
  assert.equal(e.iv, 22);
  assert.equal(e.spreadPct, null);
});

test('isSessionQuote : pleine séance seulement (9:45 → 15:55), demi-séances et fériés compris', () => {
  for (const [t, ok] of [
    ['2026-12-21T14:44:00Z', false], ['2026-12-21T14:45:00Z', true],    // 9:44 / 9:45 à New York
    ['2026-12-21T20:54:59Z', true], ['2026-12-21T20:55:00Z', false], [AT_CLOSE, false],
    ['2026-12-24T17:54:00Z', true], ['2026-12-24T17:55:00Z', false], ['2026-12-24T19:00:00Z', false],   // clôture à 13:00
    ['2026-12-25T17:00:00Z', false], ['2026-12-19T17:00:00Z', false],   // Noël, samedi
    ['2026-07-06T13:45:00Z', true], ['2026-07-06T13:44:00Z', false],    // heure d'été
    [null, false],
  ]) assert.equal(isSessionQuote(t), ok, String(t));
});

test('atmSurface : grille espacée → IV interpolée entre les strikes qui encadrent le spot', () => {
  // Spot 22 : strikes 20 et 25 tous deux à plus de 2,5 % → (22−20)/(25−20) = 40 % du chemin.
  const [e] = atmSurface(22, [leg('270115', 'C', 20, 0.30, 2, 2.2), leg('270115', 'C', 25, 0.40, 0.4, 0.5)]);
  assert.equal(e.iv, 34);
  assert.equal(e.k, 20);
});

test('atmSurface : un seul strike coté → retenu à ±5 % du spot, sinon pas d’IV inventée', () => {
  assert.equal(atmSurface(7.76, [leg('270115', 'C', 7.5, 0.40, 0.4, 0.5), leg('270115', 'P', 7.5, 0.35, 0.1, 0.2)])[0].iv, 37.5);
  assert.equal(atmSurface(22, [leg('270115', 'C', 20, 0.30, 2, 2.2)])[0].iv, null);
});

test('atmSurface : échéances triées ; contrat sans IV ni cotation → échéance listée, rien de chiffré', () => {
  const s = atmSurface(100, [leg('270219', 'C', 100, null, 0, 0), leg('270115', 'C', 100, 0.2, 1, 1.1), leg('270115', 'P', 100, 0.2, 1, 1.1)]);
  assert.deepEqual(s.map(e => e.exp), ['2027-01-15', '2027-02-19']);
  assert.deepEqual([s[1].k, s[1].iv, s[1].strikeIv, s[1].spreadPct], [100, null, null, null]);
});

test('bundleAt : une seule surface répond à toutes les durées, DTE recalculés à la lecture', () => {
  const surface = { symbol: 'SPY', spot: 100, asof: 'x', exps: [
    { exp: '2027-01-15', k: 100, iv: 20, strikeIv: 20.5, spreadPct: 1 },
    { exp: '2027-03-19', k: 101, iv: 26, strikeIv: 26.5, spreadPct: 2 },
  ] };
  const now = Date.UTC(2026, 11, 16, 12);                 // 30 j avant le 15/01
  const b30 = bundleAt('SPX', surface, 30, now), b90 = bundleAt('SPX', surface, 90, now);
  assert.equal(b30.iv, 20);
  assert.equal(b30.greeks.expiry, '2027-01-15');
  assert.equal(b90.greeks.expiry, '2027-03-19');
  assert.ok(b90.iv > 25 && b90.iv <= 26, `iv90=${b90.iv}`);
  assert.equal(b30.underlying, 'SPY');                    // l'indice est lu sur son ETF, et on le dit
  // Deux jours plus tard, la même surface en cache : le DTE a avancé.
  assert.equal(bundleAt('SPX', surface, 30, now + 2 * 86400000).greeks.dte, 28);
});

test('bundleAt : spread de séance gardé une semaine, puis oublié', () => {
  const surface = { symbol: 'X', spot: 100, exps: [{ exp: '2027-01-15', k: 100, iv: 20, strikeIv: 20, spreadPct: 4.2, spreadOn: '2026-12-21' }] };
  const at = (day) => bundleAt('X', surface, 30, Date.parse(day)).greeks;
  assert.deepEqual([at('2026-12-28T12:00:00Z').spreadPct, at('2026-12-28T12:00:00Z').spreadOn], [4.2, '2026-12-21']);
  assert.deepEqual([at('2026-12-30T12:00:00Z').spreadPct, at('2026-12-30T12:00:00Z').spreadOn], [null, null]);
});

test('bundleAt : aucune IV exploitable → null (l’appelant estime et le dit)', () => {
  assert.equal(bundleAt('X', { symbol: 'X', spot: 10, exps: [] }, 30), null);
});

// Cotations cohérentes avec une vol connue : call et put déduits du straddle (parité, taux nul).
function quotedPair(exp, S, k, sigma, now) {
  const T = (Date.parse(`20${exp.slice(0, 2)}-${exp.slice(2, 4)}-${exp.slice(4)}`) + 21 * 3600000 - now) / (365 * 86400000);
  const c = (bsStraddle(S, k, sigma, T).value + S - k) / 2, p = c - (S - k);
  return [leg(exp, 'C', k, null, c - 0.01, c + 0.01), leg(exp, 'P', k, null, p - 0.01, p + 0.01)];
}

test('fillMissingIv : retrouve l’IV et les grecs quand la source ne les donne pas (BRK.B)', () => {
  const now = Date.UTC(2026, 11, 16, 12);
  const options = quotedPair('270115', 500, 505, 0.18, now);
  fillMissingIv(options, now);
  const [c, p] = options;
  assert.ok(Math.abs(c.iv - 0.18) < 0.001, `iv=${c.iv}`);
  assert.equal(p.iv, c.iv);
  assert.ok(c.delta > 0.4 && c.delta < 0.5, `delta=${c.delta}`);   // call légèrement hors de la monnaie
  assert.ok(Math.abs(c.delta - p.delta - 1) < 1e-9);               // Δcall − Δput = 1
  assert.ok(c.vega > 0 && c.gamma > 0 && c.theta < 0);
});

test('fillMissingIv : ne touche jamais une IV fournie par la source', () => {
  const now = Date.UTC(2026, 11, 16, 12);
  const options = quotedPair('270115', 500, 500, 0.18, now);
  options[0].iv = 0.33;
  fillMissingIv(options, now);
  assert.equal(options[0].iv, 0.33);
  assert.equal(options[1].iv, null);
});

test('parityForward : le vrai cours se lit dans les cotations, même loin de la monnaie', () => {
  const now = Date.UTC(2026, 11, 16, 12);
  assert.ok(Math.abs(parityForward(quotedPair('270115', 100, 85, 0.3, now), now) - 100) < 0.05);
  assert.equal(parityForward([], now), null);
});

test('isFresh : marché fermé, rien ne bouge → valable jusqu’à la séance suivante', () => {
  const t = (s) => Date.parse(s);
  // Relevé lundi 17:00 à New York (22:00 UTC en hiver).
  const mon = t('2026-12-21T22:00:00Z');
  assert.equal(isFresh(mon, t('2026-12-22T14:29:00Z')), true);    // mardi 9:29
  assert.equal(isFresh(mon, t('2026-12-22T14:31:00Z')), false);   // mardi 9:31 : la séance a repris
  // Relevé vendredi après la clôture → tient tout le week-end.
  const fri = t('2026-12-18T22:00:00Z');
  assert.equal(isFresh(fri, t('2026-12-20T20:00:00Z')), true);
  assert.equal(isFresh(fri, t('2026-12-21T14:00:00Z')), true);    // lundi avant l'ouverture
  assert.equal(isFresh(fri, t('2026-12-21T15:00:00Z')), false);
  // Avant l'ouverture, le même jour ; et en heure d'été (17:00 à New York = 21:00 UTC).
  assert.equal(isFresh(t('2026-12-22T12:00:00Z'), t('2026-12-22T14:00:00Z')), true);
  assert.equal(isFresh(t('2026-12-22T12:00:00Z'), t('2026-12-22T14:45:00Z')), false);
  assert.equal(isFresh(t('2026-07-06T21:00:00Z'), t('2026-07-07T13:29:00Z')), true);
  assert.equal(isFresh(t('2026-07-06T21:00:00Z'), t('2026-07-07T13:31:00Z')), false);
});

test('isFresh : jour férié et demi-séance → valable jusqu’à la vraie séance suivante', () => {
  const at = Date.parse('2026-12-24T19:00:00Z');                                  // jeudi 14:00 : fermé depuis 13:00
  assert.equal(isFresh(at, Date.parse('2026-12-25T16:00:00Z')), true);            // Noël
  assert.equal(isFresh(at, Date.parse('2026-12-28T14:29:00Z')), true);            // lundi 9:29
  assert.equal(isFresh(at, Date.parse('2026-12-28T14:31:00Z')), false);
});

test('isFresh : en séance, valable 15 min (ou la durée exigée)', () => {
  const at = Date.parse('2026-12-21T16:00:00Z'), min = 60000;      // lundi 11:00 à New York
  assert.equal(isFresh(at, at + 10 * min), true);
  assert.equal(isFresh(at, at + 20 * min), false);
  assert.equal(isFresh(at, at + 10 * min, 5 * min), false);        // réchauffeur : plus strict
  assert.equal(isFresh(at, Date.parse('2026-12-21T23:00:00Z')), false);   // le soir : la clôture a bougé depuis
});
