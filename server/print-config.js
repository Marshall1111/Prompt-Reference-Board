// 打印调色默认值：贴近佳能官方软件的输出（更浓的黑场、更高的对比与饱和度）。
// 调色在服务端下发图片前完成，改参数无需升级盒子。
export const DEFAULT_PRINT_COLOR = {
  brightness: 0.96,
  contrast: 1.12,
  saturation: 1.25,
  // 盒子自身已有一次 UnsharpMask 锐化，这里默认 0 避免叠加过锐；需要时再调高。
  sharpen: 0
};

// 裁切辅助线默认值：浅灰细线，沿照片四边延伸到纸边，方便对位裁切。
export const DEFAULT_PRINT_GUIDE = {
  enabled: true,
  color: "#BEBEBE",
  width_px: 2,
  // 成品内缩裁切线：打印尺寸略大于成品时，按最终成品尺寸再画一圈裁切线。
  inset_enabled: false,
  inset_width_mm: 0,
  inset_height_mm: 0
};

// 打印参数只包含版面/校准字段；printer_ip、server_url、device_token 等设备本地配置不参与下发。
export const DEFAULT_PRINT_CONFIG = {
  color: { ...DEFAULT_PRINT_COLOR },
  guide: { ...DEFAULT_PRINT_GUIDE },
  profile: {
    sheet_width_mm: 105.67,
    sheet_height_mm: 158.5,
    piece_width_mm: 51.0,
    piece_height_mm: 75.0,
    gap_mm: 0.0,
    print_x0_mm: 1.835,
    print_x1_mm: 103.835,
    print_y0_mm: 4.25,
    print_y1_mm: 154.25,
    // auto：竖放放不下更多张时自动旋转 90° 横放，裁切后把卡片转回竖版。
    piece_orientation: "auto"
  },
  scale_x: 1,
  scale_y: 1,
  offset_x_mm: 0,
  offset_y_mm: 0,
  media: "na_index-4x6_4x6in",
  print_seconds_per_sheet: 50
};

const PROFILE_FIELDS = {
  sheet_width_mm: { label: "纸张宽度", min: 10, max: 1000 },
  sheet_height_mm: { label: "纸张高度", min: 10, max: 1000 },
  piece_width_mm: { label: "成品宽度", min: 5, max: 1000 },
  piece_height_mm: { label: "成品高度", min: 5, max: 1000 },
  gap_mm: { label: "成品间距", min: 0, max: 100 },
  print_x0_mm: { label: "可打印区左边界", min: 0, max: 1000 },
  print_x1_mm: { label: "可打印区右边界", min: 0, max: 1000 },
  print_y0_mm: { label: "可打印区上边界", min: 0, max: 1000 },
  print_y1_mm: { label: "可打印区下边界", min: 0, max: 1000 }
};

const COLOR_FIELDS = {
  brightness: { label: "亮度", min: 0.5, max: 1.5 },
  contrast: { label: "对比度", min: 0.5, max: 2 },
  saturation: { label: "饱和度", min: 0, max: 2 },
  sharpen: { label: "额外锐化", min: 0, max: 3 }
};

export function normalizePrintColor(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const color = {};
  for (const [key, rule] of Object.entries(COLOR_FIELDS)) {
    color[key] = toNumber(input[key] ?? DEFAULT_PRINT_COLOR[key], rule);
  }
  return color;
}

