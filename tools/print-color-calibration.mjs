// 打印色彩校准页：生成 100×148mm / 300DPI 的整页色块图，供现有「自定义打印」原样打印。
// 扫描后用 analyze 子命令测量偏色，给出白平衡增益建议。
//
// 用法：
//   node tools/print-color-calibration.mjs sheet [输出文件]
//   node tools/print-color-calibration.mjs analyze 扫描图.jpg
import sharp from "sharp";

const DPI = 300;
const PAGE_WIDTH_MM = 100;
const PAGE_HEIGHT_MM = 148;
const toPx = (mm) => Math.round(mm / 25.4 * DPI);

const MARGIN_X = 6;
const MARGIN_TOP = 8;
const GAP_X = 2.5;
const GAP_Y = 3;
const COLS = 6;
const ROWS = 5;
const PATCH_WIDTH = (PAGE_WIDTH_MM - MARGIN_X * 2 - GAP_X * (COLS - 1)) / COLS;
const PATCH_HEIGHT = 18;

// 每行 6 个色块：前两行中性灰用于判断偏色，后面是常见颜色和肤色。
const ROWS_DATA = [
  [
    ["white", [245, 245, 245]],
    ["gray-90", [230, 230, 230]],
    ["gray-80", [204, 204, 204]],
    ["gray-70", [179, 179, 179]],
    ["gray-60", [153, 153, 153]],
    ["gray-50", [128, 128, 128]]
  ],
  [
    ["gray-40", [102, 102, 102]],
    ["gray-30", [77, 77, 77]],
    ["gray-20", [51, 51, 51]],
    ["black", [24, 24, 24]],
    ["red", [220, 40, 50]],
    ["orange", [240, 140, 40]]
  ],
  [
    ["yellow", [240, 220, 60]],
    ["green", [50, 170, 80]],
    ["cyan", [40, 170, 210]],
    ["blue", [50, 90, 200]],
    ["magenta", [210, 60, 150]],
    ["skin-light", [245, 210, 185]]
  ],
  [
    ["skin-medium", [225, 175, 140]],
    ["skin-dark", [175, 120, 90]],
    ["warm-white", [250, 242, 225]],
    ["cool-white", [235, 242, 250]],
    ["sky", [190, 220, 240]],
    ["foliage", [110, 150, 90]]
  ],
  [
    ["wood", [190, 140, 95]],
    ["pastel-pink", [240, 205, 215]],
    ["lavender", [205, 195, 225]],
    ["teal", [60, 150, 150]],
    ["deep-gray", [60, 60, 60]],
    ["paper-white", [250, 250, 250]]
  ]
];

const PATCHES = ROWS_DATA.flatMap((row, rowIndex) => row.map(([name, rgb], colIndex) => {
  const x = MARGIN_X + colIndex * (PATCH_WIDTH + GAP_X);
  const y = MARGIN_TOP + rowIndex * (PATCH_HEIGHT + GAP_Y);
  return {
    name,
    rgb,
    x,
    y,
    width: PATCH_WIDTH,
    height: PATCH_HEIGHT,
    x2: x + PATCH_WIDTH,
    y2: y + PATCH_HEIGHT
  };
}));

