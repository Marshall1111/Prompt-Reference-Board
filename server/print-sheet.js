import path from "node:path";
import { mkdir, rm, stat } from "node:fs/promises";
import sharp from "sharp";
import { applyPrintColor } from "./print-color.js";
import {
  PRINT_DPI,
  SERVER_SHEET_MODE,
  guidePositions,
  insetGuideRects,
  layoutCapacity,
  mmToPixels,
  planLayoutPage
} from "../shared/print-2up-layout.js";

export { SERVER_SHEET_MODE };

const SHARP_OPTIONS = { limitInputPixels: 40_000_000, animated: false };
// 与盒子 UnsharpMask(radius=0.8, percent=70, threshold=3) 对齐的轻量输出锐化。
const SHARPEN_SIGMA = 0.8;

async function describeSource(filePath) {
  const meta = await sharp(filePath, SHARP_OPTIONS).metadata();
  if (!meta?.width || !meta?.height) throw new Error("无法读取图片尺寸");
  // EXIF 方向 5~8 表示宽高互换，ImageOps.exif_transpose 后尺寸也会互换。
  const swap = [5, 6, 7, 8].includes(Number(meta.orientation || 1));
  const width = swap ? meta.height : meta.width;
  const height = swap ? meta.width : meta.height;
  return { filePath, width, height, landscape: width > height };
}

async function renderPiece(source, color, width, height, rotate = false) {
  let pipeline;
  if (source.landscape) {
    // 横图先顺时针旋转 90° 变成竖图；先自动纠正 EXIF，再叠加旋转，避免两次 rotate 相互覆盖。
    const oriented = await sharp(source.filePath, SHARP_OPTIONS).rotate().png().toBuffer();
    pipeline = sharp(oriented).rotate(90);
  } else {
    pipeline = sharp(source.filePath, SHARP_OPTIONS).rotate();
  }
  pipeline = pipeline.flatten({ background: "#ffffff" }).toColourspace("srgb");
  // 横放时先按竖版尺寸渲染，再整张顺时针旋转 90°；裁切后把卡片转回来就是竖版。
  const buffer = await applyPrintColor(pipeline, color)
    .resize(rotate ? height : width, rotate ? width : height, { fit: "fill", kernel: "lanczos3" })
    .png()
    .toBuffer();
  if (!rotate) return buffer;
  return sharp(buffer).rotate(90).png().toBuffer();
}

// 内缩裁切线固定用橙色虚线，与后台排版预览保持一致。
const INSET_GUIDE_COLOR = "#E4A11B";

// 预设可指定整页渲染 DPI；仅支持 300/600，避免与设备默认值冲突。
const dpiOf = (config) => (Number(config?.dpi) === 600 ? 600 : PRINT_DPI);

