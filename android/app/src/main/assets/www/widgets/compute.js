import { D, ago, bridge, chart, en, h, HIST, r1, t } from '../main.js';
import { W } from '../registry.js';

// ---------------------------------------------------------------- compute units
// Machines monitored elsewhere (the LG-V35's Termux collects them over SSH) and pushed into the agent:
//
//   POST /api/push/compute?ttl=30
//   { "v": 1, "nodes": [{ "id": "loq", "name": "Lenovo LOQ", "online": true, "ping": 3,
//       "cpu": 42.1, "cores": 16, "ram_used": 8234, "ram_total": 16384,
//       "bat": 87, "bat_state": "Charging", "temp": 71,
//       "gpu": 58, "gpu_temp": 77, "gpu_mem_used": 1200, "gpu_mem_total": 8188 }] }
//
// RAM is in MB. A field that the machine cannot report (CPU on an Android/Termux node) is null, not zero.
// `nodes` in the options is either the comma list typed in the old editor or (from the dropdown) an array.

const pctOf = (v) => (v == null || !Number.isFinite(+v) ? null : Math.max(0, Math.min(100, +v)));
const level = (p) => (p == null ? '' : p >= 90 ? ' hot' : p >= 70 ? ' warm' : '');
// The machine a node is about: a computer (💻) or the panel's own phone (📱); a field that is null is "not this".
const devIcon = (n) => (n && (n.local || n.kind === 'android')) ? '📱' : '💻';

function battery(n) {
  let pct = n.bat, chg = n.bat_state === 'Charging' || n.bat_state === 'Full' || n.ac === true;
  // This phone cannot read its own battery through Termux; the app can (same source as the panel's status line).
  if (pct == null && n.local && bridge) {
    try {
      const b = JSON.parse(bridge.battery());
      if (b && b.level >= 0) { pct = b.level; chg = !!b.plugged; }
    } catch (_) {}
  }
  // On AC power with no usable battery (a device always plugged in, dead battery): a
  // plug icon, not a percentage. A laptop plugged in still reports a real battery, so
  // it keeps its % (with the charging bolt).
  // chg rides along so callers can mark the battery display (blue breathing outline while charging, red below 30%).
  if (n.ac && !pct) return { text: 'AC', pct: null, ac: true, chg };
  if (typeof pct === 'string' && pct) return { text: pct, pct: null, chg };
  if (pct == null) return { text: null, pct: null, chg };
  return { text: (chg ? '⚡' : '') + Math.round(pct) + '%', pct, chg };
}

// A horizontal load bar with a label on the left and the value on the right (CPU/RAM/BAT).
// opts.noBar = show only the value (CPU "number" mode); an empty label drops the label slot so no width is reserved.
function bar(label, cls, p, text, valClass, opts) {
  const barEl = h('i', 'cu-bar', h('em'));
  barEl.querySelector('em').style.width = p != null ? p + '%' : '0';
  const val = h('span', 'cu-val' + (valClass || '') + level(p), text || '');
  const kids = [];
  if (label) kids.push(h('span', 'cu-lbl', label));
  if (!(opts && opts.noBar)) kids.push(barEl);
  kids.push(val);
  return h('div', 'cu-bar-row ' + cls, ...kids);
}

