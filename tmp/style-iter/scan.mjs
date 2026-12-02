import sharp from 'sharp';

const files = {
  '01-scooter': '085021',
  '02-retro-girl': '085030',
  '03-cat': '085056',
  '04-clock-cafe': '085044',
  '05-italian-cafe': '085052',
  '06-seaside-cafe': '085100',
  '07-city-tram': '085104',
  '08-road-trip-girl': '085109',
  '09-road-trip-car': '085115'
};

for (const [name, id] of Object.entries(files)) {
  const p = `c:/Users/gnsfb/Downloads/20261202-${id}.jpg`;
  const { data, info } = await sharp(p).resize({ width: 81 }).raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const rows = [];
  for (let y = 0; y < height; y++) {
    let sat = 0, lum = 0;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      sat += Math.max(r, g, b) - Math.min(r, g, b);
      lum += 0.299 * r + 0.587 * g + 0.114 * b;
    }
    rows.push({ sat: sat / width, lum: lum / width });
  }
  const scale = 1422 / height; // placeholder, recompute below
  const meta = await sharp(p).metadata();
  const sy = meta.height / height;
  const active = rows.map((r, y) => ({ y: Math.round(y * sy), sat: r.sat, lum: r.lum }))
    .filter((r) => r.sat > 10 && r.lum > 25 && r.lum < 240);
  const groups = [];
  for (const r of active) {
    const last = groups[groups.length - 1];
    if (last && r.y - last.end <= Math.max(20, Math.round(sy * 1.5))) last.end = r.y;
    else groups.push({ start: r.y, end: r.y });
  }
  const big = groups.filter((g) => g.end - g.start > 40).map((g) => `${g.start}-${g.end}(${g.end - g.start})`);
  console.log(`${name} ${id} ${meta.width}x${meta.height} :: ${big.join(', ')}`);
}
