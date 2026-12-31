import sharp from 'sharp';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = new URL('../../output/imagegen/bear-paint-shop/', import.meta.url);
const target = new URL('./miniprogram/assets/', import.meta.url);
await mkdir(target, { recursive: true });

const crop = (input, output, left, top, width, height) => sharp(fileURLToPath(new URL(input, source)))
  .extract({ left, top, width, height })
  .webp({ quality: 88 })
  .toFile(fileURLToPath(new URL(output, target)));

await Promise.all([
  crop('01-welcome.png', 'welcome.webp', 0, 70, 480, 375),
  crop('03-drawing.png', 'drawing.webp', 0, 70, 480, 375),
  crop('02-recommendation.png', 'photo.webp', 34, 528, 174, 133),
  crop('02-recommendation.png', 'sample.webp', 269, 528, 174, 133),
  crop('04-delivery.png', 'painting.webp', 134, 528, 217, 157),
  crop('01-welcome.png', 'avatar.webp', 26, 459, 44, 43),
  crop('01-welcome.png', 'paw.webp', 20, 14, 42, 42),
]);

const asset = (name) => fileURLToPath(new URL(name, target));
// Face the print toward the bear. Paint over the artwork in the original still
// without covering the outline or the paws in front of the paper edges.
const paperBack = (width, height, path) => Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><path fill="#e9c998" d="${path}"/></svg>`);
await sharp(fileURLToPath(new URL('02-recommendation.png', source)))
  .extract({ left: 0, top: 70, width: 480, height: 375 })
  .composite([{ input: paperBack(95, 65, 'M13 10L84 9V25L80 30V45L83 50V59L12 62V52L17 47V35L12 30Z'), left: 168, top: 225 }])
  .webp({ quality: 90 }).toFile(asset('recommendation.webp'));

const lampOff = await sharp(asset('welcome.webp')).extract({ left: 315, top: 10, width: 165, height: 67 }).png().toBuffer();
const floor = await sharp(asset('welcome.webp')).extract({ left: 327, top: 323, width: 135, height: 17 }).png().toBuffer();
await sharp(asset('drawing.webp')).composite([
  { input: lampOff, left: 315, top: 10 }, { input: floor, left: 327, top: 323 },
]).webp({ quality: 90 }).toFile(asset('walking.webp'));

const bearMask = Buffer.from('<svg width="149" height="213" xmlns="http://www.w3.org/2000/svg"><path fill="white" d="M31 7h17l8 8h42l10-8h17l8 10v18l-6 8 8 22v22l-8 14 10 10 8 17v13l-8 11-8 4v43l-8 9H93l-7-8-3-13H65l-3 13-9 8H31l-8-8v-42l-11-4-9-10v-15l9-17 10-9-5-11V70l7-26-7-9V19l5-8z"/></svg>');
const deliveryBase = await sharp(fileURLToPath(new URL('04-delivery.png', source)))
  .extract({ left: 0, top: 70, width: 480, height: 375 }).png().toBuffer();
const bearPixels = await sharp(deliveryBase).extract({ left: 276, top: 133, width: 149, height: 213 }).ensureAlpha().png().toBuffer();
const handCard = paperBack(149, 213, 'M31 96H115V119L111 124V138L114 143V157H31V143L35 137V124L31 118Z');
await sharp(bearPixels).composite([
  { input: handCard },
  { input: bearMask, blend: 'dest-in' },
]).png().toFile(asset('bear-walk.png'));

// Use nonfigurative, edge-to-edge pigment for the finished prop. The guest's
// actual result has its own preview below the shop scene.
const brushwork = Buffer.from(`<svg width="87" height="63" viewBox="0 0 29 21" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
  <path fill="#d9ae73" d="M0 0H29V21H0Z"/>
  <path fill="#8b916b" d="M0 0H14V2H12V4H15V6H11V8H8V11H5V10H2V13H0Z M17 21V18H19V15H22V12H25V13H29V21Z"/>
  <path fill="#a5a07a" d="M1 1H9V2H11V4H7V6H5V7H3V9H0V6H2Z M24 15H27V14H29V17H26V20H22V19H23V17H24Z"/>
  <path fill="#b77a60" d="M12 0H18V2H22V1H29V5H26V7H23V8H21V6H18V5H15V3H12Z M0 14H3V12H6V13H10V15H13V18H15V21H4V19H0Z"/>
  <path fill="#cc9776" d="M19 2H25V1H28V3H26V4H23V6H21V4H19Z M0 15H4V14H7V16H9V17H6V18H3V17H0Z"/>
  <path fill="#e9c58d" d="M13 6H16V7H19V9H23V11H21V13H18V15H15V17H13V14H10V12H8V10H11V8H13Z M3 20H7V21H3Z M27 8H29V10H26V9H27Z"/>
  <path fill="#e0b382" d="M12 9H16V8H18V9H20V10H16V12H14V13H12Z M16 16H19V18H17V20H15V18H16Z"/>
  <path fill="#a97e5d" d="M2 10H5V11H2Z M8 17H11V18H8Z M21 7H23V8H21Z M26 11H29V12H26Z"/>
