import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { createPrintStore } from "../server/print-store.js";
import { DEFAULT_PRINT_CONFIG, DEFAULT_PRINT_COLOR, DEFAULT_PRINT_GUIDE, applyMerchantPrintSize, applyPresetConfig, normalizeMerchantPrintSize, normalizePresetConfig, normalizePrintConfig, validateMerchantPrintSize } from "../server/print-config.js";
import { applyPrintColor } from "../server/print-color.js";
import { derivePieceSizeForTarget, layoutCapacity } from "../shared/print-2up-layout.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "print-config-test-"));
  const store = createPrintStore({ dbPath: path.join(root, "orders.sqlite") });
  t.after(() => store.close());
  t.after(() => rm(root, { recursive: true, force: true }));
  return { store };
}

test("normalizePrintConfig fills defaults and keeps calibration values", () => {
  const config = normalizePrintConfig({
    profile: { piece_width_mm: 50.5, sheet_width_mm: 105.67 },
    scale_x: 1.02,
    print_seconds_per_sheet: 48.4
  });
  assert.equal(config.profile.piece_width_mm, 50.5);
  assert.equal(config.profile.sheet_height_mm, DEFAULT_PRINT_CONFIG.profile.sheet_height_mm);
  assert.equal(config.scale_x, 1.02);
  assert.equal(config.print_seconds_per_sheet, 48);
  assert.equal(config.media, DEFAULT_PRINT_CONFIG.media);
  assert.deepEqual(config.color, DEFAULT_PRINT_COLOR);
  assert.deepEqual(config.guide, DEFAULT_PRINT_GUIDE);
});

test("normalizePrintConfig keeps custom guide settings and rejects invalid values", () => {
  const config = normalizePrintConfig({ guide: { enabled: false, color: "#abcdef", width_px: 4.4 } });
  assert.deepEqual(config.guide, {
    enabled: false,
    color: "#ABCDEF",
    width_px: 4,
    inset_enabled: false,
    inset_width_mm: 0,
    inset_height_mm: 0
  });
  const inset = normalizePrintConfig({ guide: { inset_enabled: true, inset_width_mm: 54, inset_height_mm: 86.04 } });
  assert.deepEqual(inset.guide, {
    enabled: true,
    color: "#BEBEBE",
    width_px: 2,
    inset_enabled: true,
    inset_width_mm: 54,
    inset_height_mm: 86
  });
  assert.throws(() => normalizePrintConfig({ guide: { color: "gray" } }), /辅助线颜色/);
  assert.throws(() => normalizePrintConfig({ guide: { width_px: 20 } }), /辅助线宽度/);
  assert.throws(() => normalizePrintConfig({ guide: { inset_width_mm: 5000 } }), /成品裁切宽度/);
});

test("normalizePrintConfig keeps custom color values and rejects out-of-range values", () => {
  const config = normalizePrintConfig({ color: { brightness: 1.05, contrast: 0.9, saturation: 1.4, sharpen: 0.4 } });
  assert.deepEqual(config.color, {
    brightness: 1.05,
    contrast: 0.9,
    saturation: 1.4,
    sharpen: 0.4,
    red_gain: 1,
    green_gain: 1,
    blue_gain: 1
  });
  assert.throws(() => normalizePrintConfig({ color: { saturation: 3 } }), /饱和度/);
  assert.throws(() => normalizePrintConfig({ color: { brightness: "abc" } }), /亮度/);
  assert.throws(() => normalizePrintConfig({ color: { sharpen: 5 } }), /额外锐化/);
  assert.throws(() => normalizePrintConfig({ color: { blue_gain: 2 } }), /蓝色增益/);
});

test("applyPrintColor applies per-channel white balance gains", async () => {
  const input = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#646464" } }).png().toBuffer();
  const output = await applyPrintColor(sharp(input), {
    brightness: 1,
    contrast: 1,
    saturation: 1,
    sharpen: 0,
    red_gain: 1,
    green_gain: 1,
    blue_gain: 1.1
  }).png().toBuffer();
  const { data } = await sharp(output).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([...data.subarray(0, 3)], [100, 100, 110]);
});

