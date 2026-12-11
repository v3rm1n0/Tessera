// Opens every screen in a real browser, on a phone and on a desktop, and fails on what unit tests cannot
// see: console errors, sideways scrolling, form fields iOS would zoom into, tiny tap targets and a
// closed menu drawer that is still reachable. Not a *.test.mjs file, so `bun run test` skips it;
// run it with `bun run test:browser` (set CHROMIUM_PATH to use a specific browser binary).
import { chromium } from 'playwright-core';
import { startTestApp, OWNER_PASSWORD } from '../helpers.mjs';

const MIN_FIELD_PX = 16;
const MIN_TARGET_PX = 36;

const app = await startTestApp();
const owner = await app.login('owner', OWNER_PASSWORD);
const ev = await app.event(owner, 'Check Event');
const section = (await ev.admin('POST', `/api/events/${ev.id}/sections`, { name: 'Main' })).data;
const sub = (await ev.admin('POST', `/api/sections/${section.id}/subsections`, { name: 'VIP' })).data;
await ev.admin('POST', `/api/sections/${section.id}/tickets`, { count: 4 });
await ev.admin('POST', `/api/sections/${section.id}/tickets`, { count: 2, subsection_id: sub.id });
const first = (await ev.admin('GET', `/api/events/${ev.id}/tickets?limit=1`)).data.items[0].uuid;
await ev.scanner('POST', '/api/scan', { code: first });
await ev.scanner('POST', '/api/scan', { code: first });

const browser = await chromium.launch({
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }),
  args: ['--no-sandbox'],
});

const problems = [];

/** Runs inside the page: what is wrong with the screen as it is drawn right now. */
function inspect({ phone, minField, minTarget }) {
  const found = [];
  const label = e => `${e.tagName.toLowerCase()}${e.className && typeof e.className === 'string' ? '.' + e.className.split(' ')[0] : ''}${e.placeholder ? `[${e.placeholder}]` : ` "${(e.textContent || '').trim().slice(0, 20)}"`}`;
  const shown = e => e.checkVisibility({ visibilityProperty: true });

  const overflow = document.documentElement.scrollWidth - innerWidth;
  if (overflow > 0) found.push(`scrolls sideways by ${overflow}px`);

  if (phone) {
    for (const e of document.querySelectorAll('input:not([type=checkbox]):not([type=file]), select, textarea')) {
      if (shown(e) && parseFloat(getComputedStyle(e).fontSize) < minField) found.push(`${label(e)} is below ${minField}px, iOS zooms into it`);
    }
  }
  for (const e of document.querySelectorAll('button, a[href], select, summary')) {
    if (!shown(e)) continue;
    const box = e.getBoundingClientRect();
    if (phone && (box.width < minTarget || box.height < minTarget)) found.push(`${label(e)} is a ${Math.round(box.width)}x${Math.round(box.height)} tap target`);
    if (box.right > innerWidth + 1 || box.left < -1) found.push(`${label(e)} sits outside the screen`);
  }
  return found;
}

async function open(name, { role, phone }) {
  const context = await browser.newContext({
    viewport: phone ? { width: 375, height: 700 } : { width: 1280, height: 800 },
    ...(phone ? { isMobile: true, hasTouch: true } : {}),
    serviceWorkers: 'block',
    permissions: ['camera'],
  });
  const page = await context.newPage();
  page.on('console', m => { if (m.type() === 'error') problems.push(`${name}: console error: ${m.text()}`); });
  page.on('pageerror', e => problems.push(`${name}: uncaught error: ${e.message}`));
  await page.addInitScript(() => { // a camera that shows a flat picture
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 640; canvas.height = 480;
      canvas.getContext('2d').fillRect(0, 0, 640, 480);
      return canvas.captureStream(5);
    };
  });
  await page.goto(app.base + '/');
  const [user, password] = role === 'owner' ? ['owner', OWNER_PASSWORD] : [`admin${ev.id}`, `pw-admin${ev.id}-12345`];

  if (phone) problems.push(...(await page.evaluate(inspect, { phone, minField: MIN_FIELD_PX, minTarget: MIN_TARGET_PX })).map(p => `${name} login: ${p}`));
  await page.fill('input[autocomplete=username]', user);
  await page.fill('input[autocomplete=current-password]', password);
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return { page, context };
}

async function visit(name, page, phone, hash) {
  await page.evaluate(h => { location.hash = h; }, hash);
  await page.waitForFunction(() => !document.querySelector('.loading') && (document.querySelector('.content')?.children.length || document.querySelector('.scanner-view')));
  await page.waitForTimeout(150);
  const found = await page.evaluate(inspect, { phone, minField: MIN_FIELD_PX, minTarget: MIN_TARGET_PX });
  problems.push(...found.map(p => `${name} ${hash}: ${p}`));
}

const adminViews = ['#/dashboard', `#/sections/${section.id}`, '#/history', '#/codes', '#/log', '#/admin', `#/card/${ev.id}`, '#/account', '#/scanner'];

for (const phone of [true, false]) {
  const name = phone ? 'phone' : 'desktop';
  const { page, context } = await open(name, { role: 'admin', phone });
  for (const hash of adminViews) await visit(name, page, phone, hash);

  if (phone) {
    // the closed drawer must not be reachable, the open one must show its links
    await visit(name, page, phone, '#/dashboard');
    if (await page.locator('.sidebar .nav a').first().isVisible()) problems.push('phone: the closed menu drawer is still visible to keyboards and screen readers');
    await page.click('.burger');
    await page.waitForTimeout(350);
    if (!await page.locator('.sidebar .nav a').first().isVisible()) problems.push('phone: the open menu drawer shows no links');
  } else {
    await page.click('.account-trigger');
    if (await page.locator('.account-menu').isHidden()) problems.push('desktop: the account menu did not open');
    await page.keyboard.press('Escape');
    if (await page.locator('.account-menu').isVisible()) problems.push('desktop: Escape did not close the account menu');
    await page.evaluate(() => { location.hash = '#/verwaltung'; });
    await page.waitForFunction(() => location.hash === '#/admin').catch(() => problems.push('desktop: the old #/verwaltung route does not redirect'));
  }
  await context.close();
}

const { page: ownerPage, context: ownerContext } = await open('owner', { role: 'owner', phone: false });
await visit('owner', ownerPage, false, '#/admin');
await ownerContext.close();

await browser.close();
app.close();

if (problems.length > 0) {
  console.error(`${problems.length} UI problem(s):\n${[...new Set(problems)].map(p => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('UI check passed: every screen on a phone and on a desktop');
process.exit(0);
