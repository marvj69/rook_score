"use strict";

// Every file the browser app needs at runtime. Both the Vercel build and the
// GitHub Pages workflow stage exactly these files, so repository tooling, tests,
// source modules, and training data are never published.
module.exports = [
  "index.html",
  // Play vs. Bots: one self-contained page built from play/ (scripts/build-play-page.mjs).
  "play.html",
  "manifest.json",
  "service-worker.js",
  "css/app.min.css",
  // Keep the previous URL while cached HTML/CDN copies move to app.min.css.
  "css/app.css",
  "css/tailwind.css",
  "css/probability-explanation.css",
  "css/stats.css",
  "icons/icon-192x192.png",
  "icons/icon-512x512.png",
  ...require("./ios-launch-screens.cjs").flatMap(([width, height, scale]) => [
    `icons/startup-${width * scale}x${height * scale}.png`,
    `icons/startup-${height * scale}x${width * scale}.png`,
  ]),
  "js/analytics.js",
  "js/app.bundle.js",
  "js/voice-score.bundle.js",
  "js/probability-explanation.bundle.js",
  "js/stats.bundle.js",
  "js/firebase-init.js",
  "vendor/fonts/fraunces-latin.woff2",
  "vendor/fonts/Fraunces-OFL.txt",
  "vendor/fonts/big-shoulders-display-latin-900.woff2",
  "vendor/fonts/BigShouldersDisplay-OFL.txt",
  "vendor/canvas-confetti.min.js",
];
