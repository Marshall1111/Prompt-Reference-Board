import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { DEFAULT_PRINT_CONFIG } from "../server/print-config.js";
import { createPrintSheetService } from "../server/print-sheet.js";
import { customPaperOrigin, guidePositions, insetGuideRects, layoutCapacity, mmToPixels, planLayoutPage } from "../shared/print-2up-layout.js";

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

test("51x100 cards fill two columns instead of being shrunk into one column", () => {
  const tallProfile = { ...profile, piece_width_mm: 51, piece_height_mm: 100, gap_mm: 0 };
  const capacity = layoutCapacity(tallProfile);
  assert.equal(capacity.orientation, "portrait");
  assert.equal(capacity.cols, 2);
  assert.equal(capacity.rows, 1);
  assert.equal(capacity.capacity, 2);

  const sources = Array.from({ length: 2 }, () => ({ width: 1000, height: 1961 }));
  const plan = planLayoutPage(sources, tallProfile);
  assert.deepEqual(plan.placements.map((piece) => [piece.width, piece.height]), [
    [602, 1181],
    [602, 1181]
  ]);
  // 左右并排，同一行。
  assert.deepEqual(plan.placements.map((piece) => piece.y), [346, 346]);
  assert.ok(plan.placements[1].x > plan.placements[0].x);
});

test("54x86 cards auto-rotate to two landscape pieces on a 100x148 sheet", () => {
  const cardProfile = { ...profile, piece_width_mm: 54, piece_height_mm: 86, gap_mm: 0 };
  const capacity = layoutCapacity(cardProfile);
  assert.equal(capacity.orientation, "landscape");
  assert.equal(capacity.rotate, true);
  assert.equal(capacity.capacity, 2);

  const sources = Array.from({ length: 2 }, () => ({ width: 1000, height: 1593 }));
  const plan = planLayoutPage(sources, cardProfile);
  assert.equal(plan.placements.length, 2);
  assert.deepEqual(plan.placements.map((piece) => [piece.width, piece.height, piece.rotate]), [
    [1016, 638, true],
    [1016, 638, true]
  ]);
  assert.deepEqual(plan.placements.map((piece) => [piece.x, piece.y]), [
    [mmToPixels(9.835), mmToPixels(25.25)],
    [mmToPixels(9.835), mmToPixels(79.25)]
  ]);

  // 强制竖版时一页只能放 1 张，避免程序擅自旋转。
  const portraitOnly = { ...cardProfile, piece_orientation: "portrait" };
  assert.equal(layoutCapacity(portraitOnly).capacity, 1);
  assert.equal(layoutCapacity(portraitOnly).rotate, false);
});

test("inset cut lines follow the final product size inside a larger print", () => {
  // 打印 57.4×86，最终裁成 54×86；2:3 图片会自动横放并一页排 2 张。
  const bleedProfile = { ...profile, piece_width_mm: 57.4, piece_height_mm: 86, gap_mm: 0 };
  const sources = Array.from({ length: 2 }, () => ({ width: 1000, height: 1500 }));
  const plan = planLayoutPage(sources, bleedProfile);
  const guide = { enabled: true, inset_enabled: true, inset_width_mm: 54, inset_height_mm: 86 };
  const rects = insetGuideRects(plan.placements, guide);

  // 横放时成品宽高互换：横向保留整张 86mm，纵向内缩到 54mm。
  assert.equal(rects[0].width, plan.placements[0].width);
  assert.equal(rects[0].height, mmToPixels(54));
  assert.equal(rects[0].x, plan.placements[0].x);
  assert.equal(rects[0].y, Math.round(plan.placements[0].y + (plan.placements[0].height - mmToPixels(54)) / 2));

  // 竖放时直接按成品 54×86 内缩。
  const portraitPlan = planLayoutPage(sources.slice(0, 1), { ...bleedProfile, piece_orientation: "portrait" });
  const portraitRect = insetGuideRects(portraitPlan.placements, guide)[0];
  assert.equal(portraitRect.width, mmToPixels(54));
  assert.equal(portraitRect.height, portraitPlan.placements[0].height);

  // 未启用时保持原外框。
  assert.deepEqual(insetGuideRects(plan.placements, { ...guide, inset_enabled: false }), plan.placements);
});

test("inset cut lines stay outside the photo and only mark the paper margin", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "print-inset-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cardPath = path.join(root, "card.png");
  await sharp({ create: { width: 1000, height: 1500, channels: 3, background: "#ff0000" } }).png().toFile(cardPath);
  const service = createPrintSheetService({
    cacheRoot: path.join(root, "cache"),
    resolveAssetFilePath: () => cardPath
  });
  const insetGuide = {
    ...DEFAULT_PRINT_CONFIG.guide,
    width_px: 2,
    inset_enabled: true,
    inset_width_mm: 54,
    inset_height_mm: 86
  };
  const config = {
    ...DEFAULT_PRINT_CONFIG,
    profile: { ...DEFAULT_PRINT_CONFIG.profile, piece_width_mm: 57.4, piece_height_mm: 86, gap_mm: 0 },
    guide: insetGuide,
    color: { brightness: 1, contrast: 1, saturation: 1, sharpen: 0 },
    scale_x: 1,
    scale_y: 1,
    offset_x_mm: 0,
    offset_y_mm: 0
  };
  const job = { id: 43, imageUrls: ["/card.png"], layoutMode: "2up" };
  const filePath = await service.renderTwoUp({ job, pageIndex: 0, config, color: config.color, configRev: 1 });
  const plan = planLayoutPage([{ width: 1000, height: 1500 }], config.profile);
  const placement = plan.placements[0];
  const rect = insetGuideRects(plan.placements, insetGuide)[0];
  const { data, info } = await sharp(filePath).raw().toBuffer({ resolveWithObject: true });
  const pixel = (x, y) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];

  // 照片内部（内缩裁切位置）必须保持画面本身，不能出现灰线。
  const [insideRed, insideGreen, insideBlue] = pixel(rect.x + 300, rect.y);
  assert.ok(insideRed > 240 && insideGreen < 15 && insideBlue < 15, `photo should stay clean: ${[insideRed, insideGreen, insideBlue]}`);

  // 照片上方的留白区应出现延长线，方便对齐裁切。
  const [marginRed, marginGreen, marginBlue] = pixel(rect.x, placement.y - 5);
  assert.ok(
    marginRed > 120 && marginRed < 240
      && Math.abs(marginRed - marginGreen) < 20
      && Math.abs(marginGreen - marginBlue) < 20,
    `margin guide should be gray: ${[marginRed, marginGreen, marginBlue]}`
  );
});

