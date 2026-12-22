/* Généré par backtest/build_corr_history.mjs — NE PAS éditer à la main.
   Historique de la PRIME DE CORRÉLATION (ρ implicite à 30 j − ρ réalisée sur 60 séances), en POINTS, mesurée
   comme sur le site et avec les titres et les poids de chaque époque. premiumPts = 21 quantiles réguliers
   p0, p5, … p100, une mesure par semaine de 2022 à 2026.
   Consommé par le Correlation Lab (panneau « Régime de corrélation ») et par Construction (situer, dans son
   histoire, la prime qu'il faut capturer pour couvrir le spread). */
window.DXCorrBaseline = {
  SPX: {
    label: "S&P 500", window: "2022–2026", n: 228,
    premiumPts: [-39.1, -18.5, -13.2, -10, -8.8, -6.7, -5.3, -4.7, -4.1, -3.5, -3, -2.2, -0.8, 0.4, 1.3, 2.8, 4.2, 7.3, 10, 15, 35.5],
  },
  NDX: {
    label: "Nasdaq 100", window: "2022–2026", n: 229,
    premiumPts: [-35.7, -12.6, -10.2, -7.3, -4.9, -2.8, -1.4, -0.3, 1.3, 2.2, 3.3, 4.4, 5.8, 6.9, 8.3, 9.6, 10.8, 12.6, 14.8, 17.1, 29.4],
  },
  DJI: {
    label: "Dow Jones", window: "2022–2026", n: 228,
    premiumPts: [-33.3, -14.4, -10.4, -7.5, -5.9, -4.7, -3.6, -2.3, -1.5, -0.3, 1.1, 2.3, 2.9, 3.3, 4.5, 6, 7.2, 9.5, 11.3, 17.8, 29.8],
  },
};
