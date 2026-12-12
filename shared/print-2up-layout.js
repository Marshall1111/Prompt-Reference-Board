// 2up 自动排版几何：与 print-agent/print_agent.py 的 build_layout 保持一致，
// 服务端据此把一页成品直接渲染成整页，交给盒子原样打印。
export const PRINT_DPI = 300;
export const SERVER_SHEET_MODE = "server-sheet-v1";
export const GUIDE_COLOR = "#BEBEBE";
export const GUIDE_WIDTH_PX = 2;

export const mmToPixels = (mm, dpi = PRINT_DPI) => Math.round(mm / 25.4 * dpi);

// 成品方向：auto 会在竖放容量不足时自动旋转 90° 横放，裁切后把卡片转回来即可。
const PIECE_ORIENTATIONS = new Set(["auto", "portrait", "landscape"]);

function orientationBox(profile, orientation) {
  const width = Number(profile.piece_width_mm);
  const height = Number(profile.piece_height_mm);
  if (orientation === "landscape") {
    return { orientation, width: height, height: width, rotate: true };
  }
  return { orientation: "portrait", width, height, rotate: false };
}

// 统计当前纸张与成品尺寸在每个方向下最多能放几张。
export function layoutCapacity(profile) {
  const gap = Math.max(0, Number(profile.gap_mm) || 0);
  const areaWidth = profile.print_x1_mm - profile.print_x0_mm;
  const areaHeight = profile.print_y1_mm - profile.print_y0_mm;
  const requested = PIECE_ORIENTATIONS.has(profile.piece_orientation) ? profile.piece_orientation : "auto";
  const candidates = (requested === "auto" ? ["portrait", "landscape"] : [requested]).map((orientation) => {
    const box = orientationBox(profile, orientation);
    const cols = Math.max(0, Math.floor((areaWidth + gap) / (box.width + gap)));
    const rows = Math.max(0, Math.floor((areaHeight + gap) / (box.height + gap)));
    return { ...box, cols, rows, capacity: Math.max(1, cols * rows) };
  });
  // 容量相同时保留先出现的竖放，保证原有布局不变。
  return candidates.reduce((best, candidate) => (candidate.capacity > best.capacity ? candidate : best), candidates[0]);
}

// 商户只决定最终裁切尺寸：实际打印成品要按图片比例放大到刚好覆盖目标区域，
// 这样成品既不会拉伸，也不会在裁切框里留下白边。
export function derivePieceSizeForTarget(targetWidthMm, targetHeightMm, aspectRatio) {
  const width = Number(targetWidthMm);
  const height = Number(targetHeightMm);
  const ratio = Number(aspectRatio);
  if (!(width > 0) || !(height > 0) || !(ratio > 0)) return null;
  // 横图在排版前会先转成竖图，这里统一按短边/长边计算竖版比例。
  const portraitRatio = Math.min(ratio, 1 / ratio);
  const pieceHeight = Math.max(height, width / portraitRatio);
  const pieceWidth = portraitRatio * pieceHeight;
  // 向上取到 0.1mm，避免四舍五入后成品比裁切框小一丝。
  return {
    width: Math.ceil(pieceWidth * 10 - 1e-6) / 10,
    height: Math.ceil(pieceHeight * 10 - 1e-6) / 10
  };
}

// 按原图比例缩放：长边不超过成品高、短边不超过成品宽，且不超出单元格。
// rotate 为 true 时成品横放，宽高互换，实际渲染后再旋转 90°。
export function fitPieceSize(width, height, cellWidthMm, cellHeightMm, profile, rotate = false, dpi = PRINT_DPI) {
  if (rotate) {
    // 横图会先被转成竖图再排版，所以先按旋转后的尺寸计算，最后整体再转 90°。
    const sourceWidth = width > height ? height : width;
    const sourceHeight = width > height ? width : height;
    const scale = Math.min(
      profile.piece_width_mm / sourceWidth,
      profile.piece_height_mm / sourceHeight,
      cellHeightMm / sourceWidth,
      cellWidthMm / sourceHeight
    );
    return {
      width: Math.max(1, Math.round(sourceHeight * scale * dpi / 25.4)),
      height: Math.max(1, Math.round(sourceWidth * scale * dpi / 25.4))
    };
  }
  const scale = Math.min(
    profile.piece_width_mm / width,
    profile.piece_height_mm / height,
    cellWidthMm / width,
    cellHeightMm / height
  );
  return {
    width: Math.max(1, Math.round(width * scale * dpi / 25.4)),
    height: Math.max(1, Math.round(height * scale * dpi / 25.4))
  };
}

// 竖放时在容量允许的列数里，选择让成品最接近原尺寸的排法。
// 例如 51×100 在 102×150 上应排成 1 行 2 列；旧的 2 张固定上下排会把它缩小到 38×75。
function portraitGrid(count, layout, areaWidth, areaHeight, gap) {
  const maxCols = Math.max(1, Math.min(count, layout.cols));
  let best = null;
  for (let cols = 1; cols <= maxCols; cols += 1) {
    const rows = Math.ceil(count / cols);
    const cellWidth = (areaWidth - gap * (cols - 1)) / cols;
    const cellHeight = (areaHeight - gap * (rows - 1)) / rows;
    if (cellWidth <= 0 || cellHeight <= 0) continue;
    const scale = Math.min(cellWidth / layout.width, cellHeight / layout.height);
    if (!best || scale > best.scale + 1e-9) {
      best = { cols, rows, cellWidth, cellHeight, scale };
    }
  }
  return best;
}

