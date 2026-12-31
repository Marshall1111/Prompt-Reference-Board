import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// Catalog and thumbnails come from the local server; no POST can reach it.
const url = process.argv[3] || 'http://127.0.0.1:39171/';
const origin = new URL(url).origin;
const asset = (name) => fileURLToPath(new URL(`./miniprogram/assets/${name}`, import.meta.url));
const browser = await chromium.launch({ executablePath: process.argv[2], headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(7000);
  const errors = [], unexpected = [], uploads = [], paints = [], deleted = [];
  const button = (name) => page.getByRole('button', { name, exact: true });
  const see = (text) => page.getByText(text, { exact: true }).waitFor();
  const { items } = await fetch(`${origin}/api/shop/styles`).then((r) => r.json());
  const [first, second] = items.filter(({ inRandomPool }) => inRandomPool);
  assert(first && second, 'The preview test needs two random-pool styles.');
  const manual = items.find(({ inRandomPool, name, sample }) => !inRandomPool && sample
    && items.filter((item) => item.name === name).length === 1);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const location = new URL(request.url());
    const method = request.method();
    if (location.origin === origin) {
      if (method === 'GET' && !/^\/api\/shop\/(?:analyze|recommend)/.test(location.pathname)) return route.continue();
      if (method === 'POST' && location.pathname === '/api/shop/photo') {
        const upload = request.postData();
        const ticket = `test-ticket-${uploads.length + 1}`;
        uploads.push({ upload, ticket });
        return route.fulfill({ status: 201, json: { ticket } });
      }
      if (method === 'DELETE' && location.pathname.startsWith('/api/shop/session/')) {
        deleted.push(location.pathname.split('/').at(-1));
        return route.fulfill({ status: 204 });
      }
      if (method === 'POST' && location.pathname === '/api/shop/paint') {
        const input = request.postDataJSON();
        const style = input.styleId ? items.find(({ id }) => id === input.styleId) : paints.length ? second : first;
        return new Promise((resolve, reject) => {
          paints.push({ input, finish: (status = 200) => route.fulfill(status === 200 ? {
            path: asset('painting.webp'), contentType: 'image/webp',
            headers: { 'X-Bear-Style-Id': encodeURIComponent(style.id), 'X-Bear-Style-Name': encodeURIComponent(style.name) },
          } : { status, json: { message: '测试：转绘服务暂不可用。' } }).then(resolve, reject) });
        });
      }
    }
    unexpected.push(`${method} ${request.url()}`);
    return route.abort();
  });
  const startPaint = async (action) => {
    const sent = page.waitForRequest('**/api/shop/paint');
    await action();
    await sent;
    await page.locator('#stage[data-state=drawing] .glow').waitFor({ state: 'visible' });
    assert.equal(await page.getByText('今天想画成什么感觉？').count(), 0);
    return paints.at(-1);
  };
  const delivery = async (style) => {
    await see(`这次的画风 · ${style.name}`);
    const result = page.getByRole('link', { name: '保存画作' });
    assert.match(await result.getAttribute('href'), /^blob:/);
    assert.match(await result.getAttribute('download'), /\.png$/);
    assert.match(await page.locator('#stage .scene').getAttribute('src'), /^blob:/);
    const painting = page.getByRole('img', { name: '小熊画好的画' });
    assert(await painting.evaluate((image) => image.decode().then(() => image.naturalWidth > 0)));
    return result.getAttribute('href');
  };

  await page.goto(url);
  const initial = await startPaint(() => button('用小猫照片试画').click());
  const { ticket } = uploads[0];
  assert.match(uploads[0].upload, /name="sample"[\s\S]*cat/);
  assert.deepEqual(initial.input, { ticket });
  initial.finish();
  const initialArt = await delivery(first);
  const redraw = await startPaint(() => button('换种风格').click());
  assert.deepEqual(redraw.input, { ticket });
  assert.equal(uploads.length, 1);
  redraw.finish();
  const secondArt = await delivery(second);
  assert.notEqual(secondArt, initialArt);

  await button('我自己选').click();
  await see(`抽卡风格库 · ${items.length} 款`);
  assert.equal(await page.locator('.style-card').count(), items.length);
  assert(await button('用这个风格重画').isDisabled());
  if (process.argv[4]) await page.screenshot({ path: process.argv[4], fullPage: true });
  await button('返回画作').click();
  assert.equal(await delivery(second), secondArt);

  await button('我自己选').click();
  const search = page.getByRole('searchbox', { name: '搜索风格' });
  await search.fill('no-matching-style-012345');
  await see('没有匹配的风格，试试别的词。');
  await search.fill(manual.name);
  await button(manual.name).click();
  await see(`已选：${manual.name}`);
  assert.equal(paints.length, 2);
  const chosen = await startPaint(() => button('用这个风格重画').click());
  assert.deepEqual(chosen.input, { ticket, styleId: manual.id });
  chosen.finish(502);
  await see('测试：转绘服务暂不可用。');
  assert.equal(await delivery(second), secondArt);
  const retry = await startPaint(() => button('重试这次转绘').click());
  assert.deepEqual(retry.input, chosen.input);
  retry.finish();
  await delivery(manual);
  assert.equal(uploads.length, 1);

  const drop = page.waitForRequest(`**/api/shop/session/${ticket}`);
  await button('换一张照片').click();
  await drop;
  const replacement = await startPaint(() => page.locator('#photo-input').setInputFiles(asset('photo.webp')));
  assert.match(uploads[1].upload, /name="photo"; filename="photo.webp"/);
  assert.deepEqual(replacement.input, { ticket: uploads[1].ticket });
  assert.notEqual(replacement.input.ticket, ticket);
  assert.deepEqual(deleted, [ticket]);
  replacement.finish();
  await delivery(second);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  assert(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
  console.log(`PASS: immediate draw, original ticket reused, ${items.length} draw cards, explicit manual redraw and retry, and replacement. No API charges.`);
} finally {
  await browser.close();
}
