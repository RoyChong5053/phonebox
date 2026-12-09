const { test, expect } = require('@playwright/test');

// tmux mirror: a read-only pane. The demo answers /api/tmux/pane with a made-up btop screen
// that carries real ANSI sequences, so the widget's colour handling is what gets exercised.
async function layout(page, options, size = { w: 6, h: 2 }) {
  await page.goto('/panel/');
  await page.evaluate(({ options, size }) => {
    localStorage.clear();
    localStorage.setItem('pb-demo-config', JSON.stringify({ night: { enabled: false }, rules: [], shortcuts: [],
      pages: [{ id: 'test', title: 'Test', enabled: true, widgets: [{ id: 'tm', type: 'tmux-mirror', x: 0, y: 0, ...size, options }] }] }));
  }, { options, size });
  await page.reload();
  await expect(page.locator('.w-tmux-mirror')).toBeVisible();
}

test('the mirror draws the pane in its own colours and never sends anything back', async ({ page }) => {
  const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
  await layout(page, { host: 'm64', session: 'work' });

  // record every request the widget makes: the mirror is read-only, so they must all be GETs to /api/tmux/pane
  await page.evaluate(() => {
    window.__calls = [];
    const demo = window.fetch;
    window.fetch = (url, init) => {
      const u = String(url);
      if (u.includes('/api/tmux/')) window.__calls.push([(init && init.method) || 'GET', u]);
      return demo(url, init);
    };
  });

  await expect(page.locator('.tm-title')).toHaveText('work · btop');
  await expect(page.locator('.tm-host')).toHaveText('m64');
  await expect(page.locator('.tm-dot')).toHaveClass(/ok/);
  await expect(page.locator('.tm-note')).toBeHidden();

  // the escape sequences are gone from the text, and what is left is coloured by inline styles
  const screen = page.locator('.tm-screen');
  await expect(screen).toContainText('NVIDIA RTX 4090');
  await expect(screen).toContainText('train.py --epochs 200');
  expect(await screen.evaluate((el) => el.textContent)).not.toMatch(/\x1b/);
  // 16-colour, 256-colour and truecolor all arrive as colours; the inverse-video header too
  const styles = await screen.evaluate((el) => [...el.querySelectorAll('span[style]')].map((s) => s.getAttribute('style')));
  expect(styles.some((s) => /color:\s*#/.test(s))).toBe(true);          // a foreground
  expect(styles.some((s) => /background:\s*#/.test(s))).toBe(true);     // the inverse-video title bar
  expect(styles.some((s) => /font-weight:\s*700/.test(s))).toBe(true);  // bold
  // no raw escape leaks into a style attribute either
  expect(styles.join('')).not.toMatch(/\x1b/);

  await expect.poll(() => page.evaluate(() => window.__calls.length)).toBeGreaterThan(0);
  const calls = await page.evaluate(() => window.__calls);
  expect(calls.every(([m, u]) => m === 'GET' && u.includes('/api/tmux/pane'))).toBe(true);
  expect(calls.every(([, u]) => u.includes('host=m64') && u.includes('session=work'))).toBe(true);
  expect(errors).toEqual([]);
});

// Serve a pane of a given shape. An editor session is the case that matters: opencode runs
// at 95x47, and in a small cell that used to hang off the bottom of the widget.
async function servePane(page, rows = 47, cols = 95) {
  await page.evaluate(({ rows, cols }) => {
    const demo = window.fetch;
    window.fetch = (url, init) => {
      const u = String(url);
      if (u.includes('/api/tmux/pane')) {
        return Promise.resolve(new Response(JSON.stringify({
          ok: true, host: '', session: 'editor', window: 'code', attached: 0,
          text: Array.from({ length: rows }, (_, i) => `\x1b[38;5;${2 + (i % 6)}m${'x'.repeat(cols)}\x1b[0m`).join('\n'),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return demo(url, init);
    };
  }, { rows, cols });
}
// The pane's scaled box as the browser draws it, and the cell it has to live in. The scale is
// read off the transform, not off a font size: a device that refuses fonts below its minimum
// would make a font-size fit lie about what is on screen.
const geomOf = (page) => page.locator('.tm-screen').evaluate((el) => {
  const z = el.querySelector('.tm-zoom');
  const r = z.getBoundingClientRect();
  return {
    scale: new DOMMatrixReadOnly(getComputedStyle(z).transform).a,
    vw: r.width, vh: r.height,
    cw: el.clientWidth, ch: el.clientHeight, // the whole screen box; the widget leaves slack inside
    sw: el.scrollWidth, sh: el.scrollHeight,
  };
});
/** Wait for the served pane to be the one on screen (the widget polls on its own interval). */
const editor = (page) => expect(page.locator('.tm-title')).toHaveText('editor · code');
const scrolls = (page) => expect(page.locator('.tm-screen')).toHaveClass(/scrolls/);
const noScrolls = (page) => expect(page.locator('.tm-screen')).not.toHaveClass(/scrolls/);

test('the whole pane fits its cell, whatever shape it is and whatever the cell is resized to', async ({ page }) => {
  await layout(page, { interval: 1 }, { w: 6, h: 3 });
  await servePane(page);
  await editor(page);
  // a six-cell widget is small and the pane is tall: every row and column is on screen, which
  // a font-size fit could not do on a device that refuses to draw fonts below its minimum
  let g = await geomOf(page);
  expect(g.vw).toBeLessThanOrEqual(g.cw + 1);
  expect(g.vh).toBeLessThanOrEqual(g.ch + 1);
  await noScrolls(page);

  // and it follows the cell: the same pane in a bigger cell draws bigger, still whole
  await layout(page, { interval: 1 }, { w: 8, h: 4 });
  await servePane(page);
  await editor(page);
  const big = await geomOf(page);
  expect(big.scale).toBeGreaterThan(g.scale);
  expect(big.vw).toBeLessThanOrEqual(big.cw + 1);
  expect(big.vh).toBeLessThanOrEqual(big.ch + 1);
  await noScrolls(page);

  // a cell too small to keep the pane readable still shows all of it, scaled down
  await layout(page, { interval: 1 }, { w: 3, h: 1 });
  await servePane(page);
  await editor(page);
  g = await geomOf(page);
  expect(g.vw).toBeLessThanOrEqual(g.cw + 1);
  expect(g.vh).toBeLessThanOrEqual(g.ch + 1);
  await noScrolls(page);
});

test('zoom scales the pane, and what it pushes out of the cell becomes scrollable', async ({ page }) => {
  await layout(page, { interval: 1 }, { w: 6, h: 3 });
  await servePane(page);
  await editor(page);
  const whole = await geomOf(page);

  await layout(page, { interval: 1, zoom: 200 }, { w: 6, h: 3 });
  await servePane(page);
  await editor(page);
  const big = await geomOf(page);
  expect(big.scale).toBeGreaterThan(whole.scale * 1.9); // twice the fit scale
  expect(big.scale).toBeLessThan(whole.scale * 2.1);
  expect(big.vh).toBeGreaterThan(big.ch); // it no longer fits, and that is the point
  await scrolls(page);                     // the bars say there is more
  expect(big.sh).toBeGreaterThan(big.ch);
  expect(await page.locator('.tm-screen').evaluate((el) => { el.scrollTop = 999; return el.scrollTop; })).toBeGreaterThan(0);

  // below 100% the pane is smaller than the cell: no bars, nothing clipped
  await layout(page, { interval: 1, zoom: 50 }, { w: 6, h: 3 });
  await servePane(page);
  await editor(page);
  const half = await geomOf(page);
  expect(half.scale).toBeLessThan(whole.scale * 0.6);
  expect(half.vh).toBeLessThanOrEqual(half.ch + 1);
  await noScrolls(page);
});

test('fill the width keeps the pane readable and lets a tall one scroll down', async ({ page }) => {
  await layout(page, { interval: 1 }, { w: 6, h: 3 });
  await servePane(page);
  await editor(page);
  const whole = await geomOf(page);

  await layout(page, { interval: 1, fit: 'width' }, { w: 6, h: 3 });
  await servePane(page);
  await editor(page);
  const wide = await geomOf(page);
  expect(wide.scale).toBeGreaterThan(whole.scale); // sized by the width alone, so a short cell stays readable
  expect(wide.vw).toBeLessThanOrEqual(wide.cw + 1); // the width is filled, not overrun
  expect(wide.vh).toBeGreaterThan(wide.ch);         // the height is the part that scrolls
  await scrolls(page);
});

test('a host that is away or a session that is gone says so, and keeps the last frame', async ({ page }) => {
  await layout(page, { session: 'gone' });
  await expect(page.locator('.tm-note')).toContainText('No tmux session');
  await expect(page.locator('.tm-dot')).toHaveClass(/warn/);
  await expect(page.locator('.tm-screen')).toBeEmpty();

  // a bad name never reaches the agent: the demo refuses it the same way the agent does
  await layout(page, { host: 'vast; rm -rf /' });
  await expect(page.locator('.tm-note')).toContainText('Unknown host name');
  await expect(page.locator('.tm-dot')).toHaveClass(/err/);

  // once a frame is on screen, a failed poll dims it instead of blanking the widget
  await layout(page, {});
  await expect(page.locator('.tm-screen')).toContainText('NVIDIA');
  await page.evaluate(() => {
    const demo = window.fetch;
    window.fetch = (url, init) => (String(url).includes('/api/tmux/pane')
      ? Promise.reject(new TypeError('Failed to fetch'))
      : demo(url, init));
  });
  await expect(page.locator('.tm-screen')).toHaveClass(/stale/);
  await expect(page.locator('.tm-note')).toBeHidden();
  await expect(page.locator('.tm-dot')).toHaveClass(/err/);
  await expect(page.locator('.tm-screen')).toContainText('NVIDIA'); // the last good frame is still there
});