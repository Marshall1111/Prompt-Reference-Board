import { DEFAULT_PRINT_COLOR } from "./print-config.js";

// 服务端打印调色：在把图片下发给打印代理前完成，改参数只需重新保存配置，
// 不需要升级盒子里的 agent。只做逐像素的亮度/对比度/饱和度调整，不改变尺寸。
export function resolvePrintColor(color) {
  return { ...DEFAULT_PRINT_COLOR, ...(color && typeof color === "object" ? color : {}) };
}

export function isNeutralPrintColor(color) {
  const resolved = resolvePrintColor(color);
  return Math.abs(resolved.brightness - 1) < 1e-6
    && Math.abs(resolved.contrast - 1) < 1e-6
    && Math.abs(resolved.saturation - 1) < 1e-6
    && Math.abs(resolved.sharpen) < 1e-6
    && Math.abs(resolved.red_gain - 1) < 1e-6
    && Math.abs(resolved.green_gain - 1) < 1e-6
    && Math.abs(resolved.blue_gain - 1) < 1e-6;
}

// 传入的 pipeline 需要已经转成 sRGB 并压平透明通道（白底），
// 否则 linear 会作用到 alpha 或非 sRGB 数据上，导致结果不可预期。
export function applyPrintColor(pipeline, color) {
  const resolved = resolvePrintColor(color);
  if (isNeutralPrintColor(resolved)) return pipeline;
  // 白平衡放在最前面，直接缩放各通道；中灰仍然保持中性时不会影响后续色调调整。
  const balanced = Math.abs(resolved.red_gain - 1) < 1e-6
    && Math.abs(resolved.green_gain - 1) < 1e-6
    && Math.abs(resolved.blue_gain - 1) < 1e-6
    ? pipeline
    : pipeline.recomb([
      [resolved.red_gain, 0, 0],
      [0, resolved.green_gain, 0],
      [0, 0, resolved.blue_gain]
    ]);
  // 绕中灰 128 调整对比度，避免整体偏亮或偏暗。
  const offset = 128 * (1 - resolved.contrast);
  const graded = balanced
    .linear(resolved.contrast, offset)
    .modulate({ brightness: resolved.brightness, saturation: resolved.saturation });
  // 与盒子的 UnsharpMask 叠加，默认 0 关闭；调高时建议从 0.3～0.6 试起。
  return resolved.sharpen > 0 ? graded.sharpen({ sigma: resolved.sharpen }) : graded;
}
