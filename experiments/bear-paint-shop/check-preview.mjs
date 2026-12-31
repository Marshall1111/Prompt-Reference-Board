import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';

const local = (path) => fileURLToPath(new URL(path, import.meta.url));
const browser = await chromium.launch({ executablePath: process.argv[2], headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const errors = [];
  const external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => { if (/^https?:/.test(request.url())) external.push(request.url()); });
  const button = (name) => page.getByRole('button', { name });
  const sample = (name) => page.getByText('画风示例 · ' + name).waitFor();
  const save = page.getByRole('link', { name: '保存画作' });
  const stage = page.locator('#stage');
  const plant = page.locator('#stage .plant-motion');
  const trees = page.locator('#stage .tree-motion');
  const mote = page.locator('#stage .window-mote').first();
  const glow = page.locator('#stage .glow');
  async function swayFrames(layer) {
    const first = await layer.screenshot();
    for (let i = 0; i < 7; i++) {
      await new Promise((resolve) => setTimeout(resolve, 230));
      const frame = await layer.screenshot();
      if (!first.equals(frame)) return [first, frame];
    }
    assert.fail('The leaves should change pixels as they sway.');
  }
  async function verifyRoomMotion() {
    assert(!await glow.isVisible());
    assert(await mote.evaluate((node) => node.getAnimations().some((motion) => motion.playState === 'running')));
    await swayFrames(plant);
    const pair = await swayFrames(trees);
    const rail = (shot) => crop(shot, [55, 24, 68, 29], 150, 101).then((image) => image.raw().toBuffer());
    assert((await rail(pair[0])).equals(await rail(pair[1])), 'The window rail must stay fixed.');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert(!await plant.isVisible());
    assert(!await trees.isVisible());
    assert(!await mote.isVisible());
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }
  async function crop(shot, [x0, y0, x1, y1], sourceWidth, sourceHeight) {
    const { width, height } = await sharp(shot).metadata();
    const x = (value) => Math.round(value / sourceWidth * width);
    const y = (value) => Math.round(value / sourceHeight * height);
    return sharp(shot).extract({ left: x(x0), top: y(y0), width: x(x1) - x(x0), height: y(y1) - y(y0) });
  }
  async function lampFrame(progress) {
    await glow.evaluate((node, percent) => {
      const [light] = node.getAnimations();
      light.pause();
      light.currentTime = light.effect.getTiming().duration * percent;
    }, progress);
    return stage.screenshot();
  }
  async function verifyLamp() {
    const dim = await lampFrame(.31);
    const bright = await lampFrame(.55);
    const level = async (shot, region) => {
      const pixels = await (await crop(shot, region, 480, 375)).greyscale().raw().toBuffer();
      return pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
    };
    const difference = async (region) => await level(bright, region) - await level(dim, region);
    assert(await difference([352, 24, 446, 58]) > 25, 'The lamp lettering should visibly dim.');
    assert(await difference([350, 326, 447, 333]) > 15, 'The light under the door should visibly dim.');
    assert(Math.abs(await difference([355, 121, 449, 288])) < 1, 'The door itself should not dim.');
    if (process.argv[4]) {
      const { width, height } = await sharp(bright).metadata();
      await sharp({ create: { width: width * 2, height, channels: 3, background: '#fff3da' } })
        .composite([{ input: bright, left: 0, top: 0 }, { input: dim, left: width, top: 0 }]).png().toFile(process.argv[4]);
    }
  }
  async function verifyDownload(format) {
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 6000 }), save.click()]);
    assert(download.suggestedFilename().endsWith('.' + format));
    assert.equal(await download.failure(), null);
  }
  async function verifyFrame() {
    const painting = page.locator('.painting img');
    await painting.evaluate((img) => img.decode());
    await page.waitForFunction(() => !!document.querySelector('.painting').style.getPropertyValue('--painting-ratio'));
    await painting.evaluate((img) => {
      const frame = img.parentElement;
      const { width, height } = img.getBoundingClientRect();
      const outer = frame.getBoundingClientRect();
      const style = getComputedStyle(frame);
      const border = (side) => parseFloat(style[`border${side}Width`]);
      if (height > 241 || Math.abs(outer.width - width - border('Left') - border('Right')) > 0.6 ||
          Math.abs(outer.height - height - border('Top') - border('Bottom')) > 0.6 ||
          Math.abs(width / height - img.naturalWidth / img.naturalHeight) > 0.02) {
        throw new Error('The frame should touch the artwork without padding or distortion.');
      }
    });
  }
  await page.goto(new URL('preview.html', import.meta.url).href);
  await verifyRoomMotion();
  await button('先用小猫照片试试').click();
  const reading = page.locator('[data-state=peeking] img.scene[src$="recommendation.webp"]');
  await reading.waitFor();
  assert.equal(await page.locator('#stage .paper-back').count(), 0);
  assert.equal(await page.locator('#stage img[src$="photo.webp"]').count(), 0);
  await sample('暖色蜡笔');
  assert(await page.locator('.samples figure:first-child img[src$="photo.webp"]').isVisible());
  assert.equal(await page.locator('#stage img[src$="photo.webp"]').count(), 0);
  for (const style of ['复古像素', '怀旧墨色', '暖色蜡笔']) {
    await button('换个画风').click();
    await sample(style);
  }
  await button('就画这个').click();
  await page.locator('[data-state=walking] .walker').waitFor();
  assert.equal(await page.locator('#stage img[src$="photo.webp"]').count(), 0);
  await page.getByText('听，刷刷刷……').waitFor();
  assert(await glow.isVisible());
  await verifyLamp();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await glow.evaluate((node) => node.getAnimations().length), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await verifyFrame();
  assert(!await glow.isVisible());
  await button('放大画作').click();
  await page.getByRole('dialog').waitFor();
  await button('关闭画作预览').click();
  await verifyDownload('webp');
  await button('再画一张').click();
  const portrait = await sharp(local('miniprogram/assets/photo.webp')).resize(200, 360, { fit: 'cover' }).png().toBuffer();
  await page.locator('#photo-input').setInputFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: portrait });
  await sample('暖色蜡笔');
  assert(await page.locator('.samples figure:first-child img[src^="blob:"]').isVisible());
  assert.equal(await page.locator('#stage img[src^="blob:"]').count(), 0);
  await button('换个画风').click();
  await button('就画这个').click();
  await save.waitFor();
  assert.match(await save.getAttribute('href'), /^blob:/);
  assert.match(await page.locator('#stage .scene').getAttribute('src'), /^blob:/);
  assert.notEqual(await page.locator('#stage .scene').getAttribute('src'), await page.locator('.painting img').getAttribute('src'));
  assert(await page.locator('.painting img[src^="blob:"]').isVisible());
  await verifyFrame();
  if (process.argv[3]) await page.screenshot({ path: process.argv[3], fullPage: true });
  await verifyDownload('png');
  assert(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS: indoor plant, outdoor trees and fixed window rail, visible lamp contrast, reduced motion, handoff, photo effects, preview, downloads, no network.');
} finally {
  await browser.close();
}
