// 打印调色默认值：贴近佳能官方软件的输出（更浓的黑场、更高的对比与饱和度）。
// 调色在服务端下发图片前完成，改参数无需升级盒子。
import { derivePieceSizeForTarget } from "../shared/print-2up-layout.js";

export const DEFAULT_PRINT_COLOR = {
  brightness: 0.96,
  contrast: 1.12,
  saturation: 1.25,
  // 盒子自身已有一次 UnsharpMask 锐化，这里默认 0 避免叠加过锐；需要时再调高。
  sharpen: 0,
  // 白平衡：按扫描仪校准结果微调各通道增益，用于修正打印偏色（如偏黄）。
  red_gain: 1,
  green_gain: 1,
  blue_gain: 1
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
  print_seconds_per_sheet: 50,
  // 预设可指定整页渲染 DPI；CP1500 保持 300，HP 等可设 600。
  dpi: 300,
  // 单页打印超时（秒）；0 表示沿用 Agent 默认（180 秒 + 每张出纸耗时）。
  print_timeout_seconds: 0,
  printer_name: "",
  lp_options: []
};

const MERCHANT_PRINT_SIZE_MIN_MM = 10;
const MERCHANT_PRINT_SIZE_MAX_MM = 200;

// 商户打印尺寸：只保存最终裁切尺寸；无效或未设置时返回 null，继续使用设备参数。
export function normalizeMerchantPrintSize(raw) {
  if (!raw || typeof raw !== "object") return null;
  const widthMm = Number(raw.widthMm);
  const heightMm = Number(raw.heightMm);
  if (!Number.isFinite(widthMm) || !Number.isFinite(heightMm)) return null;
  if (widthMm < MERCHANT_PRINT_SIZE_MIN_MM || widthMm > MERCHANT_PRINT_SIZE_MAX_MM) return null;
  if (heightMm < MERCHANT_PRINT_SIZE_MIN_MM || heightMm > MERCHANT_PRINT_SIZE_MAX_MM) return null;
  return {
    widthMm: Math.round(widthMm * 10) / 10,
    heightMm: Math.round(heightMm * 10) / 10
  };
}

// 校验商户目标尺寸能否在该设备的可打印区内完成；合法时返回空字符串。
// aspectRatio 传入任务真实图片比例时做精确校验，保存设置时用 2:3 预估。
export function validateMerchantPrintSize(printSize, profile, aspectRatio = 2 / 3) {
  const size = normalizeMerchantPrintSize(printSize);
  if (!size) return "目标尺寸需在 10 到 200 毫米之间。";
  const areaWidth = Number(profile?.print_x1_mm) - Number(profile?.print_x0_mm);
  const areaHeight = Number(profile?.print_y1_mm) - Number(profile?.print_y0_mm);
  if (!(areaWidth > 0) || !(areaHeight > 0)) return "";
  const format = (value) => String(Math.round(value * 10) / 10);
  if (size.widthMm > areaWidth + 1e-6 || size.heightMm > areaHeight + 1e-6) {
    return `目标尺寸超出打印机可打印区（${format(areaWidth)}×${format(areaHeight)}mm）。`;
  }
  // 设备参数里的成品尺寸会由服务端按图片比例重算，放大后的成品也必须放得下。
  const piece = derivePieceSizeForTarget(size.widthMm, size.heightMm, aspectRatio);
  if (piece && (piece.width > areaWidth + 1e-6 || piece.height > areaHeight + 1e-6)) {
    return `按图片比例计算，实际成品 ${piece.width}×${piece.height}mm 超出可打印区（${format(areaWidth)}×${format(areaHeight)}mm），请调小目标尺寸。`;
  }
  return "";
}

// 把商户的目标裁切尺寸换算成实际打印参数：成品按图片比例覆盖裁切框，并启用内缩裁切线。
export function applyMerchantPrintSize(config, printSize, sourceAspectRatio) {
  const size = normalizeMerchantPrintSize(printSize);
  if (!size) return config;
  const piece = derivePieceSizeForTarget(size.widthMm, size.heightMm, sourceAspectRatio);
  if (!piece) return config;
  return {
    ...config,
    profile: {
      ...config.profile,
      piece_width_mm: piece.width,
      piece_height_mm: piece.height
    },
    guide: {
      ...(config.guide || DEFAULT_PRINT_GUIDE),
      // 商户目标尺寸依赖这圈内缩裁切线，所以即使设备关了辅助线也要打开。
      enabled: true,
      inset_enabled: true,
      inset_width_mm: size.widthMm,
      inset_height_mm: size.heightMm
    }
  };
}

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
  sharpen: { label: "额外锐化", min: 0, max: 3 },
  red_gain: { label: "红色增益", min: 0.5, max: 1.5 },
  green_gain: { label: "绿色增益", min: 0.5, max: 1.5 },
  blue_gain: { label: "蓝色增益", min: 0.5, max: 1.5 }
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

