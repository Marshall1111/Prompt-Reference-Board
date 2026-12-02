import sharp from 'sharp';
import path from 'node:path';

const out = 'tmp/style-iter/inputs';
const items = [
  ['01-scooter', '085021', 0, 618],
  ['02-retro-girl', '085030', 0, 711],
  ['03-cat', '085056', 480, 1139],
  ['04-clock-cafe', '085044', 0, 681],
  ['05-italian-cafe', '085052', 480, 1085],
  ['06-seaside-cafe', '085100', 480, 1194],
  ['07-city-tram', '085104', 480, 1118],
  ['08-road-trip-girl', '085109', 480, 1204],
  ['09-road-trip-car', '085115', 480, 1129]
];

for (const [name, id, top, seam] of items) {
  const p = `c:/Users/gnsfb/Downloads/20261202-${id}.jpg`;
  const meta = await sharp(p).metadata();
  const height = seam - top - 4;
  await sharp(p)
    .extract({ left: 0, top, width: meta.width, height })
    .resize({ width: 1024, height: Math.round((1024 / meta.width) * height), fit: 'fill' })
    .jpeg({ quality: 90 })
    .toFile(path.join(out, `${name}.jpg`));
  console.log(name, '->', height);
}