// sourceSizes 为已经按 EXIF 与横图旋转处理后的像素尺寸。
export function planLayoutPage(sourceSizes, profile, dpi = PRINT_DPI) {
  const pageWidth = mmToPixels(profile.sheet_width_mm, dpi);
  const pageHeight = mmToPixels(profile.sheet_height_mm, dpi);
  const layout = layoutCapacity(profile);
  const items = sourceSizes.slice(0, layout.capacity);
  if (!items.length) return { pageWidth, pageHeight, placements: [] };

  const gap = Number(profile.gap_mm) || 0;
  const areaWidth = profile.print_x1_mm - profile.print_x0_mm;
  const areaHeight = profile.print_y1_mm - profile.print_y0_mm;

  if (layout.orientation === "landscape") {
    // 横放时按成品实际最大宽高做紧凑网格，避免按可打印区等分把两张拉开距离。
    const cols = Math.max(1, layout.cols);
    const rows = Math.ceil(items.length / cols);
    const cellWidth = layout.width;
    const cellHeight = layout.height;
    const gridWidth = cellWidth * cols + gap * (cols - 1);
    const gridHeight = cellHeight * rows + gap * (rows - 1);
    const startX = profile.print_x0_mm + (areaWidth - gridWidth) / 2;
    const startY = profile.print_y0_mm + (areaHeight - gridHeight) / 2;
    const placements = items.map((size, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      const cellX = startX + col * (cellWidth + gap);
      const cellY = startY + row * (cellHeight + gap);
      const piece = fitPieceSize(size.width, size.height, cellWidth, cellHeight, profile, true, dpi);
      const pieceWidthMm = piece.width * 25.4 / dpi;
      const pieceHeightMm = piece.height * 25.4 / dpi;
      return {
        x: mmToPixels(cellX + (cellWidth - pieceWidthMm) / 2, dpi),
        y: mmToPixels(cellY + (cellHeight - pieceHeightMm) / 2, dpi),
        width: piece.width,
        height: piece.height,
        rotate: true
      };
    });
    return { pageWidth, pageHeight, placements };
  }

  const grid = portraitGrid(items.length, layout, areaWidth, areaHeight, gap)
    || { cols: 1, rows: items.length, cellWidth: areaWidth, cellHeight: areaHeight / items.length };
  const { cols, rows, cellWidth, cellHeight } = grid;
  const gridWidth = cellWidth * cols + gap * (cols - 1);
  const gridHeight = cellHeight * rows + gap * (rows - 1);
  const startX = profile.print_x0_mm + (areaWidth - gridWidth) / 2;
  const startY = profile.print_y0_mm + (areaHeight - gridHeight) / 2;

  const placements = items.map((size, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const cellX = startX + col * (cellWidth + gap);
    const cellY = startY + row * (cellHeight + gap);
    const piece = fitPieceSize(size.width, size.height, cellWidth, cellHeight, profile, false, dpi);
    const pieceWidthMm = piece.width * 25.4 / dpi;
    const pieceHeightMm = piece.height * 25.4 / dpi;
    return {
      x: mmToPixels(cellX + (cellWidth - pieceWidthMm) / 2, dpi),
      y: mmToPixels(cellY + (cellHeight - pieceHeightMm) / 2, dpi),
      width: piece.width,
      height: piece.height
    };
  });

  return { pageWidth, pageHeight, placements };
}

// 辅助线位置：每张图片的左右/上下边缘，限制在页面范围内。
export function guidePositions(placements, pageWidth, pageHeight) {
  const xs = new Set();
  const ys = new Set();
  for (const placement of placements) {
    for (const x of [placement.x, placement.x + placement.width]) {
      if (x >= 0 && x < pageWidth) xs.add(x);
    }
    for (const y of [placement.y, placement.y + placement.height]) {
      if (y >= 0 && y < pageHeight) ys.add(y);
    }
  }
  return { xs: [...xs].sort((a, b) => a - b), ys: [...ys].sort((a, b) => a - b) };
}

// 成品内缩裁切线：以每张照片为中心，按最终成品尺寸计算裁切矩形。
// 横放的照片在纸面上旋转了 90°，所以成品的宽高要互换后再内缩。
export function insetGuideRects(placements, guide, dpi = PRINT_DPI) {
  const enabled = Boolean(guide?.inset_enabled);
  const cutWidthMm = Number(guide?.inset_width_mm) || 0;
  const cutHeightMm = Number(guide?.inset_height_mm) || 0;
  if (!enabled || cutWidthMm <= 0 || cutHeightMm <= 0) return placements;
  return placements.map((placement) => {
    const targetWidth = placement.rotate ? cutHeightMm : cutWidthMm;
    const targetHeight = placement.rotate ? cutWidthMm : cutHeightMm;
    const width = Math.min(placement.width, Math.max(1, mmToPixels(targetWidth, dpi)));
    const height = Math.min(placement.height, Math.max(1, mmToPixels(targetHeight, dpi)));
    return {
      ...placement,
      x: Math.round(placement.x + (placement.width - width) / 2),
      y: Math.round(placement.y + (placement.height - height) / 2),
      width,
      height
    };
  });
}

// 物理 100×148 相纸在驱动可打印区里的居中位置，与 print_agent.custom_paper_origin 一致。
export function customPaperOrigin(profile) {
  if (profile.print_x1_mm - profile.print_x0_mm < 100 - 1e-6
    || profile.print_y1_mm - profile.print_y0_mm < 148 - 1e-6) {
    throw new Error("当前打印配置无法完整容纳100×148毫米相纸");
  }
  const x = (profile.print_x0_mm + profile.print_x1_mm - 100) / 2;
  const y = (profile.print_y0_mm + profile.print_y1_mm - 148) / 2;
  if (x < 0 || y < 0 || x + 100 > profile.sheet_width_mm + 1e-6 || y + 148 > profile.sheet_height_mm + 1e-6) {
    throw new Error("相纸位置超出驱动页面，请检查打印校准配置");
  }
  return { x, y };
}
