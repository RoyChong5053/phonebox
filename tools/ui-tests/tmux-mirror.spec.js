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

test('the font scales so the whole pane fits, and a wide pane scrolls instead of shrinking', async ({ page }) => {
  await layout(page, {}, { w: 8, h: 4 });
  await expect(page.locator('.tm-title')).toHaveText('work · btop');
  const size = () => page.locator('.tm-screen').evaluate((el) => parseFloat(el.style.fontSize));
  await expect.poll(size).toBeGreaterThan(0);

  // a six-cell widget on a phone is small: the pane must fit inside it without clipping
  const fit = await page.locator('.tm-screen').evaluate((el) => ({
    scrollW: el.scrollWidth, clientW: el.clientWidth, scrollH: el.scrollHeight, clientH: el.clientHeight,
  }));
  expect(fit.scrollH).toBeLessThanOrEqual(fit.clientH + 1);
  expect(fit.scrollW).toBeLessThanOrEqual(fit.clientW + 1);

  // a pane far wider than the widget: at the readable floor it scrolls sideways rather than turning to dust
  await page.evaluate(() => {
    const demo = window.fetch;
    window.fetch = (url, init) => {
      const u = String(url);
      if (u.includes('/api/tmux/pane')) {
        return Promise.resolve(new Response(JSON.stringify({
          ok: true, host: '', session: 'wide', window: 'build', attached: 0,
          text: Array.from({ length: 40 }, (_, i) => `\x1b[38;5;${2 + (i % 6)}m${'x'.repeat(300)}\x1b[0m`).join('\n'),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return demo(url, init);
    };
  });
  await expect.poll(() => page.locator('.tm-screen').evaluate((el) => parseFloat(el.style.fontSize))).toBe(5.5);
  const wide = await page.locator('.tm-screen').evaluate((el) => ({ scrollW: el.scrollWidth, clientW: el.clientWidth }));
  expect(wide.scrollW).toBeGreaterThan(wide.clientW); // sideways scrolling, not a 1px font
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