// 预设只描述纸张、可打印区、出纸、介质与色彩；成品尺寸由商户在工作台单独设置。
const PRESET_PROFILE_KEYS = [
  "sheet_width_mm",
  "sheet_height_mm",
  "gap_mm",
  "print_x0_mm",
  "print_x1_mm",
  "print_y0_mm",
  "print_y1_mm"
];

export function normalizePresetConfig(raw) {
  const config = normalizePrintConfig(raw);
  delete config.profile.piece_width_mm;
  delete config.profile.piece_height_mm;
  delete config.profile.piece_orientation;
  return config;
}

// 把预设的纸张/打印参数合并到设备配置上；成品尺寸始终保留调用方（设备或商户）的值。
export function applyPresetConfig(baseConfig, presetConfig) {
  const base = baseConfig || DEFAULT_PRINT_CONFIG;
  const preset = presetConfig && typeof presetConfig === "object" ? presetConfig : {};
  const presetProfile = preset.profile && typeof preset.profile === "object" ? preset.profile : {};
  const profile = { ...(base.profile || DEFAULT_PRINT_CONFIG.profile) };
  for (const key of PRESET_PROFILE_KEYS) {
    const value = Number(presetProfile[key]);
    if (Number.isFinite(value)) profile[key] = value;
  }
  let color = base.color;
  let guide = base.guide;
  try {
    if (preset.color) color = normalizePrintColor(preset.color);
  } catch {
    // 旧预设里的异常色彩值不影响设备原配置。
  }
  try {
    if (preset.guide) guide = normalizePrintGuide(preset.guide);
  } catch {
    // 旧预设里的异常辅助线值不影响设备原配置。
  }
  const merged = {
    ...base,
    profile,
    color,
    guide,
    media: typeof preset.media === "string" && preset.media ? preset.media : base.media
  };
  if (typeof preset.printer_name === "string" && preset.printer_name.trim()) {
    merged.printer_name = preset.printer_name.trim();
    merged.lp_options = Array.isArray(preset.lp_options)
      ? preset.lp_options.map((item) => String(item).trim()).filter(Boolean)
      : [];
  }
  for (const key of ["scale_x", "scale_y", "offset_x_mm", "offset_y_mm", "print_seconds_per_sheet"]) {
    const value = Number(preset[key]);
    if (Number.isFinite(value)) merged[key] = value;
  }
  // dpi 只接受 300/600，旧预设没写时沿用设备配置。
  if (preset.dpi === 300 || preset.dpi === 600) merged.dpi = preset.dpi;
  const presetTimeout = Number(preset.print_timeout_seconds);
  if (Number.isFinite(presetTimeout) && presetTimeout >= 0) merged.print_timeout_seconds = presetTimeout;
  return merged;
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

  const printerName = String(raw.printer_name ?? "").trim();
  if (printerName.length > 64 || /[^A-Za-z0-9_.-]/.test(printerName)) {
    throw new Error("CUPS 队列名只能包含字母、数字和 _ . -。");
  }
  const lpOptions = (Array.isArray(raw.lp_options) ? raw.lp_options : [])
    .flatMap((item) => String(item ?? "").split(/\s+/))
    .map((item) => item.trim())
    .filter(Boolean);
  if (lpOptions.length > 60 || lpOptions.some((item) => item.length > 200)) {
    throw new Error("CUPS 参数过多或单项过长。");
  }
  const dpi = Number(raw.dpi ?? DEFAULT_PRINT_CONFIG.dpi);
  if (dpi !== 300 && dpi !== 600) {
    throw new Error("整页渲染 DPI 仅支持 300 或 600。");
  }
  const printTimeoutSeconds = Number(raw.print_timeout_seconds ?? DEFAULT_PRINT_CONFIG.print_timeout_seconds);
  if (!Number.isFinite(printTimeoutSeconds) || printTimeoutSeconds < 0 || printTimeoutSeconds > 3600) {
    throw new Error("单页打印超时需要在 0 到 3600 秒之间。");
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
    })),
    printer_name: printerName,
    lp_options: lpOptions,
    dpi,
    print_timeout_seconds: printTimeoutSeconds
  };
}