</svg>`);
const cardArt = await sharp({ create: { width: 149, height: 213, channels: 4, background: '#d9ae73' } })
  .composite([{ input: brushwork, left: 30, top: 95 }]).png().toBuffer();
const finishedCard = await sharp(cardArt).composite([{ input: handCard, blend: 'dest-in' }]).png().toBuffer();
await sharp(deliveryBase).composite([{ input: finishedCard, left: 276, top: 133 }])
  .webp({ quality: 90 }).toFile(asset('delivery.webp'));

// Clean pose for variable-size sheets. Keep the face, legs and room from the
// authored delivery plate; only rebuild the torso formerly behind the prop.
const apron = Buffer.from(`<svg width="148" height="95" viewBox="0 0 148 95" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
  <path fill="#68431f" d="M20 4H122V9H129V15H135V23H140V30H144V51H141V57H136V61H126V84H121V90H115V94H25V90H21V84H18V63H10V59H5V54H1V34H4V25H8V17H13V10H20Z"/>
  <path fill="#a66d38" d="M22 6H121V12H126V17H132V25H137V32H141V50H137V55H132V57H124V79H22V59H11V55H7V51H4V35H7V26H11V18H16V12H22Z"/>
  <path fill="#b47a40" d="M23 7H120V13H124V19H127V32H22V37H11V29H15V21H20V15H23Z"/>
  <path fill="#76663e" d="M29 12H41V24H108V12H120V29H124V77H122V85H116V89H110V92H30V89H24V85H22V76H20V32H25V20H29Z"/>
  <path fill="#969560" d="M31 14H38V27H111V14H118V30H121V75H119V83H114V86H109V89H31V86H26V82H25V74H23V34H28V21H31Z"/>
  <path fill="#a2a166" d="M34 30H113V34H117V76H114V82H106V86H36V83H30V78H28V36H34Z"/>
  <path fill="#aaa66f" d="M32 37H35V77H39V83H34V80H30V45H32Z M39 32H100V34H39Z"/>
  <path fill="#8c8854" d="M101 82H109V78H113V62H117V76H114V82H108V86H99Z"/>
</svg>`);
await sharp(deliveryBase).composite([{ input: apron, left: 276, top: 222 }])
  .webp({ quality: 92 }).toFile(asset('delivery-hold.webp'));

const gripMask = Buffer.from('<svg width="39" height="34" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges"><path fill="white" d="M15 2H26V4H30V8H32V12H33V19H32V23H31V26H29V28H27V31H22V33H12V31H6V27H3V22H1V12H3V8H6V5H11V3H15Z"/></svg>');
const grip = await sharp(deliveryBase).extract({ left: 278, top: 247, width: 39, height: 34 }).ensureAlpha().png().toBuffer();
const trimmed = await sharp(grip).composite([{ input: gripMask, blend: 'dest-in' }]).raw().toBuffer();
// The original pose had a cream mat; keep none of its pixels on the paw edge.
for (let i = 0; i < trimmed.length; i += 4) {
  if ((i / 4) % 39 > 27 && trimmed[i] >= 180 && trimmed[i + 1] >= 154 && trimmed[i + 2] >= 102) trimmed[i + 3] = 0;
}
await sharp(trimmed, { raw: { width: 39, height: 34, channels: 4 } }).png().toFile(asset('delivery-grip.png'));

for (const [input, prefix] of [['sample.webp', 'sample'], ['photo.webp', 'painting']]) {
  const tiny = await sharp(asset(input)).resize({ width: 44 }).png().toBuffer();
  await sharp(tiny).resize({ width: 220, kernel: 'nearest' }).webp({ quality: 91 }).toFile(asset(`${prefix}-pixel.webp`));
  await sharp(asset(input)).grayscale().tint('#a28b70').webp({ quality: 89 }).toFile(asset(`${prefix}-ink.webp`));
}

// Chromium can display a file:// image but may block downloading it as a file:// link.
// Embed the small demo artworks only for the browser's offline download button.
const demoFiles = ['painting.webp', 'painting-pixel.webp', 'painting-ink.webp'];
const downloads = Object.fromEntries(await Promise.all(demoFiles.map(async (name) =>
  [name, 'data:image/webp;base64,' + (await readFile(asset(name))).toString('base64')])));
const layers = await Promise.all(['delivery-hold.webp', 'delivery-grip.png'].map(async (name) =>
  `data:image/${name.endsWith('.png') ? 'png' : 'webp'};base64,${(await readFile(asset(name))).toString('base64')}`));
await writeFile(new URL('./preview-demo-assets.js', import.meta.url),
  '// Generated by extract-assets.mjs.\nwindow.BearShopDemoDownloads = ' + JSON.stringify(downloads) +
  ';\nwindow.BearShopOfflineLayers = ' + JSON.stringify(layers) + ';\n');
