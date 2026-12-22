/* ── Checklist pré-trade : contrôles CALCULÉS sur la stratégie et le marché du jour ──
   Fonction PURE (testée dans test/trade-checklist.test.js), appelée par js/screens/Checklist.jsx.
   L'écran interrogeait un service qui n'existait pas et affichait donc toujours les mêmes ✓ de
   démonstration, y compris sans aucune stratégie construite.

   Règle : un contrôle n'est « ok » que s'il a été MESURÉ et réussi. Une donnée absente donne
   « à vérifier » (manual), jamais ✓.
     ok ✓ · warn ⚠ · fail ✗ (bloque la mise en suivi) · manual ○ (à vérifier soi-même) */
(function (g) {
  'use strict';
  const pct = (x) => (x * 100).toFixed(0) + ' %';
  const names = (a) => a.slice(0, 6).join(', ') + (a.length > 6 ? ` et ${a.length - 6} autres` : '');

  // Grec que la structure promet de neutraliser, mesuré sur la stratégie enregistrée.
  const TARGET = {
    vega_neutral: ['Vega', 'netVega', 'idxVega'], gamma_flat: ['Gamma', 'netGamma', 'idxGamma'],
    theta_flat: ['Theta', 'netTheta', 'idxTheta'], premium_neutral: ['Prime', 'netPremium', 'idxPrem'],
  };

  /* strategy : stratégie enregistrée ou null · model : modèle du Risk Lab (DXRisk.loadModel) ou null
     earnings : { events:[{symbol,date}], failed:[…] } ou null · dte : jours restants · expired : échue
     engine : DXRiskEngine · spreads : DXCostComp · money : formateur de montants */
  function buildChecklist({ strategy, model, earnings, dte, expired, engine, spreads, money }) {
    const data = [], construction = [], risk = [];
    const add = (list, status, label, detail) => list.push({ status, label, detail });
    const done = (extra) => {
      const all = [...data, ...construction, ...risk], n = (s) => all.filter(c => c.status === s).length;
      return { data, construction, risk, summary: { n_ok: n('ok'), n_warn: n('warn'), n_fail: n('fail'), n_manual: n('manual') }, earningsBefore: [], selloff: null, ...extra };
    };

    if (!strategy || !(strategy.components || []).length) {
      add(construction, 'fail', 'Aucune stratégie construite pour cette liste', 'Dimensionnez-la dans Construction : il n’y a rien à contrôler avant cela.');
      return done();
    }
    if (expired) {
      add(construction, 'fail', 'Échéance dépassée', 'Les options de cette stratégie ont expiré : reconstruisez-la sur une échéance à venir.');
      return done();
    }
    const tickers = strategy.components.map(c => c.ticker);

    // ── Données ──
    if (!model) add(data, 'fail', 'Cours ou volatilité indisponibles', 'Le marché n’a pas répondu : aucun contrôle de risque n’est possible pour le moment.');
    else {
      const stale = [...(model.indexFromEntry ? [model.indexLabel] : []), ...model.fromEntry];
      if (model.missing.length) add(data, 'fail', 'Jambes sans cours ni volatilité', names(model.missing));
      else if (stale.length) add(data, 'warn', 'Cours du jour incomplets', `Valorisés sur leurs données d’entrée : ${names(stale)}.`);
      else add(data, 'ok', 'Cours du jour disponibles pour l’indice et chaque composant', `${model.indexLabel} et ${model.perTicker.length} composants.`);

      if (model.ivEstimated.length) add(data, 'warn', 'Volatilité implicite estimée', `Déduite de la volatilité historique, sans options accessibles : ${names(model.ivEstimated)}.`);
      else if (!stale.length && !model.missing.length) add(data, 'ok', 'Volatilité implicite lue sur des options cotées', `Indice ${model.indexIV.toFixed(1)} %, composants ${model.avgIV.toFixed(1)} % en moyenne.`);
    }
    const end = strategy.expiry ? String(strategy.expiry).slice(0, 10) : null;
    const before = ((earnings && earnings.events) || []).filter(e => tickers.includes(e.symbol) && (!end || e.date <= end));
    const unknown = earnings ? (earnings.failed || []).filter(t => tickers.includes(t)) : tickers;
    if (before.length) add(data, 'warn', `${before.length} résultat${before.length > 1 ? 's' : ''} d’entreprise avant l’échéance`,
      `${names(before.map(e => `${e.symbol} le ${e.date.slice(8, 10)}/${e.date.slice(5, 7)}`))}. Un saut propre au titre sert la dispersion, mais la volatilité retombe après l’annonce.`);
    if (unknown.length) add(data, 'manual', 'Calendrier des résultats à vérifier', `Non renseigné pour : ${names(unknown)}.`);
    else if (!before.length) add(data, 'ok', 'Aucun résultat d’entreprise avant l’échéance', '');

    // ── Construction ──
    if (dte === 0) add(construction, 'fail', 'Échéance aujourd’hui', 'Il ne reste que la séance en cours : reconstruisez la stratégie sur une échéance à venir.');
    else if (dte != null && dte <= 7) add(construction, 'warn', 'Échéance très proche', `${dte} jour${dte > 1 ? 's' : ''} restant${dte > 1 ? 's' : ''} : le gamma et la perte de valeur temps dominent.`);
    else add(construction, 'ok', 'Stratégie construite et enregistrée', `${strategy.nIndex || 1} contrat(s) ${strategy.indexEtf || strategy.index} vendu(s), ${tickers.length} composants achetés${dte != null ? `, ${dte} jours restants` : ''}.`);

    const target = TARGET[strategy.sizingMethod || 'vega_neutral'], p = strategy.portfolio || {};
    const ref = target ? Math.abs(p[target[2]]) : 0, net = target ? Math.abs(p[target[1]]) : 0;
    if (!target) add(construction, 'manual', 'Aucun grec neutralisé', 'Un lot par titre : l’exposition nette est celle du Risk Lab, pas un pari pur sur la corrélation.');
    else if (!(ref > 0) || !isFinite(net)) add(construction, 'manual', `${target[0]} net non mesuré`, 'Stratégie enregistrée dans un ancien format : reconstruisez-la.');
    else add(construction, net / ref <= 0.1 ? 'ok' : 'warn', `${target[0]} net : ${pct(net / ref)} de la jambe indice`,
      net / ref <= 0.1 ? 'La structure est neutralisée, comme prévu.' : 'Au-delà de 10 %, la position parie aussi sur ce grec. Construction propose une taille qui l’annule mieux.');

    if (model && model.rhoImpl != null && model.rhoReal != null) {
      const prime = (model.rhoImpl - model.rhoReal) * 100, v = g.DXPremium.verdict(prime).key;
      add(construction, v === 'favorable' ? 'ok' : 'warn', `Prime de corrélation du panier ${prime > 0 ? 'positive' : 'négative'} : ${prime > 0 ? '+' : '−'}${Math.abs(prime).toFixed(1)} pts`,
        `L’indice price ${model.rhoImpl.toFixed(2)}, vos titres ont réalisé ${model.rhoReal.toFixed(2)} entre eux sur 60 séances${v === 'favorable' ? '' : v === 'neutre' ? ` : une prime sous ${g.DXPremium.COST_PTS} points ne paie pas les frais d’exécution` : ' : ils se dispersent moins que prévu'}.`);
    } else add(construction, 'manual', 'Prime de corrélation non mesurable', 'Corrélation implicite ou réalisée indisponible.');

    if (model) {
      // Coût : fourchette médiane mesurée de chaque jambe (aller-retour), face à ce que la position
      // rapporterait si la corrélation de l'INDICE (elle seule fait le P&L de la jambe vendue) restait où elle est.
      const ti = model.duration <= 45 ? 0 : model.duration <= 75 ? 1 : 2;
      const legs = [[model.indexEtf, model.idxPrem], ...model.perTicker.map(t => [t.ticker, t.greeks.premium * t.nContracts])];
      const sp = (t) => spreads?.[t]?.sp?.[ti] ?? null, unpriced = legs.filter(([t]) => sp(t) == null).map(([t]) => t);
      const gain = model.rhoIndex != null ? engine.expectedPnL(model, model.rhoIndex) : null;
      if (unpriced.length) add(construction, 'manual', 'Coût d’exécution non mesuré', `Aucune fourchette connue pour : ${names(unpriced)}.`);
      else {
        const cost = legs.reduce((s, [t, prem]) => s + prem * sp(t) / 100, 0), txt = `Environ ${money(cost).replace(/^\+/, '')} de fourchette aller-retour`;
        if (gain == null) add(construction, 'manual', 'Coût d’exécution à comparer à la prime', txt + '.');
        else add(construction, gain > cost ? 'ok' : 'warn', gain > cost ? 'La prime attendue dépasse le coût d’exécution' : 'Le coût d’exécution dépasse la prime attendue',
          `${txt}, contre ${money(gain)} espérés à l’échéance si la corrélation de l’indice reste à ${model.rhoIndex.toFixed(2)} et si les titres réalisent leur volatilité implicite.`);
      }

      // ── Risque ──
      const def = engine.SCENARIOS[0], params = engine.scenarioParams(def, model), pnl = engine.scenarioPnL(model, params).total;
      const engaged = model.idxPrem + model.compPrem;
      add(risk, pnl >= 0 ? 'ok' : 'warn', `Sell-off corrélé : ${money(pnl)}`,
        `Indice ${params.spot} % en ${params.days} jours, IV indice +${params.dIVidx} pts, titres +${params.dIVcomp} pts : ${pct(Math.abs(pnl) / engaged)} de la prime engagée.`);
      const bySector = {};
      model.perTicker.forEach(t => { bySector[t.sector] = (bySector[t.sector] || 0) + t.greeks.vega * t.nContracts; });
      const [sector, vega] = Object.entries(bySector).sort((a, b) => b[1] - a[1])[0], share = vega / model.compVega;
      if (sector === 'Autre') add(risk, 'manual', 'Concentration sectorielle à vérifier', 'Secteurs inconnus pour ces titres.');
      else add(risk, share > 0.6 ? 'warn' : 'ok', share > 0.6 ? 'Panier concentré sur un secteur' : 'Pas de concentration sectorielle au-delà de 60 %', `${sector} : ${pct(share)} du vega des composants.`);
      const hedged = strategy.deltaHedge && strategy.deltaHedge !== 'none', d = Math.abs(model.netDelta);
      add(risk, hedged || d <= 150 ? 'ok' : 'warn', hedged ? 'Delta couvert' : d <= 150 ? 'Delta résiduel faible' : 'Delta résiduel non couvert',
        hedged ? (strategy.deltaHedge === 'index' ? 'Par l’ETF de l’indice.' : 'Sous-jacent par sous-jacent.') : `${money(model.netDelta)} pour +1 % de marché.`);
      return done({ earningsBefore: before.map(e => e.symbol), selloff: { pnl, params } });
    }
    return done({ earningsBefore: before.map(e => e.symbol) });
  }

  g.DXTradeChecklist = { buildChecklist };
})(typeof globalThis !== 'undefined' ? globalThis : this);