export function normalizePrintGuide(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const color = String(input.color ?? DEFAULT_PRINT_GUIDE.color).trim().toUpperCase();
  if (!/^#[0-9A-F]{6}$/.test(color)) {
    throw new Error("辅助线颜色需要填写 #RRGGBB。");
  }
  return {
    enabled: input.enabled === undefined ? DEFAULT_PRINT_GUIDE.enabled : Boolean(input.enabled),
    color,
    width_px: Math.round(toNumber(input.width_px ?? DEFAULT_PRINT_GUIDE.width_px, {
      label: "辅助线宽度",
      min: 1,
      max: 10
    })),
    inset_enabled: input.inset_enabled === undefined ? DEFAULT_PRINT_GUIDE.inset_enabled : Boolean(input.inset_enabled),
    inset_width_mm: Math.round(toNumber(input.inset_width_mm ?? DEFAULT_PRINT_GUIDE.inset_width_mm, {
      label: "成品裁切宽度",
      min: 0,
      max: 1000
    }) * 10) / 10,
    inset_height_mm: Math.round(toNumber(input.inset_height_mm ?? DEFAULT_PRINT_GUIDE.inset_height_mm, {
      label: "成品裁切高度",
      min: 0,
      max: 1000
    }) * 10) / 10
  };
}

function toNumber(value, { label, min, max }) {
  const number = Number(value);
  if (value === "" || value == null || !Number.isFinite(number)) {
    throw new Error(`${label}需要填写数字。`);
  }
  if (number < min || number > max) {
    throw new Error(`${label}需要在 ${min} 到 ${max} 之间。`);
  }
  return number;
}

export function normalizePrintConfig(raw) {
  if (!raw || typeof raw !== "object") throw new Error("打印参数格式不正确。");
  const profileInput = raw.profile && typeof raw.profile === "object" ? raw.profile : {};
  const profile = {};
  for (const [key, rule] of Object.entries(PROFILE_FIELDS)) {
    profile[key] = toNumber(profileInput[key] ?? DEFAULT_PRINT_CONFIG.profile[key], rule);
  }
  const pieceOrientation = String(profileInput.piece_orientation ?? DEFAULT_PRINT_CONFIG.profile.piece_orientation).trim();
  if (!["auto", "portrait", "landscape"].includes(pieceOrientation)) {
    throw new Error("成品方向需要是 auto、portrait 或 landscape。");
  }
  profile.piece_orientation = pieceOrientation;
  if (profile.print_x0_mm >= profile.print_x1_mm) {
    throw new Error("可打印区左边界需小于右边界。");
  }
  if (profile.print_y0_mm >= profile.print_y1_mm) {
    throw new Error("可打印区上边界需小于下边界。");
  }
  if (profile.piece_width_mm > profile.sheet_width_mm || profile.piece_height_mm > profile.sheet_height_mm) {
    throw new Error("成品尺寸不能大于纸张尺寸。");
  }

  const media = String(raw.media ?? DEFAULT_PRINT_CONFIG.media).trim() || DEFAULT_PRINT_CONFIG.media;
  if (media.length > 64 || /[^A-Za-z0-9_.,\-/]/.test(media)) {
    throw new Error("介质名称只能包含字母、数字和 _ . , - /。");
  }

  return {
    profile,
    color: normalizePrintColor(raw.color),
    guide: normalizePrintGuide(raw.guide),
    scale_x: toNumber(raw.scale_x ?? DEFAULT_PRINT_CONFIG.scale_x, { label: "横向缩放", min: 0.5, max: 2 }),
    scale_y: toNumber(raw.scale_y ?? DEFAULT_PRINT_CONFIG.scale_y, { label: "纵向缩放", min: 0.5, max: 2 }),
    offset_x_mm: toNumber(raw.offset_x_mm ?? DEFAULT_PRINT_CONFIG.offset_x_mm, { label: "横向偏移", min: -50, max: 50 }),
    offset_y_mm: toNumber(raw.offset_y_mm ?? DEFAULT_PRINT_CONFIG.offset_y_mm, { label: "纵向偏移", min: -50, max: 50 }),
    media,
    print_seconds_per_sheet: Math.round(toNumber(raw.print_seconds_per_sheet ?? DEFAULT_PRINT_CONFIG.print_seconds_per_sheet, {
      label: "每张打印耗时",
      min: 1,
      max: 300
    }))
  };
}