test("custom paper is centered without resizing and rejects areas that are too small", () => {
  const origin = customPaperOrigin(profile);
  assert.ok(Math.abs(origin.x - 2.835) < 1e-9);
  assert.ok(Math.abs(origin.y - 5.25) < 1e-9);
  assert.throws(() => customPaperOrigin({ ...profile, print_x1_mm: 90 }), /100×148/);
});

test("inset guides are orange dashed while photo edge guides stay gray", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "print-inset-guide-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const redPath = path.join(root, "red.png");
  await sharp({ create: { width: 1000, height: 1500, channels: 3, background: "#ff0000" } }).png().toFile(redPath);
  const service = createPrintSheetService({
    cacheRoot: path.join(root, "cache"),
    resolveAssetFilePath: (url) => (url === "/red.png" ? redPath : "")
  });
  const pieceProfile = { ...profile, piece_width_mm: 50, piece_height_mm: 75 };
  const config = {
    ...DEFAULT_PRINT_CONFIG,
    profile: pieceProfile,
    color: { brightness: 1, contrast: 1, saturation: 1, sharpen: 0 },
    guide: { ...DEFAULT_PRINT_CONFIG.guide, inset_enabled: true, inset_width_mm: 50, inset_height_mm: 60 },
    scale_x: 1,
    scale_y: 1,
    offset_x_mm: 0,
    offset_y_mm: 0
  };
  const job = { id: 77, imageUrls: ["/red.png"], layoutMode: "2up" };
  const filePath = await service.renderTwoUp({ job, pageIndex: 0, config, color: config.color, configRev: 1 });
  const plan = planLayoutPage([{ width: 1000, height: 1500 }], pieceProfile);
  const placement = plan.placements[0];
  const cut = insetGuideRects(plan.placements, config.guide)[0];
  const { data, info } = await sharp(filePath).raw().toBuffer({ resolveWithObject: true });
  const pixel = (x, y) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
  const isOrange = ([red, green, blue]) => red > 170 && green > 110 && green < 215 && blue < 90;
  const isGray = ([red, green, blue]) => red > 150 && red < 240
    && Math.abs(red - green) < 18 && Math.abs(green - blue) < 18;
  const scanRow = (y, fromX, toX, predicate) => {
    let count = 0;
    for (let x = fromX; x <= toX; x += 1) {
      if (predicate(pixel(x, y))) count += 1;
    }
    return count;
  };
  const areaLeft = mmToPixels(pieceProfile.print_x0_mm);
  const marginFrom = areaLeft + 6;
  const marginTo = placement.x - 6;
  // 内缩裁切线落在照片上下的留白区：橙色虚线，且有间隔。
  const orangeCount = scanRow(cut.y, marginFrom, marginTo, isOrange);
  assert.ok(orangeCount > 0, "inset guide should be visible in the margin");
  assert.ok(orangeCount < (marginTo - marginFrom) * 0.95, "inset guide should be dashed");
  // 照片原本的边缘延长线仍然保留，使用配置的灰色实线。
  assert.ok(scanRow(placement.y, marginFrom, marginTo, isGray) > 0, "photo edge guide should stay gray");
  // 照片画面内不出现内缩裁切线。
  const [onPhotoRed, onPhotoGreen, onPhotoBlue] = pixel(placement.x + 20, cut.y);
  assert.ok(onPhotoRed > 200 && onPhotoGreen < 60 && onPhotoBlue < 60, "inset guide must not cross the photo");
});

test("source ratio is measured from the real image dimensions", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "print-ratio-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const portraitPath = path.join(root, "portrait.png");
  const squarePath = path.join(root, "square.png");
  await sharp({ create: { width: 1000, height: 1500, channels: 3, background: "#ffffff" } }).png().toFile(portraitPath);
  await sharp({ create: { width: 1000, height: 1000, channels: 3, background: "#ffffff" } }).png().toFile(squarePath);
  const files = new Map([["/portrait.png", portraitPath], ["/square.png", squarePath]]);
  const service = createPrintSheetService({
    cacheRoot: path.join(root, "cache"),
    resolveAssetFilePath: (url) => files.get(url) || ""
  });
  assert.equal(await service.sourceRatioForUrls(["/portrait.png"]), 2 / 3);
  assert.equal(await service.sourceRatioForUrls(["/square.png"]), 1);
  // 图片缺失或没有图片时回退到 2:3，渲染阶段再报具体错误。
  assert.equal(await service.sourceRatioForUrls(["/missing.png"]), 2 / 3);
  assert.equal(await service.sourceRatioForUrls([]), 2 / 3);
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
