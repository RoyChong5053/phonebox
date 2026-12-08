const { test, expect } = require('@playwright/test');

// The Disk I/O tile had no test at all, which is how "rateStr(...).join is not a function" shipped: the update threw
// on every state and the tile stayed an empty header. These watch the tile the way the eye does — two curves in
// colours nothing like each other, and the one R/W line that survives a small tile.

async function openIo(page, size) {
  await page.addInitScript((size) => {
    localStorage.setItem('pb-demo-config', JSON.stringify({
      night: { enabled: false }, rules: [], shortcuts: [], display: { idleReturnSec: 0 },
      pages: [{ id: 'io', title: 'IO', widgets: [{ id: 'io1', type: 'diskiostat', x: 0, y: 0, w: size.w, h: size.h, options: {} }] }],
    }));
  }, size);
  await page.goto('/panel/');
  await expect(page.locator('.w-diskiostat')).toBeVisible();
}

// Every pixel of the curve canvas: an update that threw leaves it blank, which is exactly what the eye saw.
const painted = (page) => page.evaluate(() => {
  const c = document.querySelector('.w-diskiostat canvas');
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
  return n;
});

const colour = (page, sel) => page.locator(sel).first().evaluate((e) => getComputedStyle(e).color);

test('the two curves are coloured apart and the tile paints them', async ({ page }) => {
  await openIo(page, { w: 4, h: 3 });
  await expect.poll(() => painted(page), { timeout: 8000 }).toBeGreaterThan(0);
  // read is a cool blue, write the warm amber of --net; they must not be the same line twice
  expect(await colour(page, '.io-r')).toBe('rgb(56, 189, 248)');
  expect(await colour(page, '.io-w')).toBe('rgb(245, 158, 11)');
  await expect(page.locator('.io-r')).toHaveText(/^R \S+/);
  await expect(page.locator('.io-w')).toHaveText(/^W \S+/);
});

test('a 2×2 tile keeps the readout and the curves, and drops the per-disk rows', async ({ page }) => {
  await page.setViewportSize({ width: 812, height: 360 });   // a phone held landscape: a 2×2 tile is ~135×120
  await openIo(page, { w: 2, h: 2 });
  await expect.poll(() => painted(page), { timeout: 8000 }).toBeGreaterThan(0);
  await expect(page.locator('.io-r')).toBeVisible();
  await expect(page.locator('.io-w')).toBeVisible();
  await expect(page.locator('.io-row').first()).toBeHidden();   // no room for them: the container query hides them
  await expect(page.locator('.io-peak')).toBeHidden();
});
