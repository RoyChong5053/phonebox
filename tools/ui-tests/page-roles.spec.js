const { test, expect } = require('@playwright/test');

// Settings › Pages grew a role dropdown (home / offline / online) and a page rotation for OLED screens, and the RAM
// widget grew a stacked bar. None of that is visible in a screenshot, so these check what the controls write and what
// the panel does with it.

const activeDot = (page) => page.locator('#dots i').evaluateAll((dots) => dots.findIndex((d) => d.classList.contains('on')));
const pageIds = async (page) => page.evaluate(async () => (await (await fetch('/api/settings')).json()).pages.map((p) => p.id));
const savedDisplay = (page) => page.evaluate(async () => (await (await fetch('/api/settings')).json()).display);
// The panel opens on the first page and the dots only show where you are, so another page is reached by paging over.
// One keypress is sometimes swallowed while the pager is still settling, hence the spare attempts.
const openPage = async (page, id) => {
  const i = (await pageIds(page)).indexOf(id);
  expect(i, `the demo config has no page called ${id}`).toBeGreaterThan(0);
  for (let k = 0; k < i + 3 && (await activeDot(page)) < i; k++) await page.keyboard.press('ArrowRight');
  await expect.poll(() => activeDot(page), { timeout: 5000 }).toBe(i);
};

test('a page role is chosen on the page itself, and one page holds one role', async ({ page }) => {
  await page.goto('/settings/#pages');
  const ids = await pageIds(page);
  await page.locator('.ptab').nth(1).click();
  const role = page.locator('#peHead .role-sel');
  await expect(role).toBeVisible();
  await expect(role.locator('option')).toHaveCount(4);          // no role, home, offline, online

  await role.selectOption('homePage');
  await expect(role).toHaveClass(/\bon\b/);                       // a page that holds a role lights up
  await page.locator('#save').click();
  expect((await savedDisplay(page)).homePage).toBe(ids[1]);

  // the same role on another page moves it: two pages can never both claim to be home
  await page.locator('.ptab').nth(2).click();
  await page.locator('#peHead .role-sel').selectOption('homePage');
  await page.locator('#save').click();
  expect((await savedDisplay(page)).homePage).toBe(ids[2]);

  // and a page can give its role back
  await page.locator('#peHead .role-sel').selectOption('');
  await page.locator('#save').click();
  expect((await savedDisplay(page)).homePage).toBeFalsy();
});

test('the offline page can be set from the page editor too', async ({ page }) => {
  await page.goto('/settings/#pages');
  const ids = await pageIds(page);
  await page.locator('.ptab').nth(3).click();
  await page.locator('#peHead .role-sel').selectOption('offlinePage');
  await page.locator('#save').click();
  expect((await savedDisplay(page)).offlinePage).toBe(ids[3]);
  // General › Page switching shows the same answer, so the two places cannot drift apart
  await page.goto('/settings/#general');
  await expect(page.locator('#offlinePageSel')).toHaveValue(ids[3]);
});

test('the rotation settings are on the Pages tab, next to the pages they rotate', async ({ page }) => {
  await page.goto('/settings/#pages');
  const every = page.locator('[data-bind="display.pageRotateSec"]');
  await expect(every).toBeVisible();
  await expect(every).toHaveAttribute('max', '86400');
  await expect(page.locator('#rotatePages .check').first()).toBeVisible();   // which pages it visits
  await expect(page.locator('#rotatePages')).toContainText('rotation visits every page that is shown');
});

test('the panel rotates to the next page by itself once the interval has passed', async ({ page }) => {
  await page.goto('/panel/');
  await page.evaluate(async () => {
    const cfg = await (await fetch('/api/settings')).json();
    cfg.night = { ...cfg.night, enabled: false };
    cfg.display = { ...cfg.display, pageRotateSec: 1, touchGraceSec: 0, minDwellSec: 0, switchCountdownSec: 0, idleReturnSec: 0 };
    await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
  });
  await page.goto('/panel/');
  await expect(page.locator('.w').first()).toBeVisible();
  expect(await activeDot(page)).toBe(0);
  await expect.poll(() => activeDot(page), { timeout: 20000 }).not.toBe(0);
  // and it keeps going round rather than stopping on the second page
  const first = await activeDot(page);
  await expect.poll(() => activeDot(page), { timeout: 20000 }).not.toBe(first);
});

test('the rotation is off until it is asked for', async ({ page }) => {
  await page.goto('/panel/');
  await page.evaluate(async () => {
    const cfg = await (await fetch('/api/settings')).json();
    cfg.night = { ...cfg.night, enabled: false };
    cfg.display = { ...cfg.display, pageRotateSec: 0, touchGraceSec: 0, minDwellSec: 0, switchCountdownSec: 0 };
    await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
  });
  await page.goto('/panel/');
  await expect(page.locator('.w').first()).toBeVisible();
  await page.waitForTimeout(4000);
  expect(await activeDot(page)).toBe(0);
});

test('the RAM bar shows the page cache apart from what is used and free', async ({ page }) => {
  await page.goto('/panel/');
  await openPage(page, 'system');
  const track = page.locator('.track.stack').first();
  await expect(track).toBeVisible();
  const segs = track.locator('i');
  await expect(segs).toHaveCount(2);                              // used, then the cache the kernel could hand back
  const widths = await segs.evaluateAll((els) => els.map((e) => parseFloat(e.style.width)));
  expect(widths[0]).toBeGreaterThan(0);
  expect(widths[0] + widths[1]).toBeLessThan(100);                // the empty end is the free memory, and the point
  // swap is a number beside the bar, in red, not a slice of it
  const swap = page.locator('.m-swap').first();
  await expect(swap).toHaveText('+2.3 GB');
  expect(await swap.evaluate((e) => getComputedStyle(e).color)).toBe('rgb(239, 68, 68)');
});
