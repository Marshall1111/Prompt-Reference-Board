// 2up 自动排版几何：与 print-agent/print_agent.py 的 build_layout 保持一致，
// 服务端据此把一页成品（最多 4 张）直接渲染成整页，交给盒子原样打印。
export const PRINT_DPI = 300;
export const SERVER_SHEET_MODE = "server-sheet-v1";
export const GUIDE_COLOR = "#BEBEBE";
export const GUIDE_WIDTH_PX = 2;

export const mmToPixels = (mm) => Math.round(mm / 25.4 * PRINT_DPI);

// 按原图比例缩放：长边不超过成品高、短边不超过成品宽，且不超出单元格。
export function fitPieceSize(width, height, cellWidthMm, cellHeightMm, profile) {
  const scale = Math.min(
    profile.piece_width_mm / width,
    profile.piece_height_mm / height,
    cellWidthMm / width,
    cellHeightMm / height
  );
  return {
    width: Math.max(1, Math.round(width * scale * PRINT_DPI / 25.4)),
    height: Math.max(1, Math.round(height * scale * PRINT_DPI / 25.4))
  };
}

// sourceSizes 为已经按 EXIF 与横图旋转处理后的像素尺寸。
export function planLayoutPage(sourceSizes, profile) {
  const pageWidth = mmToPixels(profile.sheet_width_mm);
  const pageHeight = mmToPixels(profile.sheet_height_mm);
  const items = sourceSizes.slice(0, 4);
  if (!items.length) return { pageWidth, pageHeight, placements: [] };

  const cols = items.length <= 2 ? 1 : 2;
  const rows = Math.ceil(items.length / cols);
  const gap = profile.gap_mm;
  const areaWidth = profile.print_x1_mm - profile.print_x0_mm;
  const areaHeight = profile.print_y1_mm - profile.print_y0_mm;
  const cellWidth = (areaWidth - gap * (cols - 1)) / cols;
  const cellHeight = (areaHeight - gap * (rows - 1)) / rows;
  const gridWidth = cellWidth * cols + gap * (cols - 1);
  const gridHeight = cellHeight * rows + gap * (rows - 1);
  const startX = profile.print_x0_mm + (areaWidth - gridWidth) / 2;
  const startY = profile.print_y0_mm + (areaHeight - gridHeight) / 2;

  const placements = items.map((size, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const cellX = startX + col * (cellWidth + gap);
    const cellY = startY + row * (cellHeight + gap);
    const piece = fitPieceSize(size.width, size.height, cellWidth, cellHeight, profile);
    const pieceWidthMm = piece.width * 25.4 / PRINT_DPI;
    const pieceHeightMm = piece.height * 25.4 / PRINT_DPI;
    return {
      x: mmToPixels(cellX + (cellWidth - pieceWidthMm) / 2),
      y: mmToPixels(cellY + (cellHeight - pieceHeightMm) / 2),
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