function buildGuideSvg(pageWidth, pageHeight, placements, guide, dpi = PRINT_DPI) {
  // width_px 以 300DPI 为基准，按实际渲染 DPI 等比放大线宽。
  const width = Math.max(1, Math.round((Number(guide?.width_px) || 2) * dpi / PRINT_DPI));
  const color = String(guide?.color || "#BEBEBE");
  // 照片边缘的延长线：使用设备配置的颜色和线宽，始终保留。
  const { xs, ys } = guidePositions(placements, pageWidth, pageHeight);
  const lines = [
    ...xs.map((x) => `<line x1="${x}" y1="0" x2="${x}" y2="${pageHeight}"/>`),
    ...ys.map((y) => `<line x1="0" y1="${y}" x2="${pageWidth}" y2="${y}"/>`)
  ].join("");
  // 内缩裁切线只画与照片边缘不重合的部分，避免和照片边缘的灰线叠在一起。
  const insetEnabled = Boolean(guide?.inset_enabled)
    && Number(guide?.inset_width_mm) > 0
    && Number(guide?.inset_height_mm) > 0;
  const insetXs = new Set();
  const insetYs = new Set();
  if (insetEnabled) {
    const rects = insetGuideRects(placements, guide, dpi);
    rects.forEach((rect, index) => {
      const placement = placements[index];
      if (rect.x !== placement.x) insetXs.add(rect.x);
      if (rect.x + rect.width !== placement.x + placement.width) insetXs.add(rect.x + rect.width);
      if (rect.y !== placement.y) insetYs.add(rect.y);
      if (rect.y + rect.height !== placement.y + placement.height) insetYs.add(rect.y + rect.height);
    });
  }
  const cutLines = [
    ...[...insetXs].map((x) => `<line x1="${x}" y1="0" x2="${x}" y2="${pageHeight}"/>`),
    ...[...insetYs].map((y) => `<line x1="0" y1="${y}" x2="${pageWidth}" y2="${y}"/>`)
  ].join("");
  const dash = `${Math.max(4, width * 4)} ${Math.max(3, width * 3)}`;
  // 两组线都会被照片遮掉，只在照片外的留白区留下延长线，成品画面上不会印线。
  const holes = placements
    .map((placement) => `<rect x="${placement.x}" y="${placement.y}" width="${placement.width + width}" height="${placement.height + width}" fill="black"/>`)
    .join("");
  // 图片自身边缘再压一圈细线，方便贴着白底的照片对位裁切。
  const edges = placements
    .map((placement) => `<rect x="${placement.x}" y="${placement.y}" width="${Math.max(1, placement.width - 1)}" height="${Math.max(1, placement.height - 1)}" fill="none" stroke="${color}" stroke-width="${width}"/>`)
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pageWidth}" height="${pageHeight}" viewBox="0 0 ${pageWidth} ${pageHeight}">
    <defs><mask id="guides" maskUnits="userSpaceOnUse" x="0" y="0" width="${pageWidth}" height="${pageHeight}"><rect width="${pageWidth}" height="${pageHeight}" fill="white"/>${holes}</mask></defs>
    <g stroke="${color}" stroke-width="${width}" mask="url(#guides)">${lines}</g>
    ${cutLines ? `<g stroke="${INSET_GUIDE_COLOR}" stroke-width="${width}" stroke-dasharray="${dash}" mask="url(#guides)">${cutLines}</g>` : ""}
    ${edges}
  </svg>`;
}

async function composeLayoutPage(files, profile, color, guide, dpi = PRINT_DPI) {
  const sources = await Promise.all(files.map(describeSource));
  const plan = planLayoutPage(sources.map((source) => ({ width: source.width, height: source.height })), profile, dpi);
  if (!plan.placements.length) throw new Error("打印任务没有可排版的图片");
  const pieces = await Promise.all(
    plan.placements.map((placement, index) => renderPiece(sources[index], color, placement.width, placement.height, placement.rotate))
  );
  const base = await sharp({
    create: { width: plan.pageWidth, height: plan.pageHeight, channels: 3, background: "#ffffff" }
  })
    .composite(plan.placements.map((placement, index) => ({
      input: pieces[index],
      left: Math.max(0, placement.x),
      top: Math.max(0, placement.y)
    })))
    .png()
    .toBuffer();
  if (guide?.enabled === false) return base;
  const overlay = await sharp(Buffer.from(buildGuideSvg(plan.pageWidth, plan.pageHeight, plan.placements, guide, dpi)))
    .png()
    .toBuffer();
  return sharp(base).composite([{ input: overlay, left: 0, top: 0 }]).png().toBuffer();
}

async function composeCustomPage(sheetPath, profile, dpi = PRINT_DPI) {
  const pageWidth = mmToPixels(profile.sheet_width_mm, dpi);
  const pageHeight = mmToPixels(profile.sheet_height_mm, dpi);
  const sheet = await sharp(sheetPath, SHARP_OPTIONS).toColourspace("srgb").png().toBuffer();
  const meta = await sharp(sheet).metadata();
  // 自定义版面整页尺寸与当前预设纸张一致，直接使用，不再居中拼接。
  if (meta.width !== pageWidth || meta.height !== pageHeight) {
    throw new Error(`自定义版面必须为${profile.sheet_width_mm}×${profile.sheet_height_mm}毫米整页图片，请重新生成预览`);
  }
  return sheet;
}

// 复刻 print_agent.apply_compensation：实际 = offset + scale × 设计。
async function applyCompensation(pageBuffer, config, dpi = PRINT_DPI) {
  const scaleX = Number(config?.scale_x ?? 1);
  const scaleY = Number(config?.scale_y ?? 1);
  const offsetX = Number(config?.offset_x_mm ?? 0);
  const offsetY = Number(config?.offset_y_mm ?? 0);
  if (scaleX === 1 && scaleY === 1 && offsetX === 0 && offsetY === 0) return pageBuffer;
  if (!(scaleX > 0) || !(scaleY > 0)) throw new Error("打印校准缩放必须大于0");

  const meta = await sharp(pageBuffer).metadata();
  const pageWidth = meta.width;
  const pageHeight = meta.height;
  const scaledWidth = Math.max(1, Math.round(pageWidth / scaleX));
  const scaledHeight = Math.max(1, Math.round(pageHeight / scaleY));
  const { data, info } = await sharp(pageBuffer)
    .resize(scaledWidth, scaledHeight, { kernel: "lanczos3" })
    .toBuffer({ resolveWithObject: true });

  const left = Math.round(-mmToPixels(offsetX, dpi) / scaleX);
  const top = Math.round(-mmToPixels(offsetY, dpi) / scaleY);
  const sourceLeft = Math.max(0, -left);
  const sourceTop = Math.max(0, -top);
  const destLeft = Math.max(0, left);
  const destTop = Math.max(0, top);
  const cropWidth = Math.min(info.width - sourceLeft, pageWidth - destLeft);
  const cropHeight = Math.min(info.height - sourceTop, pageHeight - destTop);

  if (cropWidth <= 0 || cropHeight <= 0) {
    return sharp({
      create: { width: pageWidth, height: pageHeight, channels: 3, background: "#ffffff" }
    }).png().toBuffer();
  }
  const cropped = await sharp(data)
    .extract({ left: sourceLeft, top: sourceTop, width: cropWidth, height: cropHeight })
    .toBuffer();
  return sharp({
    create: { width: pageWidth, height: pageHeight, channels: 3, background: "#ffffff" }
  })
    .composite([{ input: cropped, left: destLeft, top: destTop }])
    .png()
    .toBuffer();
}

async function finalizePage(pageBuffer, config, filePath) {
  const dpi = dpiOf(config);
  const compensated = await applyCompensation(pageBuffer, config, dpi);
  await sharp(compensated)
    .sharpen({ sigma: SHARPEN_SIGMA })
    .withMetadata({ density: dpi })
    .jpeg({ quality: 96, chromaSubsampling: "4:4:4" })
    .toFile(filePath);
  return filePath;
}

export function createPrintSheetService({ cacheRoot, resolveAssetFilePath }) {
  // 商户按“最终裁切尺寸”打印时，需要知道任务图片的真实比例；同一任务图片比例一致，缓存即可。
  const jobRatioCache = new Map();

  async function sourceRatioForUrls(urls) {
    let ratio = 2 / 3;
    const firstUrl = (urls || []).find(Boolean);
    const filePath = firstUrl ? resolveAssetFilePath(firstUrl) : "";
    if (filePath) {
      try {
        const source = await describeSource(filePath);
        ratio = Math.min(source.width, source.height) / Math.max(source.width, source.height);
      } catch {
        // 图片缺失时仍返回默认比例，具体报错留给真正的渲染步骤。
      }
    }
    return ratio;
  }

  async function jobSourceRatio(job) {
    const key = String(job?.id || "");
    if (jobRatioCache.has(key)) return jobRatioCache.get(key);
    const ratio = await sourceRatioForUrls(job?.imageUrls);
    if (jobRatioCache.size >= 200) jobRatioCache.clear();
    jobRatioCache.set(key, ratio);
    return ratio;
  }

  async function jobDirectory(jobId) {
    const directory = path.join(cacheRoot, String(jobId));
    await mkdir(directory, { recursive: true });
    return directory;
  }

  async function cached(filePath) {
    try {
      const info = await stat(filePath);
      return info.isFile() && info.size > 0;
    } catch {
      return false;
    }
  }

  async function renderTwoUp({ job, pageIndex, config, color, configRev }) {
    const directory = await jobDirectory(job.id);
    // 商户打印尺寸会覆盖成品与内缩裁切线，必须进入缓存名，否则改设置后会命中旧版面。
    const layoutKey = `${config.profile.piece_width_mm}x${config.profile.piece_height_mm}`
      + `-${config.guide?.inset_enabled ? `${config.guide.inset_width_mm}x${config.guide.inset_height_mm}` : "noinset"}`
      + "-g2";
    const filePath = path.join(directory, `page-${pageIndex}-rev-${configRev}-${layoutKey}-dpi${dpiOf(config)}.jpg`);
    if (await cached(filePath)) return filePath;
    const capacity = layoutCapacity(config.profile).capacity;
    const start = pageIndex * capacity;
    const files = (job.imageUrls || [])
      .slice(start, start + capacity)
      .map((url) => resolveAssetFilePath(url))
      .filter(Boolean);
    if (!files.length) throw new Error("打印任务没有可用的图片");
    const page = await composeLayoutPage(files, config.profile, color, config.guide, dpiOf(config));
    return finalizePage(page, config, filePath);
  }

  async function renderCustom({ job, config, color, configRev, sheetPath }) {
    const directory = await jobDirectory(job.id);
    const filePath = path.join(directory, `custom-rev-${configRev}-dpi${dpiOf(config)}.jpg`);
    if (await cached(filePath)) return filePath;
    const page = await composeCustomPage(sheetPath, config.profile, dpiOf(config));
    return finalizePage(page, config, filePath);
  }

  async function removeJob(jobId) {
    jobRatioCache.delete(String(jobId));
    await rm(path.join(cacheRoot, String(jobId)), { recursive: true, force: true });
  }

  return { renderTwoUp, renderCustom, removeJob, jobSourceRatio, sourceRatioForUrls };
}
