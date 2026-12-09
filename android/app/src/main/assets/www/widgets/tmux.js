import { API, PANEL_HEADERS, curPage, h, pages, t } from '../main.js';
import { W } from '../registry.js';

// ---------------------------------------------------------------- tmux mirror
// A read-only window onto a tmux pane: on this PC, or on a machine reached by the
// ssh alias in the widget's host option (the names in ~/.ssh/config — helper scripts
// like the Vast.ai one keep those fresh, so a rented instance needs no setting here).
// The agent runs `tmux capture-pane -p -e` and the pane arrives with its ANSI colours,
// so TUI screens like btop or nvtop are drawn as they look in a terminal. The font
// scales so the whole pane fits the widget; a pane wider than the smallest readable
// font scrolls sideways instead of shrinking into nothing. Nothing is ever sent back.
const A16 = ['#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5',
  '#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff'];
const c256 = (n) => {
  if (n < 16) return A16[n] || A16[7];
  if (n < 232) {
    const i = n - 16, step = (x) => (x === 0 ? 0 : 55 + x * 40);
    return '#' + [step(Math.floor(i / 36)), step(Math.floor(i / 6) % 6), step(i % 6)]
      .map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  const g = 8 + (n - 232) * 10;
  return '#' + [g, g, g].map((x) => x.toString(16).padStart(2, '0')).join('');
};
const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// capture-pane -e decorates with SGR (ESC [ … m); anything else — cursor moves, OSC
// links, charset selectors — is skipped so no stray sequence can reach the page.
// The whole pattern is one capture group so that split() keeps the sequences in the
// result: text and escapes then alternate, and the odd slots are the ones to interpret.
const ESC_RE = /(\x1b\[[0-9;:?<>=]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]|\x1b[\s\S])/g;

/** One tmux pane's text (with its escape sequences) as HTML lines. */
function ansiHtml(text) {
  const st = { fg: '', bg: '', b: 0, d: 0, i: 0, u: 0, v: 0, s: 0 };
  const reset = () => Object.assign(st, { fg: '', bg: '', b: 0, d: 0, i: 0, u: 0, v: 0, s: 0 });
  const css = () => {
    let fg = st.fg, bg = st.bg;
    if (st.v) { const f = fg || '#0c100e', b = bg || '#dfe7e3'; fg = b; bg = f; } // inverse video
    const p = [];
    if (fg) p.push('color:' + fg);
    if (bg) p.push('background:' + bg);
    if (st.b) p.push('font-weight:700');
    if (st.d) p.push('opacity:.55');
    if (st.i) p.push('font-style:italic');
    const td = [];
    if (st.u) td.push('underline');
    if (st.s) td.push('line-through');
    if (td.length) p.push('text-decoration:' + td.join(' '));
    return p.join(';');
  };
  const sgr = (params) => {
    const p = params.split(';');
    for (let k = 0; k < p.length; k++) {
      const n = p[k] === '' ? 0 : +p[k];
      if (!(n >= 0)) continue;
      if (n === 0) reset();
      else if (n === 1) st.b = 1;
      else if (n === 2) st.d = 1;
      else if (n === 3) st.i = 1;
      else if (n === 4) st.u = 1;
      else if (n === 7) st.v = 1;
      else if (n === 9) st.s = 1;
      else if (n === 22) { st.b = 0; st.d = 0; }
      else if (n === 23) st.i = 0;
      else if (n === 24) st.u = 0;
      else if (n === 27) st.v = 0;
      else if (n === 29) st.s = 0;
      else if (n >= 30 && n <= 37) st.fg = A16[n - 30];
      else if (n === 39) st.fg = '';
      else if (n >= 40 && n <= 47) st.bg = A16[n - 40];
      else if (n === 49) st.bg = '';
      else if (n >= 90 && n <= 97) st.fg = A16[n - 82];
      else if (n >= 100 && n <= 107) st.bg = A16[n - 92];
      else if (n === 38 || n === 48 || n === 58) {
        const mode = +p[k + 1];
        if (mode === 5) {
          const c = c256(+p[k + 2] || 0);
          if (n === 38) st.fg = c; else if (n === 48) st.bg = c;
          k += 2;
        } else if (mode === 2) {
          const hex = '#' + [2, 3, 4].map((j) => ((+p[k + j] || 0) & 255).toString(16).padStart(2, '0')).join('');
          if (n === 38) st.fg = hex; else if (n === 48) st.bg = hex;
          k += 4;
        } else k += 1;
      }
    }
  };
  let html = '<div class="tm-line">';
  const parts = text.split(ESC_RE);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i & 1) { if (part[1] === '[' && part.endsWith('m')) sgr(part.slice(2, -1)); continue; }
    // the style is constant inside one text run: escapes are the run boundaries
    const style = css();
    const segs = part.split('\n');
    for (let j = 0; j < segs.length; j++) {
      if (j) html += '</div><div class="tm-line">';
      const seg = segs[j].replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
      if (seg) html += style ? `<span style="${style}">${escHtml(seg)}</span>` : escHtml(seg);
    }
  }
  return html + '</div>';
}