test("normalizePrintConfig rejects invalid geometry", () => {
  assert.throws(() => normalizePrintConfig({
    profile: { piece_width_mm: 200, sheet_width_mm: 105 }
  }), /成品尺寸不能大于纸张尺寸/);
  assert.throws(() => normalizePrintConfig({
    profile: { print_x0_mm: 50, print_x1_mm: 40 }
  }), /左边界需小于右边界/);
});

test("updatePrintConfig bumps revision and heartbeat can report applied revision", async (t) => {
  const { store } = await fixture(t);
  const { device } = store.createPrintDevice({ label: "cfg" });
  assert.equal(device.printConfigRev, 0);
  assert.equal(device.printConfig, null);

  const config = normalizePrintConfig({ profile: { gap_mm: 3 } });
  const first = store.updatePrintConfig(device.deviceId, config);
  assert.equal(first.printConfigRev, 1);
  assert.equal(first.printConfig.profile.gap_mm, 3);
  assert.equal(first.printConfigAppliedRev, 0);

  const second = store.updatePrintConfig(device.deviceId, { ...config, offset_y_mm: 0.8 });
  assert.equal(second.printConfigRev, 2);

  const touched = store.touchPrintDevice(device.deviceId, {
    printerState: "online",
    printConfigAppliedRev: 2
  });
  assert.equal(touched.printConfigAppliedRev, 2);
});

test("print presets keep paper settings but drop piece size", () => {
  const preset = normalizePresetConfig({
    profile: {
      sheet_width_mm: 210,
      sheet_height_mm: 297,
      piece_width_mm: 96,
      piece_height_mm: 144,
      print_x0_mm: 3,
      print_x1_mm: 207,
      print_y0_mm: 3,
      print_y1_mm: 294
    },
    media: "iso_a4_210x297mm",
    printer_name: "hp518",
    lp_options: ["-o", "media=A4"]
  });
  assert.equal(preset.profile.sheet_width_mm, 210);
  assert.equal(preset.profile.sheet_height_mm, 297);
  assert.equal(preset.profile.piece_width_mm, undefined);
  assert.equal(preset.profile.piece_height_mm, undefined);
  assert.equal(preset.profile.piece_orientation, undefined);
  assert.equal(preset.media, "iso_a4_210x297mm");
  assert.equal(preset.printer_name, "hp518");
  assert.deepEqual(preset.lp_options, ["-o", "media=A4"]);
});

test("applyPresetConfig applies paper settings and keeps the caller piece size", () => {
  const base = normalizePrintConfig({ profile: { piece_width_mm: 54, piece_height_mm: 86 } });
  const preset = normalizePresetConfig({
    profile: {
      sheet_width_mm: 210,
      sheet_height_mm: 297,
      piece_width_mm: 96,
      piece_height_mm: 144,
      print_x0_mm: 3,
      print_x1_mm: 207,
      print_y0_mm: 3,
      print_y1_mm: 294
    },
    media: "iso_a4_210x297mm",
    print_seconds_per_sheet: 20,
    printer_name: "hp518",
    lp_options: ["-o", "media=A4", "-o print-scaling=none"]
  });
  const merged = applyPresetConfig(base, preset);
  assert.equal(merged.profile.sheet_width_mm, 210);
  assert.equal(merged.profile.print_x1_mm, 207);
  assert.equal(merged.profile.piece_width_mm, 54);
  assert.equal(merged.profile.piece_height_mm, 86);
  assert.equal(merged.media, "iso_a4_210x297mm");
  assert.equal(merged.print_seconds_per_sheet, 20);
  assert.equal(merged.printer_name, "hp518");
  assert.deepEqual(merged.lp_options, ["-o", "media=A4", "-o", "print-scaling=none"]);
});

