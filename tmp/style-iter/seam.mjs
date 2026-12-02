import sharp from 'sharp';

const items = [
  ['01-scooter', '085021', 0, 1409],
  ['02-retro-girl', '085030', 0, 1411],
  ['03-cat', '085056', 480, 1907],
  ['04-clock-cafe', '085044', 0, 1426],
  ['05-italian-cafe', '085052', 480, 1907],
  ['06-seaside-cafe', '085100', 480, 1907],
  ['07-city-tram', '085104', 480, 1907],
  ['08-road-trip-girl', '085109', 480, 1907],
  ['09-road-trip-car', '085115', 480, 1907]
];

for (const [name, id, top, bottom] of items) {
  const p = `c:/Users/gnsfb/Downloads/20261202-${id}.jpg`;
  const meta = await sharp(p).metadata();
  const W = 100;
  const cropH = bottom - top;
  const { data, info } = await sharp(p).extract({ left: 0, top, width: meta.width, height: cropH }).resize({ width: W }).raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const rowMean = [];
  for (let y = 0; y < info.height; y++) {
    let r = 0, g = 0, b = 0;
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * ch;
      r += data[i]; g += data[i + 1]; b += data[i + 2];
    }
    rowMean.push([r / info.width, g / info.width, b / info.width]);
  }
  const diffs = [];
  for (let y = 1; y < rowMean.length; y++) {
    const d = Math.abs(rowMean[y][0] - rowMean[y - 1][0]) + Math.abs(rowMean[y][1] - rowMean[y - 1][1]) + Math.abs(rowMean[y][2] - rowMean[y - 1][2]);
    diffs.push({ y, d });
  }
  const lo = Math.floor(rowMean.length * 0.33), hi = Math.floor(rowMean.length * 0.67);
  const best = diffs.filter((v) => v.y >= lo && v.y <= hi).sort((a, b) => b.d - a.d).slice(0, 5);
  const sy = cropH / info.height;
  console.log(`${name} ${id} crop ${top}-${bottom} h=${cropH} | seams: ` + best.map((v) => `${Math.round(top + v.y * sy)}(${v.d.toFixed(0)})`).join(', '));
}
