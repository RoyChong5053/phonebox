import { bridge, h, LOCALE, t } from '../main.js';
import { W } from '../registry.js';

// ---------------------------------------------------------------- LED desk clock
// A bedside LED clock for the panel: seven-segment digits drawn as beveled SVG
// segments on a black glass face. Unlit segments stay faintly visible (real LED
// "ghosting"), lit ones glow in the chosen colour. A column on the right — the
// way a bedside clock carries its extras — shows the weekday, the date and the
// phone's battery; on boxes too small for it the column steps aside and the
// digits take the whole face. The layout re-flows with the widget size.
const SEG_POLY = {
  a: '6,1 54,1 59,6 54,11 6,11 1,6',
  g: '6,45 54,45 59,50 54,55 6,55 1,50',
  d: '6,89 54,89 59,94 54,99 6,99 1,94',
  f: '1,7 6,2 11,7 11,43 6,48 1,43',
  b: '49,7 54,2 59,7 59,43 54,48 49,43',
  e: '1,57 6,52 11,57 11,93 6,98 1,93',
  c: '49,57 54,52 59,57 59,93 54,98 49,93',
};
const ALL_SEGS = Object.keys(SEG_POLY);
const DIGIT_SEGS = ['abcdef', 'bc', 'abged', 'abgcd', 'fgbc', 'afgcd', 'afgedc', 'abc', 'abcdefg', 'abcdfg'];
const LED_COLORS = { green: '#35e86a', amber: '#ffb020', cyan: '#29d8ff', blue: '#6ea8ff', red: '#ff5566', white: '#eef6f2' };
const polys = (segs) => segs.map((s) => `<polygon points="${SEG_POLY[s]}"/>`).join('');

function makeDigit(cls) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 60 100');
  el.setAttribute('class', cls);
  el.innerHTML = `<g class="ghost">${polys(ALL_SEGS)}</g><g class="lit"></g>`;
  return { el, lit: el.querySelector('.lit'), val: -1 };
}
const setDigit = (d, v) => { if (d.val !== v) { d.val = v; d.lit.innerHTML = polys(DIGIT_SEGS[v].split('')); } };

W.ledclock = {
  bare: true, needs: ['tick'],
  create(box, { o }) {
    let fmt = null;
    if (o.zone) { try { fmt = new Intl.DateTimeFormat('en-GB', { timeZone: o.zone, hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' }); } catch (_) {} }
    const hour12 = o.hour12 === true, showSec = o.seconds === true;
    const led = LED_COLORS[o.color] || LED_COLORS.green;
    box.style.setProperty('--led', led);
    box.style.setProperty('--led-soft', led + '66');
    box.style.setProperty('--led-dim', led + '14');
    const face = h('div', 'led-face');
    const time = h('div', 'led-time');
    if (hour12) time.append(h('div', 'led-ampm'));
    const d = [0, 1, 2, 3].map(() => makeDigit('led-d'));
    const colon = h('div', 'led-colon', h('i'), h('i'));
    time.append(d[0].el, d[1].el, colon, d[2].el, d[3].el);
    const sec = showSec ? [makeDigit('led-d sec'), makeDigit('led-d sec')] : [];
    if (showSec) time.append(h('div', 'led-sep'), sec[0].el, sec[1].el);
    const row = (key) => { const val = h('div', 'led-val'); return { el: h('div', 'led-row', h('div', 'led-lab', t(key)), val), val }; };
    const rWeek = row('led.week'), rDate = row('led.date'), rBatt = row('led.batt');
    const side = h('div', 'led-side', rWeek.el, rDate.el, rBatt.el);
    face.append(time, side);
    box.append(face);
    if (!bridge) rBatt.el.remove(); // the desktop editor has no phone battery to show
    const paintBatt = () => {
      if (!bridge) return;
      try { const b = JSON.parse(bridge.battery()); if (b && b.level >= 0) rBatt.val.textContent = (b.plugged ? '⚡' : '') + Math.round(b.level) + '%'; } catch (_) {}
    };
    paintBatt();
    // Digit height: as tall as the face allows, but never wider than the space
    // left beside the stats column (the way a bedside clock puts its extras on
    // the right). Measured from the real box in plain px — the panel phone runs
    // a small CSS viewport that the panel scales up, so no fixed "wide enough"
    // pixel line: the column stays unless the box is tiny in absolute terms,
    // and its width (set by its own minimum font sizes) is measured, not guessed.
    const factor = 3.08 + (showSec ? 1.32 : 0) + (hour12 ? 1 : 0);
    const fit = () => {
      const w = box.clientWidth, hh = box.clientHeight;
      if (!w || !hh) return;
      const sideOn = w >= 300 && hh >= 90;
      face.classList.toggle('compact', !sideOn);
      const sideW = sideOn ? side.offsetWidth + Math.max(10, hh * 0.08) : 0;
      face.style.setProperty('--dh', Math.max(16, Math.min(hh * 0.72, (w * 0.94 - sideW) / factor)) + 'px');
    };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(fit).observe(box);
    let shown = '', shownSec = '', shownDay = '', battAt = -1;
    const pad2 = (x) => String(x).padStart(2, '0');
    const update = () => {
      const now = new Date();
      let H, M, S;
      if (fmt) { const p = Object.fromEntries(fmt.formatToParts(now).map((x) => [x.type, +x.value])); [H, M, S] = [p.hour, p.minute, p.second]; }
      else { [H, M, S] = [now.getHours(), now.getMinutes(), now.getSeconds()]; }
      const key = pad2(hour12 ? H % 12 || 12 : H) + pad2(M);
      if (key !== shown) {
        shown = key;
        setDigit(d[0], +key[0]); setDigit(d[1], +key[1]); setDigit(d[2], +key[2]); setDigit(d[3], +key[3]);
        const ap = time.querySelector('.led-ampm');
        if (ap) ap.textContent = H < 12 ? 'AM' : 'PM';
      }
      if (showSec) { const sk = pad2(S); if (sk !== shownSec) { shownSec = sk; setDigit(sec[0], +sk[0]); setDigit(sec[1], +sk[1]); } }
      colon.classList.toggle('off', S % 2 === 1);
      const day = now.toDateString();
      if (day !== shownDay) {
        shownDay = day;
        rWeek.val.textContent = now.toLocaleDateString(LOCALE, { weekday: 'short' });
        rDate.val.textContent = now.toLocaleDateString(LOCALE, { month: 'numeric', day: 'numeric' });
      }
      const half = Math.floor(now.getTime() / 30000);
      if (half !== battAt) { battAt = half; paintBatt(); }
      fit();
    };
    update();
    return { update };
  },
};