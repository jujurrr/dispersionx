// Outils communs : charger le VRAI code du navigateur (scripts et écrans) dans un contexte isolé, et
// monter un écran. Les simulations se limitent au réseau ; tout le reste est le code servi.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { transformSync } from '@babel/core';
import { JSDOM } from 'jsdom';
import React from 'react';
import vm from 'node:vm';
import * as DXRiskEngine from '../api/_lib/risk-engine.js';
import * as DXCost from '../api/_lib/dispersion-cost.js';

const ROOT = new URL('../', import.meta.url);
export const source = (path) => readFileSync(new URL(path, ROOT), 'utf8');
export const fixture = (name) => JSON.parse(source(`test/fixtures/${name}.json`));

// Design system réduit à du texte : on teste ce qui est écrit, pas le style.
const text = (tag) => ({ children, title, label, value, unit, hint, action, description }) =>
  React.createElement(tag, null, title, label != null ? `${label}: ${value ?? ''}${unit ? ' ' + unit : ''}` : null, hint ? ` (${hint})` : null, description, children, action);
const DS = Object.fromEntries(['MetricCard', 'Badge', 'WarningPanel', 'BeginnerExplanationBox', 'EmptyState', 'RiskBadge', 'Button', 'Stepper', 'ScoreBadge', 'CorrelationGauge']
  .map(n => [n, text(n === 'Badge' || n === 'RiskBadge' ? 'span' : 'div')]));

const memoryStorage = () => {
  const m = new Map();
  return { get length() { return m.size; }, key: i => [...m.keys()][i] ?? null, getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
};

// Code prêt à exécuter, compilé une seule fois par fichier de test (Babel prenait l'essentiel du temps).
const cache = new Map();
function compiled(f) {
  if (!cache.has(f)) cache.set(f, f.endsWith('.jsx') ? transformSync(source(f), { presets: ['@babel/preset-react'], babelrc: false, configFile: false }).code : source(f));
  return cache.get(f);
}

/* Navigateur minimal : `files` sont exécutés dans l'ordre, comme dans src/main.jsx.
     api   : remplace window.DXApi (sinon js/api.js s'il est chargé, avec `fetch` simulé)
     win   : globales supplémentaires. */
export function browser(files, { api, fetch, win: extra = {} } = {}) {
  const listeners = {};
  const localStorage = memoryStorage();
  const win = {
    React, localStorage, location: { origin: 'http://localhost' }, DispersionXDesignSystem_cb86be: DS,
    addEventListener: (t, f) => (listeners[t] = listeners[t] || new Set()).add(f),
    removeEventListener: (t, f) => listeners[t] && listeners[t].delete(f),
    dispatchEvent: (e) => { (listeners[e.type] || []).forEach(f => f(e)); return true; },
    CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o && o.detail; } },
    ModuleCtxBar: () => null, ModuleCtxPicker: () => null, DXLoader: () => null, ConfirmDialog: () => null,
    DXActivity: { sentence: () => '', timeAgo: () => '' }, DXCloud: { pro: true, enabled: false },
    DXRiskEngine, DXCost,
    console, AbortSignal, fetch: fetch || (() => Promise.reject(new Error('hors ligne'))),
    setInterval: () => 0, clearInterval() {}, setTimeout: (f, ms) => (ms > 5000 ? 0 : setTimeout(f, 0)), clearTimeout,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, Blob, URL, ...extra,
  };
  win.window = win;
  if (api) win.DXApi = api;
  const ctx = vm.createContext(win);   // comme dans un navigateur : globalThis === window
  for (const f of ['js/lib/market-hours.js', 'js/lib/expiry.js', 'js/lib/premium.js', ...files]) {   // toujours chargés avant les écrans
    vm.runInContext(compiled(f), ctx, { filename: f });
  }
  return win;
}
export const SCORE_LIBS = ['js/lib/score-model.js', 'js/lib/alt-score.js', 'js/store.js', 'js/screens/ScorePill.jsx'];

let createRoot = null;
export async function mount(Component, props) {
  if (!createRoot) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    for (const k of ['document', 'HTMLElement', 'Element', 'Node', 'getComputedStyle']) global[k] = dom.window[k];
    global.window = dom.window;
    Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
    global.IS_REACT_ACT_ENVIRONMENT = true;
    ({ createRoot } = await import('react-dom/client'));
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const settle = async (n = 12) => { for (let i = 0; i < n; i++) await React.act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
  await React.act(async () => { root.render(React.createElement(Component, props)); });
  await settle();
  return { container, settle, text: () => container.textContent, unmount: () => React.act(async () => { root.unmount(); }) };
}
