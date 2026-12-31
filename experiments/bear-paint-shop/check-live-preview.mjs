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
  const stage = (name) => page.locator(`#stage[data-state=${name}]`);
  const slot = page.locator('.portal-slot');
  const packetAt = (phase, position) => page.waitForFunction(({ phase, position }) => {
    const shell = document.querySelector('.stage-shell');
    if (shell.dataset.phase !== phase) return false;
    const parcel = shell.querySelector('.portal-card img');
    if (!parcel.naturalWidth || Number(getComputedStyle(parcel.parentElement).opacity) < .55) return false;
    const seam = shell.querySelector('.stage').getBoundingClientRect().bottom;
    const { top, bottom } = parcel.getBoundingClientRect();
    if (position === 'above') return bottom < seam - 9;
    if (position === 'below') return top > seam + 9;
    return top < seam - 10 && bottom > seam + 10;
  }, { phase, position });
  const awaitDrawing = () => page.waitForFunction(() =>
    !!document.querySelector('#stage[data-state=drawing] .glow:not([hidden])'));
  const capture = (suffix) => process.argv[4] && page.screenshot({
    path: process.argv[4].replace(/\.png$/i, '') + '-' + suffix + '.png', fullPage: true,
  });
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
    await awaitDrawing();
    assert.equal(await page.getByText('今天想画成什么感觉？').count(), 0);
    return paints.at(-1);
  };
  const send = async ({ fast = false, captureFrame = false } = {}) => {
    const uploading = page.waitForRequest('**/api/shop/photo');
    const painting = page.waitForRequest('**/api/shop/paint');
    await button('发给小熊').click();
    await uploading;
    await painting;
    assert(await stage('sending').isVisible(), 'Painting must start during the slot feed, not after it');
    assert(await slot.isVisible());
    const edit = paints.at(-1);
    if (fast) edit.finish();
    await packetAt('sending', 'crossing');
    if (captureFrame) await capture('send-crossing');
    await packetAt('sending', 'above');
    await see('收到，交给我吧！');
    assert(await stage('received').locator('.scene[src$="recommendation.webp"]').isVisible());
    await stage('walking').locator('.walker').waitFor();
    await awaitDrawing();
    return edit;
  };
  const receive = async (captureFrame = false) => {
    await stage('returning').locator('.walker').waitFor();
    assert(await stage('returning').locator('.open-door').isVisible());
    await see('画好啦，你看看！');
    assert.match(await stage('ready').locator('.scene').getAttribute('src'), /^blob:/);
    assert.equal(await page.getByRole('link', { name: '保存画作' }).count(), 0);
    assert.equal(await button('放大画作').count(), 0);
    const paintCount = paints.length;
    await button('接收').click();
    const packet = page.locator('.stage-shell[data-phase=receiving] .portal-card img');
    await packetAt('receiving', 'above');
    assert.match(await packet.getAttribute('src'), /^blob:/);
    assert.equal(await page.getByRole('link', { name: '保存画作' }).count(), 0);
    await packetAt('receiving', 'crossing');
    if (captureFrame) await capture('receive-crossing');
    await packetAt('receiving', 'below');
    await stage('delivery').waitFor();
    assert.equal(paints.length, paintCount);
  };
  const delivery = async (style) => {
    await see(`这次的画风 · ${style.name}`);
    const result = page.getByRole('link', { name: '保存画作' });
    assert.match(await result.getAttribute('href'), /^blob:/);
    assert.match(await result.getAttribute('download'), /\.png$/);
    assert.match(await stage('delivery').locator('.scene').getAttribute('src'), /delivery-hold\.webp$/);
    const painting = page.getByRole('img', { name: '小熊画好的画' });
    assert(await painting.evaluate((image) => image.decode().then(() => image.naturalWidth > 0)));
    return result.getAttribute('href');
  };

  await page.goto(url);
  assert.equal(await page.locator('#controls').getByRole('button').count(), 1);
  assert(await button('选择照片').isVisible());
  assert.equal(await page.getByRole('button', { name: /小猫|把照片交给我/ }).count(), 0);
  const chooser = page.waitForEvent('filechooser');
  await button('选择照片').click();
  await (await chooser).setFiles(asset('photo.webp'));
  await see('已选照片 · 尚未发送');
  assert(await stage('photo-ready').isVisible());
  await packetAt('photo-ready', 'below');
  const slotBox = await slot.boundingBox();
  const stageBox = await stage('photo-ready').boundingBox();
  assert(Math.abs(slotBox.y + slotBox.height / 2 - (stageBox.y + stageBox.height)) < 1);
  await capture('before-send');
  assert.equal(uploads.length, 0);
  assert.equal(paints.length, 0);
  const initial = await send({ captureFrame: true });
  const { ticket } = uploads[0];
  assert.match(uploads[0].upload, /name="photo"; filename="photo.webp"/);
  assert.deepEqual(initial.input, { ticket });
  initial.finish();
  await receive(true);
  const initialArt = await delivery(first);
  const redraw = await startPaint(() => button('换种风格').click());
  assert.deepEqual(redraw.input, { ticket });
  assert.equal(uploads.length, 1);
  redraw.finish();
  await receive();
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
  await receive();
  await delivery(manual);
  assert.equal(uploads.length, 1);

  const drop = page.waitForRequest(`**/api/shop/session/${ticket}`);
  await button('换一张照片').click();
  await drop;
  await page.locator('#photo-input').setInputFiles(asset('photo.webp'));
  await see('已选照片 · 尚未发送');
  assert.equal(uploads.length, 1);
  const replacement = await send({ fast: true });
  assert.match(uploads[1].upload, /name="photo"; filename="photo.webp"/);
  assert.deepEqual(replacement.input, { ticket: uploads[1].ticket });
  assert.notEqual(replacement.input.ticket, ticket);
  assert.deepEqual(deleted, [ticket]);
  await receive();
  await delivery(second);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  assert(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
  console.log(`PASS: no edit before Send, portal and parallel edit, bear exits before Receive, gate on artwork, ${items.length} draw cards, redraw/retry/replacement. No API charges.`);
} finally {
  await browser.close();
}
