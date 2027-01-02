/* Team markers use the colors selected in the score keeper. This read-only
   script runs in the head so the first paint already has the saved pair. */
(function () {
  'use strict';

  const KEYS = { us: 'customUsColor', them: 'customDemColor' };
  const DEFAULTS = { us: '#4f8cff', them: '#ff5c5c' };
  const WHITE = '#ffffff';
  const PANEL_LUMINANCE = 0.033; // the lightest table surface behind team labels

  // Any stored value to a six-digit lower-case hex color, or '' if it is not one.
  function clean(v) {
    if (typeof v !== 'string') return '';
    let s = v.trim().replace(/^['"]+|['"]+$/g, '');
    if (!s) return '';
    if (s[0] !== '#') s = '#' + s;
    if (!/^#([0-9a-f]{3}){1,2}$/i.test(s)) return '';
    if (s.length === 4) s = '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    return s.toLowerCase();
  }
  const channels = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  function luminance(hex) {
    const [r, g, b] = channels(hex).map(v => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  function blend(a, b, t) {
    const x = channels(a);
    const y = channels(b);
    return '#' + x.map((v, i) => Math.round(v * (1 - t) + y[i] * t).toString(16).padStart(2, '0')).join('');
  }

  // Keep dark custom colors legible as small text on the table.
  function teamText(color) {
    let text = color;
    for (let t = 0.1; t <= 1 && contrast(luminance(text), PANEL_LUMINANCE) < 4.5; t += 0.1) text = blend(color, WHITE, t);
    return text;
  }

  function paint(el, us, them) {
    const s = el.style;
    s.setProperty('--primary-color', us);
    s.setProperty('--primary-text', teamText(us));
    s.setProperty('--accent-color', them);
    s.setProperty('--accent-text', teamText(them));
  }

  function read() {
    const get = k => {
      try { return clean(localStorage.getItem(k) || ''); } catch (e) { return ''; }
    };
    return { us: get(KEYS.us) || DEFAULTS.us, them: get(KEYS.them) || DEFAULTS.them };
  }

  function apply() {
    const now = read();
    paint(document.documentElement, now.us, now.them);
  }

  if (typeof document !== 'undefined') {
    apply();
    // Coming back to this page with the back button shows it as it was left; the colors may have changed since.
    addEventListener('pageshow', e => { if (e.persisted) apply(); });
  }

})();
