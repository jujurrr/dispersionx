/* Moteur de risque → window.DXRiskEngine (Risk Lab, auto-chercheur, checklist, Synthèse).
   Dans son propre module, et pas dans src/main.jsx : les écrans le lisent dès leur chargement, or le
   corps de main.jsx ne s'exécute qu'APRÈS tous ses imports. */
import * as DXRiskEngine from '../../api/_lib/risk-engine.js';
window.DXRiskEngine = DXRiskEngine;
