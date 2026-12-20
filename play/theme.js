/* Team colors. The score keeper tints everything from two colors, one per
   team, which the player picks in its settings and which it keeps under the
   two storage keys below. The table is lit in the same pair. This only reads
   them: colors are changed in the keeper, in one place.
   This runs in the head, so the first paint already has the saved colors. */
(function () {
  'use strict';

  const KEYS = { us: 'customUsColor', them: 'customDemColor' };
  const DEFAULTS = { us: '#4f8cff', them: '#ff5c5c' };
  const WHITE = '#ffffff';
  const DARK_INK = '#0b1020';
  const PANEL_LUMINANCE = 0.0108; // the dark panels that team-colored text has to read on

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

  // What goes with a team color: the ink that reads on top of it, and a shade of it light enough to read as text on a dark panel.
  function tokens(color) {
    const ink = contrast(1, luminance(color)) >= 2.5 ? WHITE : DARK_INK;
    let text = color;
    for (let t = 0.1; t <= 1 && contrast(luminance(text), PANEL_LUMINANCE) < 4.5; t += 0.1) text = blend(color, WHITE, t);
    return { ink, text };
  }

  function paint(el, us, them) {
    const a = tokens(us);
    const b = tokens(them);
    const lip = ink => (ink === WHITE ? '0 2px 0 rgba(0, 0, 0, .2)' : 'none');
    const s = el.style;
    s.setProperty('--primary-color', us);
    s.setProperty('--primary-ink', a.ink);
    s.setProperty('--primary-text', a.text);
    s.setProperty('--primary-ink-shadow', lip(a.ink));
    s.setProperty('--accent-color', them);
    s.setProperty('--accent-ink', b.ink);
    s.setProperty('--accent-text', b.text);
    s.setProperty('--accent-ink-shadow', lip(b.ink));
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

  self.TeamColors = { DEFAULTS, clean, tokens, paint, read };
})();