// What each failure reason says, and how the status dot looks. 'offline' is the fetch
// itself failing (the agent is away); the rest come from the agent's answer.
const REASONS = {
  'no-server': ['w.tmux.noServer', 'warn'],
  'no-session': ['w.tmux.noSession', 'warn'],
  'no-tmux': ['w.tmux.noTmux', 'warn'],
  'no-ssh': ['w.tmux.noSsh', 'warn'],
  'unreachable': ['w.tmux.unreachable', 'err'],
  'timeout': ['w.tmux.timeout', 'err'],
  'bad-host': ['w.tmux.badHost', 'err'],
  'bad-session': ['w.tmux.badSession', 'err'],
  'capture-failed': ['w.tmux.captureFailed', 'err'],
  'error': ['w.tmux.captureFailed', 'err'],
  offline: ['w.offline', 'err'],
};

W['tmux-mirror'] = {
  bare: true, needs: ['tick'],
  create(box, { o, page }) {
    box.classList.add('tm');
    const host = String(o.host || '').trim();
    const want = String(o.session || '').trim();
    const every = Math.max(1, Math.min(60, +o.interval || 2)) * 1000;
    const qs = 'host=' + encodeURIComponent(host) + '&session=' + encodeURIComponent(want);

    const dot = h('i', 'tm-dot');
    const title = h('div', 'tm-title');
    const head = h('div', 'tm-head', dot, host ? h('span', 'tm-host', host) : null, title);
    const screen = h('div', 'tm-screen');
    const note = h('div', 'tm-note', t('w.loading'));
    box.append(head, screen, note);

    let alive = true, polling = false, lastPoll = 0, lastText = null, lastSig = '';
    let cols = 0, rows = 0;
    const visible = () => !document.body.classList.contains('night') && pages[curPage] === page && !box.closest('.stack-item:not(.active)');

    // The whole pane into the widget: as large a font as both dimensions allow.
    // Below the readable floor the screen scrolls sideways instead of shrinking.
    // 16/12 px are the screen's padding (5px 7px in the CSS); +1 column of slack
    // keeps rounding from tipping a full-width pane into a scrollbar.
    const fit = () => {
      const bw = screen.clientWidth - 16, bh = screen.clientHeight - 12;
      if (!bw || !bh || !cols || !rows) return;
      const fw = bw / (cols * 0.602 + 1); // a monospace advance is ~0.6em
      const fh = bh / (rows * 1.25);      // line-height 1.25 in the CSS
      screen.style.fontSize = Math.max(5.5, Math.min(15, fw, fh)).toFixed(2) + 'px';
    };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(fit).observe(box);

    const render = (d) => {
      if (!d || d.ok !== true) {
        const [key, cls] = REASONS[d && d.reason] || REASONS.error;
        dot.className = 'tm-dot ' + cls;
        dot.title = (d && d.reason) || 'offline';
        if (lastText === null) { screen.innerHTML = ''; note.textContent = t(key); note.hidden = false; }
        else { note.hidden = true; screen.classList.add('stale'); } // keep the last frame, dimmed
        return;
      }
      dot.className = 'tm-dot ok';
      dot.title = d.session || '';
      screen.classList.remove('stale');
      note.hidden = true;
      const sig = (d.session || '') + '|' + (d.window || '');
      if (sig !== lastSig) {
        lastSig = sig;
        title.textContent = (d.session || want || '?') + (d.window ? ' · ' + d.window : '');
      }
      if (d.text !== lastText) {
        lastText = d.text;
        const raw = String(d.text ?? '');
        // measure what is drawn, not what was sent: the escape sequences take up no room on screen
        const lines = raw.replace(ESC_RE, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').split('\n');
        rows = lines.length;
        cols = 1;
        for (const l of lines) cols = Math.max(cols, l.replace(/\t/g, '    ').length);
        screen.innerHTML = ansiHtml(raw);
        fit();
      }
    };

    const poll = async () => {
      if (polling) return;
      polling = true; lastPoll = Date.now();
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), every + 4000);
        try {
          const r = await fetch(`${API}/tmux/pane?${qs}`, { cache: 'no-store', headers: PANEL_HEADERS, signal: ctl.signal });
          if (!alive) return;
          render(r.ok ? await r.json() : { ok: false, reason: 'error' });
        } finally { clearTimeout(timer); }
      } catch (_) { if (alive) render({ ok: false, reason: 'offline' }); }
      finally { polling = false; }
    };

    return {
      update() {
        // only while this widget is actually showing, and at most once per interval
        if (!alive || !visible()) return;
        if (Date.now() - lastPoll >= every) poll();
      },
      destroy() { alive = false; },
    };
  },
};
