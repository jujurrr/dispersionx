/* ═══════════════════════════════════════════════════════════════
   DispersionX — Référentiel statique et listes du mode invité
   Présentation des indices, ETF négociables, stockage local des listes.

   ⚠️ AUCUN chiffre de marché ici. Ce fichier contenait des cours, des volatilités, des scores et une
   checklist de démonstration, servis dès qu'un appel échouait : impossible alors de distinguer une
   mesure d'une invention. Une donnée manquante vaut `null` et s'affiche « indisponible ».
   ═══════════════════════════════════════════════════════════════ */
(function () {

  // Date des compositions et des poids (INDEX_ASOF, api/indices/[symbol]/components.js), affichée sur chaque indice.
  const ASOF = '2026-12-22';
  const INDICES = [
    {
      symbol: 'SPX', name: 'S&P 500', country_flag: '🇺🇸', currency: 'USD',
      n_components: 503, color: '#1f9d63', etf_proxy: 'SPY',
      options_liquid: true, description: 'Indice phare américain, très liquide, cash-settled. Taille notionnelle élevée.',
      difficulty: 'intermédiaire',
    },
    {
      symbol: 'NDX', name: 'Nasdaq-100', country_flag: '🇺🇸', currency: 'USD',
      n_components: 101, color: '#2bb877', etf_proxy: 'QQQ',
      options_liquid: true, description: 'Exposition forte au secteur tech/croissance. Volatilité implicite généralement plus élevée.',
      difficulty: 'avancé',
    },
    {
      symbol: 'DJI', name: 'Dow Jones', country_flag: '🇺🇸', currency: 'USD',
      n_components: 30, color: '#cba258', etf_proxy: 'DIA',
      options_liquid: false, description: '30 grandes capitalisations américaines. Liquidité options plus faible que SPX/NDX.',
      difficulty: 'débutant',
    },
    {
      symbol: 'CAC', name: 'CAC 40', country_flag: '🇫🇷', currency: 'EUR',
      n_components: 40, color: '#ab68d9', etf_proxy: 'CAC',
      options_liquid: false, description: 'Indice français. Options disponibles sur Euronext. Liquidité variable selon le sous-jacent.',
      difficulty: 'avancé',
    },
    {
      symbol: 'DAX', name: 'DAX 40', country_flag: '🇩🇪', currency: 'EUR',
      n_components: 40, color: '#f0a830', etf_proxy: 'EXS1',
      options_liquid: false, description: 'Indice allemand. Options EUREX disponibles. Liquidité correcte sur les grands composants.',
      difficulty: 'avancé',
    },
  ];

  // Ratio niveau d'indice / prix ETF proxy — miroir navigateur de la source
  // unique serveur api/_lib/proxy-scale.js (garder les deux synchronisés).
  // Repli quand un snapshot ne fournit pas etf_price.
  const PROXY_SCALE = {
    SPX: { etf: 'SPY', scale: 10 },
    NDX: { etf: 'QQQ', scale: 41 },
    DJI: { etf: 'DIA', scale: 100 },
    CAC: { etf: 'EWQ', scale: 196 },
    DAX: { etf: 'EWG', scale: 565 },
  };
  // Prix « négociable » de l'indice : celui de l'ETF proxy (QQQ, SPY…) — c'est
  // lui que le broker cote. Tous les modules de stratégie doivent passer par ici
  // pour que les valeurs (primes, notionnels, hedge) collent au marché réel.
  function tradableIndex(sn, symbol) {
    const p = PROXY_SCALE[symbol] || null;
    const etf = (sn && sn.etf) || (p && p.etf) || symbol;
    let price = sn && sn.etf_price != null ? sn.etf_price : null;
    if (price == null && sn && sn.price != null) price = p ? sn.price / p.scale : sn.price;
    return { etf, price };
  }
  window.DXProxy = { PROXY_SCALE, tradableIndex };

  // ── Listes du mode INVITÉ (localStorage) — connecté, elles vivent dans Supabase (src/cloud.js) ──
  // Les scores ne sont pas stockés ici : ils se lisent dans DXStore (scoreOf / listScore), calculés du jour.
  const EXAMPLES = [
    { id: 'list-1', name: 'Tech SPX Core', index_symbol: 'SPX', description: 'Exemple — grandes valeurs technologiques du S&P 500',
      created_at: '2026-06-08', updated_at: '2026-06-15', tickers: ['NVDA', 'MSFT', 'META', 'AVGO', 'TSLA'] },
    { id: 'list-2', name: 'NDX Volatilité', index_symbol: 'NDX', description: 'Exemple — valeurs volatiles du Nasdaq-100',
      created_at: '2026-06-12', updated_at: '2026-06-18', tickers: ['NVDA', 'TSLA', 'META', 'AMZN'] },
  ].map(({ tickers, ...l }) => ({ ...l, n_items: tickers.length, items: tickers.map(ticker => ({ ticker, score_data: null, added: l.created_at })) }));

  const LS_LISTS = 'dx-lists';
  function _loadLists() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_LISTS) || 'null');
      // Listes d'avant : leurs scores sans détail étaient des chiffres de démonstration.
      if (s) { s.forEach(l => { delete l.avg_score; (l.items || []).forEach(i => { if (!i.score_data) delete i.score; }); }); return s; }
    } catch {}
    return EXAMPLES;
  }
  let LISTS = _loadLists();
  function _saveLists() { try { localStorage.setItem(LS_LISTS, JSON.stringify(LISTS)); } catch {} }
  function _findList(id) { return LISTS.find(l => l.id === id); }
  const _today = () => new Date().toISOString().slice(0, 10);
  function _touch(l) { l.n_items = (l.items || []).length; l.updated_at = _today(); }

  INDICES.forEach(i => { i.asof = ASOF; });
  window.DXIndices = INDICES;
  window.DXLocalLists = {
    get lists() { return LISTS; },
    createList: (name, index_symbol, description) => {
      const l = { id: 'list-' + Date.now(), name, index_symbol, description, group_name: null, n_items: 0,
        created_at: _today(), updated_at: _today(), items: [] };
      LISTS.push(l); _saveLists(); return l;
    },
    deleteList: (id) => { LISTS = LISTS.filter(l => l.id !== id); _saveLists(); return { success: true }; },
    // Renomme une liste (chaîne non vide). Stocké dans dx-lists.
    renameList: (id, name) => {
      const l = _findList(id); if (!l) return { success: false };
      const nm = String(name || '').trim(); if (!nm) return { success: false };
      l.name = nm; l.updated_at = _today(); _saveLists();
      return { success: true, name: nm };
    },
    // Affecte une liste à un groupe (chaîne) ou null (aucun). Stocké dans dx-lists.
    setListGroup: (id, group_name) => {
      const l = _findList(id); if (!l) return { success: false };
      l.group_name = (group_name && String(group_name).trim()) || null; _saveLists();
      return { success: true, group_name: l.group_name };
    },
    addListItem: (id, ticker, score_data) => {
      const l = _findList(id); if (!l) return { success: false };
      l.items = l.items || [];
      const existing = l.items.find(i => i.ticker === ticker);
      if (existing) { if (score_data != null) existing.score_data = score_data; }
      else l.items.push({ ticker, score_data: score_data || null, added: _today() });
      _touch(l); _saveLists();
      return { success: true };
    },
    removeListItem: (id, ticker) => {
      const l = _findList(id); if (!l) return { success: false };
      l.items = (l.items || []).filter(i => i.ticker !== ticker);
      _touch(l); _saveLists(); return { success: true };
    },
    importLists: (parsed) => {
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      let n = 0;
      arr.forEach(raw => {
        if (!raw || !raw.name) return;
        const l = { ...raw, id: 'list-' + Date.now() + '-' + (n++), items: raw.items || [] };
        _touch(l); LISTS.push(l);
      });
      _saveLists(); return { imported: n, message: n + ' liste(s) importée(s)' };
    },
  };
})();