function sheetSvg() {
  // viewBox 使用毫米坐标（1 单位 = 1mm），不能写 mm 后缀，否则会被当成绝对单位放大。
  const patches = PATCHES.map((patch) => {
    const fill = `rgb(${patch.rgb.join(",")})`;
    return `<rect x="${patch.x}" y="${patch.y}" width="${patch.width}" height="${patch.height}" fill="${fill}"/>`;
  }).join("");
  const titleY = MARGIN_TOP + ROWS * PATCH_HEIGHT + (ROWS - 1) * GAP_Y + 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${toPx(PAGE_WIDTH_MM)}" height="${toPx(PAGE_HEIGHT_MM)}" viewBox="0 0 ${PAGE_WIDTH_MM} ${PAGE_HEIGHT_MM}">
    <rect width="${PAGE_WIDTH_MM}" height="${PAGE_HEIGHT_MM}" fill="#ffffff"/>
    ${patches}
    <text x="${MARGIN_X}" y="${titleY}" font-family="sans-serif" font-size="3.2" fill="#111111">色彩校准页 v1 · 100×148mm · 300DPI</text>
    <text x="${MARGIN_X}" y="${titleY + 5}" font-family="sans-serif" font-size="2.6" fill="#444444">打印：使用自定义打印原样输出，不要启用任何调色或增强。</text>
    <text x="${MARGIN_X}" y="${titleY + 9.5}" font-family="sans-serif" font-size="2.6" fill="#444444">扫描：整页扫描，保留四边白边，关闭扫描软件的色彩增强。</text>
  </svg>`;
}

async function writeSheet(outputPath) {
  const buffer = await sharp(Buffer.from(sheetSvg()))
    .flatten({ background: "#ffffff" })
    .png()
    .toBuffer();
  await sharp(buffer).toFile(outputPath);
  console.log(`校准页已生成：${outputPath}`);
  console.log(`尺寸：${PAGE_WIDTH_MM}×${PAGE_HEIGHT_MM}mm，${toPx(PAGE_WIDTH_MM)}×${toPx(PAGE_HEIGHT_MM)}px，${DPI}DPI`);
}

async function sampleScan(scanPath) {
  const pageWidth = toPx(PAGE_WIDTH_MM);
  const pageHeight = toPx(PAGE_HEIGHT_MM);
  const { data, info } = await sharp(scanPath)
    .rotate()
    .resize(pageWidth, pageHeight, { fit: "fill" })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const result = [];
  for (const patch of PATCHES) {
    // 取色块中心 60% 区域求平均，避开边缘和扫描噪声。
    const left = Math.round((patch.x + patch.width * 0.2) / PAGE_WIDTH_MM * pageWidth);
    const right = Math.round((patch.x + patch.width * 0.8) / PAGE_WIDTH_MM * pageWidth);
    const top = Math.round((patch.y + patch.height * 0.2) / PAGE_HEIGHT_MM * pageHeight);
    const bottom = Math.round((patch.y + patch.height * 0.8) / PAGE_HEIGHT_MM * pageHeight);
    let red = 0;
    let green = 0;
    let blue = 0;
    let count = 0;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const index = (y * info.width + x) * 3;
        red += data[index];
        green += data[index + 1];
        blue += data[index + 2];
        count += 1;
      }
    }
    result.push({
      ...patch,
      measured: [red / count, green / count, blue / count]
    });
  }
  return result;
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round2 = (value) => Math.round(value * 100) / 100;
const percent = (value) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;

function recommend(patches) {
  // 只用较亮的中性色块估算白平衡，暗部噪声大且容易受扫描仪黑场影响。
  const neutrals = patches.filter((patch) => {
    const [red, green, blue] = patch.rgb;
    return red === green && green === blue && red >= 60;
  });
  const sum = neutrals.reduce((total, patch) => ({
    red: total.red + patch.measured[0],
    green: total.green + patch.measured[1],
    blue: total.blue + patch.measured[2]
  }), { red: 0, green: 0, blue: 0 });
  // 以绿色为基准：实测偏少的通道需要更大的增益来补回来。
  const gains = {
    red: clamp(sum.green / sum.red, 0.85, 1.25),
    green: 1,
    blue: clamp(sum.green / sum.blue, 0.85, 1.25)
  };
  const cast = {
    red: sum.red / sum.green - 1,
    green: 0,
    blue: sum.blue / sum.green - 1
  };
  return { gains, cast, neutrals };
}

async function analyze(scanPath) {
  const patches = await sampleScan(scanPath);
  const { gains, cast, neutrals } = recommend(patches);
  console.log("色块实测（参考 → 实测）：");
  for (const patch of patches) {
    const [red, green, blue] = patch.measured.map((value) => Math.round(value));
    console.log(`  ${patch.name.padEnd(13)} ${String(patch.rgb.join(",")).padEnd(13)} → ${red},${green},${blue}`);
  }
  console.log("\n中性色偏色（相对绿色通道）：");
  console.log(`  红 ${percent(cast.red)}  绿 ${percent(cast.green)}  蓝 ${percent(cast.blue)}`);
  console.log("\n建议白平衡增益：");
  console.log(`  红色增益 ${round2(gains.red)}  绿色增益 ${round2(gains.green)}  蓝色增益 ${round2(gains.blue)}`);
  // 用建议增益回算中性色残差，方便判断是否还需要继续调整。
  let residual = 0;
  for (const patch of neutrals) {
    const balanced = [
      patch.measured[0] * gains.red,
      patch.measured[1] * gains.green,
      patch.measured[2] * gains.blue
    ];
    residual += Math.max(...balanced) - Math.min(...balanced);
  }
  residual /= neutrals.length;
  console.log(`  校正后中性色平均残余偏差：${residual.toFixed(1)}/255`);
  console.log("\n说明：偏黄通常是蓝色通道不足，增益会相应大于 1；若三个增益都接近 1，说明偏色不明显，");
  console.log("      问题更多来自扫描仪或纸张本身，建议先在扫描软件中关闭自动色彩增强再复测。");
}

const [mode, argument] = process.argv.slice(2);
if (mode === "sheet") {
  await writeSheet(argument || "print-color-calibration-100x148.png");
} else if (mode === "analyze" && argument) {
  await analyze(argument);
} else {
  console.log("用法：");
  console.log("  node tools/print-color-calibration.mjs sheet [输出文件]");
  console.log("  node tools/print-color-calibration.mjs analyze 扫描图.jpg");
  process.exitCode = 1;
}
