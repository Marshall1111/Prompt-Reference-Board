import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { DEFAULT_PRINT_CONFIG } from "../server/print-config.js";
import { createPrintSheetService } from "../server/print-sheet.js";
import { customPaperOrigin, guidePositions, mmToPixels, planLayoutPage } from "../shared/print-2up-layout.js";

const profile = DEFAULT_PRINT_CONFIG.profile;

test("2up geometry matches the box layout for one, two and three pieces", () => {
  const single = planLayoutPage([{ width: 1000, height: 1000 }], profile);
  assert.equal(single.pageWidth, 1248);
  assert.equal(single.pageHeight, 1872);
  assert.deepEqual(single.placements, [{ x: 323, y: 635, width: 602, height: 602 }]);

  const double = planLayoutPage([{ width: 1000, height: 1000 }, { width: 1000, height: 1000 }], profile);
  assert.deepEqual(double.placements.map((piece) => piece.y), [192, 1078]);
  assert.deepEqual(double.placements.map((piece) => piece.x), [323, 323]);

  const triple = planLayoutPage(Array.from({ length: 3 }, () => ({ width: 1000, height: 1000 })), profile);
  assert.deepEqual(triple.placements.map((piece) => [piece.x, piece.y]), [[22, 192], [624, 192], [22, 1078]]);
});

test("2up geometry rotates landscape dimensions and limits guides to the page", () => {
  // 横图在盒子里先顺时针旋转 90°，布局使用旋转后的尺寸。
  const rotated = planLayoutPage([{ width: 800, height: 1000 }], profile);
  assert.deepEqual(rotated.placements[0], { x: 323, y: 560, width: 602, height: 753 });

  const plan = planLayoutPage([{ width: 1000, height: 1000 }, { width: 1000, height: 1000 }], profile);
  assert.deepEqual(guidePositions(plan.placements, plan.pageWidth, plan.pageHeight), {
    xs: [323, 925],
    ys: [192, 794, 1078, 1680]
  });
});

test("custom paper is centered without resizing and rejects areas that are too small", () => {
  const origin = customPaperOrigin(profile);
  assert.ok(Math.abs(origin.x - 2.835) < 1e-9);
  assert.ok(Math.abs(origin.y - 5.25) < 1e-9);
  assert.throws(() => customPaperOrigin({ ...profile, print_x1_mm: 90 }), /100×148/);
});

test("server sheet renders a full-page JPEG with compensation and cache", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "print-sheet-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const redPath = path.join(root, "red.png");
  await sharp({ create: { width: 1000, height: 1000, channels: 3, background: "#ff0000" } }).png().toFile(redPath);
  const files = new Map([["/red.png", redPath]]);
  const service = createPrintSheetService({
    cacheRoot: path.join(root, "cache"),
    resolveAssetFilePath: (url) => files.get(url) || ""
  });
  const config = {
    ...DEFAULT_PRINT_CONFIG,
    color: { brightness: 1, contrast: 1, saturation: 1, sharpen: 0 },
    scale_x: 1,
    scale_y: 1,
    offset_x_mm: 0,
    offset_y_mm: 0
  };
  const job = { id: 42, imageUrls: ["/red.png"], layoutMode: "2up" };
  const input = { job, pageIndex: 0, config, color: config.color, configRev: 1 };
  const filePath = await service.renderTwoUp(input);
  const meta = await sharp(filePath).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, mmToPixels(profile.sheet_width_mm));
  assert.equal(meta.height, mmToPixels(profile.sheet_height_mm));
  assert.equal(meta.density, 300);

  const { data, info } = await sharp(filePath).raw().toBuffer({ resolveWithObject: true });
  const pixel = (x, y) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
  const [red, green, blue] = pixel(624, 936);
  assert.ok(red > 240 && green < 15 && blue < 15, `piece should stay red: ${[red, green, blue]}`);
  const [whiteRed, whiteGreen, whiteBlue] = pixel(80, 80);
  assert.ok(whiteRed > 240 && whiteGreen > 240 && whiteBlue > 240, "page margin should stay white");
  const [guideRed, guideGreen, guideBlue] = pixel(323, 100);
  assert.ok(
    guideRed > 120 && guideRed < 240
      && Math.abs(guideRed - guideGreen) < 20
      && Math.abs(guideGreen - guideBlue) < 20,
    `guide line should be gray: ${[guideRed, guideGreen, guideBlue]}`
  );

  const disabledConfig = { ...config, guide: { ...DEFAULT_PRINT_CONFIG.guide, enabled: false } };
  const disabledPath = await service.renderTwoUp({ ...input, config: disabledConfig, configRev: 2 });
  const disabledRaw = await sharp(disabledPath).raw().toBuffer({ resolveWithObject: true });
  const disabledPixel = (x, y) => [...disabledRaw.data.subarray((y * disabledRaw.info.width + x) * 3, (y * disabledRaw.info.width + x) * 3 + 3)];
  const [plainRed, plainGreen, plainBlue] = disabledPixel(323, 100);
  assert.ok(plainRed > 240 && plainGreen > 240 && plainBlue > 240, "disabled guide should leave the margin white");

  assert.equal(await service.renderTwoUp(input), filePath, "second render reuses the cached page");
  await service.removeJob(job.id);
  await assert.rejects(sharp(filePath).metadata());
});