test("layoutCapacity fills the sheet without the old 4-up cap", () => {
  const capacity = layoutCapacity({
    sheet_width_mm: 210,
    sheet_height_mm: 297,
    piece_width_mm: 54,
    piece_height_mm: 86,
    gap_mm: 0,
    print_x0_mm: 3,
    print_x1_mm: 207,
    print_y0_mm: 3,
    print_y1_mm: 294,
    piece_orientation: "auto"
  });
  // 横放 2 列 × 5 行，A4 一页最多 10 张。
  assert.equal(capacity.capacity, 10);
});

test("derivePieceSizeForTarget covers the cut box without stretching", () => {
  assert.deepEqual(derivePieceSizeForTarget(50, 60, 2 / 3), { width: 50, height: 75 });
  assert.deepEqual(derivePieceSizeForTarget(50, 75, 2 / 3), { width: 50, height: 75 });
  // 目标比图片更瘦长时，改为放大高度，宽度随之变宽，裁切掉左右两侧。
  assert.deepEqual(derivePieceSizeForTarget(50, 80, 2 / 3), { width: 53.4, height: 80 });
  // 横图按竖图比例处理，结果始终是竖版成品。
  assert.deepEqual(derivePieceSizeForTarget(50, 60, 3 / 2), { width: 50, height: 75 });
  assert.equal(derivePieceSizeForTarget(0, 60, 2 / 3), null);
});

test("applyMerchantPrintSize overrides piece size and enables inset guides", () => {
  const config = applyMerchantPrintSize(DEFAULT_PRINT_CONFIG, { widthMm: 50, heightMm: 60 }, 2 / 3);
  assert.equal(config.profile.piece_width_mm, 50);
  assert.equal(config.profile.piece_height_mm, 75);
  assert.equal(config.guide.enabled, true);
  assert.equal(config.guide.inset_enabled, true);
  assert.equal(config.guide.inset_width_mm, 50);
  assert.equal(config.guide.inset_height_mm, 60);
  // 未设置或无效时保持设备参数不变。
  assert.equal(applyMerchantPrintSize(DEFAULT_PRINT_CONFIG, null, 2 / 3), DEFAULT_PRINT_CONFIG);
  assert.equal(normalizeMerchantPrintSize({ widthMm: 0, heightMm: 60 }), null);
  assert.equal(normalizeMerchantPrintSize({ widthMm: "50", heightMm: "60" }).widthMm, 50);
});

test("validateMerchantPrintSize rejects targets that cannot fit the print area", () => {
  const profile = DEFAULT_PRINT_CONFIG.profile;
  assert.equal(validateMerchantPrintSize({ widthMm: 50, heightMm: 60 }, profile), "");
  // 100×150 是 2:3 图片在不缩放时可覆盖的最大裁切框。
  assert.equal(validateMerchantPrintSize({ widthMm: 100, heightMm: 150 }, profile), "");
  // 目标本身超过可打印区。
  assert.match(validateMerchantPrintSize({ widthMm: 200, heightMm: 200 }, profile), /超出打印机可打印区/);
  // 目标放得下，但按 2:3 放大后的成品超出可打印区。
  assert.match(validateMerchantPrintSize({ widthMm: 101, heightMm: 100 }, profile), /实际成品/);
  // 传入真实图片比例时按实际比例精确校验：9:16 图片放不下，2:3 图片可以。
  assert.match(validateMerchantPrintSize({ widthMm: 90, heightMm: 140 }, profile, 9 / 16), /实际成品 90×160/);
  assert.equal(validateMerchantPrintSize({ widthMm: 90, heightMm: 140 }, profile, 2 / 3), "");
  // 没有绑定设备时只校验数值范围。
  assert.equal(validateMerchantPrintSize({ widthMm: 101, heightMm: 100 }, null), "");
  assert.match(validateMerchantPrintSize({ widthMm: 5, heightMm: 60 }, null), /10 到 200/);
});
