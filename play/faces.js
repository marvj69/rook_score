/* The two web faces are a refinement, not a requirement. They load without
   holding the page up; the page waits a moment for them so the opening screen
   is drawn once, and goes on in the device's own faces when the network is
   slow or missing. This runs in the head, before the stylesheet link that
   calls facesReady. */
(function () {
  'use strict';

  const WAIT_MS = 400;
  const root = document.documentElement;
  const show = () => root.classList.remove('faces-wait');

  root.classList.add('faces-wait');
  setTimeout(show, WAIT_MS);
  self.facesReady = () => {
    const faces = document.fonts;
    if (!faces || !faces.load) return show();
    Promise.all([faces.load('900 1em "Big Shoulders Display"'), faces.load('400 1em "Atkinson Hyperlegible Next"')]).then(show, show);
  };
})();
