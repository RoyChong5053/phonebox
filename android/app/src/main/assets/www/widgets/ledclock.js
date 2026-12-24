import { bridge, h, LOCALE, t } from '../main.js';
import { W } from '../registry.js';

// ---------------------------------------------------------------- LED desk clock
// A bedside LED clock for the panel: seven-segment digits drawn as beveled SVG
// segments on a black glass face (o.style 'dot' swaps them for a 5x7 dot-matrix
// font over a ghost dot grid). Unlit segments/ghost dots stay faintly visible
// (real LED "ghosting"), lit ones glow in the chosen colour. A column on the right — the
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
// Dot-matrix digits (o.style 'dot'): a 5x7 font, one row string per glyph, '1' = lit cell.
const DOT_CELLS = [
  '01110 10001 10011 10101 11001 10001 01110',
  '00100 01100 00100 00100 00100 00100 01110',
  '01110 10001 00001 00010 00100 01000 11111',
  '01110 10001 00001 00110 00001 10001 01110',
  '00010 00110 01010 10010 11111 00010 00010',
  '11111 10000 11110 00001 00001 10001 01110',
  '00110 01000 10000 11110 10001 10001 01110',
  '11111 00001 00010 00100 01000 01000 01000',
  '01110 10001 10001 01110 10001 10001 01110',
  '01110 10001 10001 01111 00001 00010 01100',
].map((g) => {
  const cells = [];
  g.split(' ').forEach((row, y) => { [...row].forEach((ch, x) => { if (ch === '1') cells.push([x, y]); }); });
  return cells;
});
const DOT_ON = DOT_CELLS.map((cells) => {
  const on = new Array(35).fill(false);
  cells.forEach(([x, y]) => { on[y * 5 + x] = true; });
  return on;
});
const LED_COLORS = { green: '#35e86a', amber: '#ffb020', cyan: '#29d8ff', blue: '#6ea8ff', red: '#ff5566', white: '#eef6f2' };
const polys = (segs) => segs.map((s) => `<polygon points="${SEG_POLY[s]}"/>`).join('');

function makeDigit(cls, dot) {
  if (dot) {
    // HTML dot grid rather than SVG circles: the colon dots already render this way on every engine,
    // and fit() can measure a div's width reliably where a viewBox-only SVG's intrinsic size varies.
    const el = document.createElement('div');
    el.setAttribute('class', cls + ' led-ddot');
    const cells = Array.from({ length: 35 }, () => {
      const i = document.createElement('i');
      el.appendChild(i);
      return i;
    });
    return { el, cells, val: -1, dot: true };
  }
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 60 100');
  el.setAttribute('class', cls);
  el.innerHTML = `<g class="ghost">${polys(ALL_SEGS)}</g><g class="lit"></g>`;
  return { el, lit: el.querySelector('.lit'), val: -1, dot: false };
}
const setDigit = (d, v) => {
  if (d.val === v) return;
  d.val = v;
  if (d.dot) {
    const on = DOT_ON[v];
    d.cells.forEach((cell, i) => cell.classList.toggle('on', on[i]));
  } else d.lit.innerHTML = polys(DIGIT_SEGS[v].split(''));
};

W.ledclock = {
  bare: true, needs: ['tick'],
  create(box, { o }) {
    let fmt = null;
    if (o.zone) { try { fmt = new Intl.DateTimeFormat('en-GB', { timeZone: o.zone, hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' }); } catch (_) {} }
    const hour12 = o.hour12 === true, showSec = o.seconds === true;
    const led = LED_COLORS[o.color] || LED_COLORS.green;
    box.style.setProperty('--led', led);
    box.style.setProperty('--led-soft', led + '66');
    // Ghost dots/segments stay well below the lit ones (08 = ~3% alpha): bright enough to read as a real
    // unlit LED matrix up close, dark enough not to compete with the lit digits from across the room.
    box.style.setProperty('--led-dim', led + '08');
    const dotMode = o.style === 'dot';
    const face = h('div', 'led-face' + (dotMode ? ' dot' : ''));
    const time = h('div', 'led-time');
    if (hour12) time.append(h('div', 'led-ampm'));
    const d = [0, 1, 2, 3].map(() => makeDigit('led-d', dotMode));
    const colon = h('div', 'led-colon', h('i'), h('i'));
    time.append(d[0].el, d[1].el, colon, d[2].el, d[3].el);
    const sec = showSec ? [makeDigit('led-d sec', dotMode), makeDigit('led-d sec', dotMode)] : [];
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
    // Digit height: the largest that fits the face, measured rather than guessed.
    // The stats column's width and height depend on the font and on whether AM/PM
    // or the seconds digits are shown, so a fixed factor either overflows or keeps
    // the digits small with a gap before the column. Every padding and gap on the
    // face is in --dh, so measure at a known digit height and scale from there.
    const fit = () => {
      const w = box.clientWidth, hh = box.clientHeight;
      if (!w || !hh) return;
      const sideOn = w >= 300 && hh >= 90;
      if (w === fit.w && hh === fit.h && sideOn === fit.side) return; // only the size matters
      fit.w = w; fit.h = hh; fit.side = sideOn;
      face.classList.toggle('compact', !sideOn);
      const P = 100, apply = (d) => face.style.setProperty('--dh', d + 'px');
      const measure = (withSide) => {
        apply(P);
        return [time.offsetWidth, withSide ? side.offsetWidth : 0, withSide ? side.offsetHeight : 0];
      };
      // 28 = the face's left and right padding, 12 = its gap, 20 = top and bottom.
      const dhFor = ([tw, sw, sh], withSide) => P * Math.min(
        (w * .98) / (tw + sw + (withSide ? 12 : 0) + 28),
        (hh * .98) / (Math.max(P, sh) + 20));
      let withSide = sideOn, m = measure(withSide), dh = Math.max(16, dhFor(m, withSide));
      apply(dh);
      // The column's labels keep a minimum font size, so on a short face the column
      // can stay taller than the digits: step it aside instead of clipping it.
      if (withSide && side.offsetHeight + dh * .2 > hh) {
        withSide = false; face.classList.add('compact');
        m = measure(false); dh = Math.max(16, dhFor(m, false)); apply(dh);
      }
      // One last pass against the real layout: minimum font sizes make the text stop
      // scaling with --dh, so the probe can be a hair optimistic on a small face.
      for (let i = 0; i < 2; i++) {
        const over = Math.max(
          (time.offsetWidth + (withSide ? side.offsetWidth + dh * .12 : 0) + dh * .28) / (w * .995),
          (Math.max(time.offsetHeight, withSide ? side.offsetHeight : 0) + dh * .2) / (hh * .995));
        if (over <= 1) break;
        dh = Math.max(16, dh / over); apply(dh);
      }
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