W.compute = {
  needs: ['push', 'tick'],
  create(box, { o }) {
    const key = o.key || 'compute';
    // single device = a load dashboard (top-right icon, horizontal bars); several = a list of bars each
    // graph mode (o.mode === "graph") = one device as a CPU-graph card (see the branch below).
    const list = Array.isArray(o.nodes) ? o.nodes : String(o.nodes || '').split(',');
    const only = list.map((s) => String(s).trim()).filter(Boolean);
    const compact = o.compact === true;
    // graph mode: the first node as a single-device CPU-graph card (mimics the stat/chart widget) — title top-left,
    // device name top-right, CPU % + temp/RAM/battery chips, and a live CPU curve below. "Pair with a page" is just
    // placement: this instance shows whatever the "Only these nodes" list resolves to, wherever you put it.
    const graph = o.mode === 'graph' || o.graph === true || String(o.graph) === 'true';
    const title = h('div', 'w-title', o.title ? o.title : en('Compute units'));
    if (graph) {
      const cpuHist = [];
      let chipsSig = ''; // the chip row last drawn; kept as-is while its texts/classes are unchanged (see render)
      const sName = h('span', 's-name');
      const val = h('b', null, '—');
      const unit = h('small', null, '%');
      const chips = h('span', 'chips');
      box.classList.add('cu-graph');
      box.style.setProperty('--c', '#38bdf8');
      const canvas = h('canvas', 'cu-graph-canvas');
      box.append(h('div', 's-head', h('span', 's-label', title), sName), h('div', 's-main', val, unit, chips), canvas);
      const render = () => {
        const item = D.push[key];
        const data = item && item.data && typeof item.data === 'object' && !Array.isArray(item.data) ? item.data : null;
        let nodes = data && Array.isArray(data.nodes) ? data.nodes : [];
        if (only.length) nodes = nodes.filter((n) => only.includes(n.id) || only.includes(n.name));
        if (!nodes.length) {
          box.classList.remove('cu-off');
          val.textContent = '—';
          chips.replaceChildren();
          chipsSig = '';
          chart(canvas, []);
          return;
        }
        const n = nodes[0];
        const cpu = pctOf(n.cpu);
        const temp = n.temp == null ? null : Math.round(n.temp);
        // Integer GB (not "12.3/31GB"): the graph tile is narrow, and every character in this row competes with
        // the value and the other chips for the same line (see the .cu-graph rules in style.css).
        const ramText = n.ram_used != null && n.ram_total ? `${Math.round(n.ram_used / 1024)}/${Math.round(n.ram_total / 1024)}G` : null;
        const bat = battery(n);
        const kids = [];
        if (temp != null) kids.push(h('span', 'chip', '🌡 ' + temp + '°'));
        if (ramText) kids.push(h('span', 'chip', ramText));
        if (bat.text) kids.push(h('span', 'chip' + (bat.chg ? ' bat-charging' : bat.pct != null && bat.pct < 30 ? ' bat-low' : ''), bat.ac ? '🔌 ' + bat.text : bat.text));
        // advance the curve every tick (online only, so an offline node holds its last reading instead of flatlining)
        if (n.online) { cpuHist.push(cpu != null ? cpu : 0); if (cpuHist.length > HIST) cpuHist.shift(); }
        val.textContent = n.online && cpu != null ? Math.round(cpu) : '—';
        box.classList.toggle('cu-off', !n.online);
        sName.textContent = n.name || n.id || '?';
        // Replace the chips only when their texts/classes actually changed: render() runs every tick, and
        // recreating the battery chip each second would restart its breathing animation (and churn DOM) for nothing.
        const sig = kids.map((k) => k.className + '=' + k.textContent).join('|');
        if (sig !== chipsSig) { chipsSig = sig; chips.replaceChildren(...kids); }
        chart(canvas, [{ data: cpuHist, color: '#38bdf8', max: 100 }], { style: o.style, warn: true, warnAt: o.warnAt, hotAt: o.hotAt, warnColor: o.warnColor, hotColor: o.hotColor });
      };
      return { update: render };
    }
    const meta = h('span', 'w-sub');
    const rows = h('div', 'cu-rows');
    // the device glyph of the instance, pinned to the top-right: computer 💻 or phone 📱
    const devIco = h('span', 'cu-ico', '💻');
    const head = h('div', 'cu-head', title, devIco, meta);
    box.append(head, rows);
    if (compact) box.classList.add('compact');
    let lastAt = null, lastNodes = '';

    const row = (n) => {
      const cpu = pctOf(n.cpu);
      const ramPct = n.ram_used != null && n.ram_total ? (n.ram_used / n.ram_total) * 100 : null;
      const ramText = n.ram_total ? `${r1(n.ram_used / 1024)}/${Math.round(n.ram_total / 1024)}GB` : null;
      const cpuText = cpu == null ? '—' : Math.round(cpu) + '%';
      const temp = n.temp == null ? null : Math.round(n.temp) + '°';
      const bat = battery(n);
      const cpuMeter = o.cpu === 'number' ? bar('', 'cu-cpu', cpu, cpuText, { noBar: true }) : bar('', 'cu-cpu', cpu, cpuText);
      const el = h('div', 'cu-row' + (n.online ? '' : ' off'),
        h('span', 'cu-dot'),
        h('span', 'cu-ico', devIcon(n)),
        h('span', 'cu-name', h('b', null, n.name || n.id || '?'),
          temp ? h('small', 'cu-temp-tag', ' · 🌡 ' + temp) : null),
        h('span', 'cu-ping', n.online ? (n.ping == null ? '' : Math.round(n.ping) + 'ms') : 'offline'),
        h('span', 'cu-meters', cpuMeter,
          compact ? null : bar('RAM', 'cu-ram', ramPct, ramText || '—')),
        compact ? null : h('span', 'cu-foot',
          h('span', 'cu-bat' + (bat.pct != null && bat.pct <= 15 ? ' low' : '') + (bat.chg ? ' bat-charging' : bat.pct != null && bat.pct < 30 ? ' bat-low' : ''),
            (bat.text ? (bat.ac ? '🔌 ' + bat.text : bat.text) : ''))));
      if (n.gpu != null) el.title = `GPU ${Math.round(n.gpu)}%${n.gpu_temp != null ? ' · ' + Math.round(n.gpu_temp) + '°C' : ''}${n.gpu_mem_total ? ' · ' + r1(n.gpu_mem_used / 1024) + '/' + Math.round(n.gpu_mem_total / 1024) + ' GB VRAM' : ''}`;
      return el;
    };

    // One device: a clean load dashboard (CPU / RAM / battery bars + temperature), icon top-right.
    const solo = (n) => {
      const cpu = pctOf(n.cpu);
      const ramPct = n.ram_used != null && n.ram_total ? (n.ram_used / n.ram_total) * 100 : null;
      const ramText = n.ram_total ? `${r1(n.ram_used / 1024)}/${Math.round(n.ram_total / 1024)}GB` : null;
      const cpuText = cpu == null ? '—' : Math.round(cpu) + '%';
      const bat = battery(n);
      const temp = n.temp == null ? null : Math.round(n.temp);
      const offline = !n.online;
      const batBar = bat.ac
        ? h('span', 'cu-solo-bat' + (bat.chg ? ' bat-charging' : ''), '🔌 ' + bat.text)
        : bar('BAT', 'cu-bat', bat.pct, bat.text || '—', (bat.pct != null && bat.pct <= 15 ? ' low' : '') + (bat.chg ? ' bat-charging' : bat.pct != null && bat.pct < 30 ? ' bat-low' : ''));
      const cpuMeter = o.cpu === 'number' ? bar('', 'cu-cpu', cpu, cpuText, { noBar: true }) : bar('', 'cu-cpu', cpu, cpuText);
      const bars = h('div', 'cu-solo-bars',
        cpuMeter,
        !compact ? bar('RAM', 'cu-ram', ramPct, ramText || '—') : null,
        batBar);
      const foot = h('div', 'cu-solo-foot' + (offline ? ' off' : ''),
        h('span', 'cu-temp' + (n.temp >= 85 ? ' hot' : ''), temp != null ? '🌡 ' + temp + '°' : ''),
        h('span', 'cu-solo-meta', n.online ? (n.ping == null ? '' : Math.round(n.ping) + 'ms') : 'offline'));
      return h('div', 'cu-solo' + (offline ? ' off' : ''), bars, foot);
    };

    const render = () => {
      const item = D.push[key];
      const data = item && item.data && typeof item.data === 'object' && !Array.isArray(item.data) ? item.data : null;
      let nodes = data && Array.isArray(data.nodes) ? data.nodes : [];
      if (only.length) nodes = nodes.filter((n) => only.includes(n.id) || only.includes(n.name));
      const at = item ? item.at : 0;
      if (!nodes.length) {
        lastAt = at; lastNodes = '';
        meta.textContent = '';
        rows.replaceChildren(h('div', 'cu-empty', item ? en('No nodes in the payload') : t('w.noDataYet'),
          h('code', null, `POST /api/push/${key}`)));
        return;
      }
      const online = nodes.filter((n) => n.online).length;
      meta.textContent = `${online}/${nodes.length} · ${ago(at)}`;
      const sig = JSON.stringify(nodes) + box.clientHeight;
      if (at === lastAt && sig === lastNodes) return;
      lastAt = at; lastNodes = sig;
      if (devIco && nodes[0]) devIco.textContent = devIcon(nodes[0]);
      rows.replaceChildren(...(nodes.length === 1 ? [solo(nodes[0])] : nodes.map(row)));
    };

    return { update: render };
  },
};
