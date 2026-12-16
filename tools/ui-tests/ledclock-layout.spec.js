const { test, expect } = require('@playwright/test');

// The LED clock sizes its digits from the face it is given, so AM/PM and the stats
// column must never shrink the digits into a corner or leave a void between the
// clock and the column. Mount the widget at a 6×2 strip on a 780×360 panel — the
// size a page gets on the phone — and read the layout back.
async function mount(page, width, height, options) {
  await page.goto('/panel/');
  await page.evaluate(async ({ width, height, options }) => {
    await import('/panel/main.js');
    const { W } = await import('/panel/registry.js');
    const box = document.createElement('section');
    box.id = 'led-fixture';
    box.style.cssText = `position: fixed; left: 0; top: 0; width: ${width}px; height: ${height}px`;
    document.body.append(box);
    W.ledclock.create(box, { o: options });
  }, { width, height, options });
  await page.waitForFunction(() => parseFloat(document.querySelector('#led-fixture .led-face')?.style.getPropertyValue('--dh')) > 0);
}

const geometry = (page) => page.evaluate(() => {
  const box = document.querySelector('#led-fixture').getBoundingClientRect();
  const face = document.querySelector('#led-fixture .led-face');
  const time = face.querySelector('.led-time').getBoundingClientRect();
  const side = face.querySelector('.led-side').getBoundingClientRect();
  return {
    dh: parseFloat(face.style.getPropertyValue('--dh')),
    boxW: box.width,
    gap: side.width ? side.left - time.right : 0,
    right: side.width ? side.right - box.left : time.right - box.left,
  };
});

test('AM/PM does not shrink the digits into the face', async ({ page }) => {
  await mount(page, 372, 106, { hour12: true, seconds: false, zone: '', color: 'green' });
  const g = await geometry(page);
  // 0.82 of the face height is what the fit is meant to reach on a height-limited
  // box; the old fixed factor left the digits at 0.69 of it.
  expect(g.dh, 'EXPECTED: digits near the face height | ACTUAL: ' + g.dh).toBeGreaterThan(80);
});

test('the stats column sits beside the clock, not across the face', async ({ page }) => {
  await mount(page, 372, 106, { hour12: false, seconds: false, zone: '', color: 'green' });
  const g = await geometry(page);
  expect(g.gap, 'EXPECTED: the column next to the digits | ACTUAL: ' + g.gap).toBeLessThan(20);
  expect(g.right, 'EXPECTED: inside the face | ACTUAL: ' + g.right).toBeLessThanOrEqual(g.boxW);
});
