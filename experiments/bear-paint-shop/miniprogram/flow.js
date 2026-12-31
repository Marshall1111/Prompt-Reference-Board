(function (root) {
  const STYLES = [
    { id: 'crayon', name: '暖色蜡笔', hint: '暖暖的蜡笔风，笔触软软的。', sample: 'sample.webp' },
    { id: 'pixel', name: '复古像素', hint: '复古像素风，像小时候的游戏画面。', sample: 'sample-pixel.webp' },
    { id: 'ink', name: '怀旧墨色', hint: '试试怀旧墨色，给画面留点安静。', sample: 'sample-ink.webp' },
  ];
  const PEEK_MS = 760;
  const WALK_MS = 740;
  const PAINT_MS = 2100;
  const frames = {
    welcome: 'welcome', peeking: 'recommendation', recommendation: 'recommendation',
    walking: 'walking', drawing: 'drawing', delivery: 'delivery',
  };
  const copy = {
    welcome: '你好呀！今天想画哪张照片？',
    peeking: '让我看看……',
    walking: '好嘞！我去后屋画一会儿。',
    drawing: '小熊在后屋画画呢',
    delivery: '画好啦！请收下你的画。',
  };

  function describe(state, styleIndex) {
    return {
      state,
      frame: frames[state],
      line: state === 'recommendation' ? STYLES[styleIndex].hint : copy[state],
      style: STYLES[styleIndex],
    };
  }

  function paintingSize(width, height) {
    const factor = Math.min(1, 960 / Math.max(width, height));
    return [Math.max(1, Math.round(width * factor)), Math.max(1, Math.round(height * factor))];
  }

  function holdLayout(sourceWidth, sourceHeight) {
    const scale = Math.min(102 / sourceWidth, 74 / sourceHeight);
    return { width: sourceWidth * scale, height: sourceHeight * scale, x: 349, y: 263 };
  }

  function renderHeldPainting(ctx, artwork, backdrop, grip) {
    const { width, height, x, y } = holdLayout(artwork.naturalWidth || artwork.width, artwork.naturalHeight || artwork.height);
    const cols = Math.max(1, Math.round(width / 3));
    const rows = Math.max(1, Math.round(height / 3));
    const tilt = -.041;
    ctx.clearRect(0, 0, 480, 375);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(artwork, 0, 0, cols, rows);
    const pixels = ctx.getImageData(0, 0, cols, rows).data;
    ctx.clearRect(0, 0, 480, 375);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(backdrop, 0, 0, 480, 375);

    const w = width / 2;
    const h = height / 2;
    const leftX = x - w + 1;
    const rightX = x + w - 1;
    const leftY = y - w * Math.sin(tilt) + 4;
    const rightY = y + w * Math.sin(tilt) + 4;

    // Connect the existing shoulders to the moving grips before putting the
    // sheet down; the ends of the paws are composited over the paper next.
    const arm = (shoulder, end, endY, side) => {
      const reach = Math.max(0, (end - shoulder) * side - 8);
      const level = endY - 251;
      ctx.save();
      ctx.translate(shoulder, 251);
      ctx.scale(side, 1);
      ctx.lineCap = 'round';
      for (const [color, stroke] of [['#72502d', 21], ['#af753e', 17]]) {
        ctx.strokeStyle = color;
        ctx.lineWidth = stroke;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.quadraticCurveTo(-5, 17, 6, 20);
        ctx.quadraticCurveTo(Math.max(10, reach * .5), 23, reach + 5, level + 1);
        ctx.stroke();
      }
      ctx.restore();
    };
    arm(292, leftX, leftY, 1);
    arm(406, rightX, rightY, -1);

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(tilt);
    ctx.fillStyle = 'rgba(51, 32, 17, .29)';
    ctx.fillRect(-w + 1, -h + 2, width + 3, height + 3);
    ctx.fillStyle = '#684322';
    ctx.fillRect(-w - 1.5, -h - 1.5, width + 3, height + 3);
    ctx.fillStyle = '#d6ac75';
    ctx.fillRect(-w, -h, width, height);
    ctx.beginPath();
    ctx.rect(-w, -h, width, height);
    ctx.clip();
    const tone = (value) => Math.min(255, Math.max(0, Math.round(value / 13) * 13));
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const p = (row * cols + col) * 4;
        const alpha = pixels[p + 3] / 255;
        const r = 235 * (1 - alpha) + pixels[p] * alpha;
        const g = 216 * (1 - alpha) + pixels[p + 1] * alpha;
        const b = 183 * (1 - alpha) + pixels[p + 2] * alpha;
        const lum = .299 * r + .587 * g + .114 * b;
        const light = 5 - 8 * (col / cols) + (row % 2 === col % 2 ? 1.5 : -1.5);
        ctx.fillStyle = `rgb(${tone(.77 * r + .13 * lum + 25 + light)},${tone(.76 * g + .12 * lum + 15 + light)},${tone(.68 * b + .1 * lum + 12 + light)})`;
        ctx.fillRect(-w + col * width / cols, -h + row * height / rows, width / cols + .25, height / rows + .25);
      }
    }
    ctx.restore();

    const pawWidth = Math.min(29, Math.max(12, width * .5));
    const pawHeight = Math.min(26, Math.max(11, height * .55));
    const placeGrip = (edge, gripY, flip) => {
      ctx.save();
      ctx.translate(edge, gripY);
      if (flip) ctx.scale(-1, 1);
      ctx.drawImage(grip, -.78 * pawWidth, -.48 * pawHeight, pawWidth, pawHeight);
      ctx.restore();
    };
    placeGrip(leftX, leftY, false);
    placeGrip(rightX, rightY, true);
  }

  function paint(ctx, image, width, height, style) {
    ctx.clearRect(0, 0, width, height);
    if (style === 'pixel') {
      const scale = Math.max(1, Math.max(width, height) / 58);
      const w = Math.max(1, Math.round(width / scale));
      const h = Math.max(1, Math.round(height / scale));
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(image, 0, 0, w, h);
      const tiny = ctx.getImageData(0, 0, w, h);
      for (let p = 0; p < tiny.data.length; p += 4) {
        for (let i = 0; i < 3; i++) tiny.data[p + i] = Math.round(tiny.data[p + i] / 36) * 36;
      }
      ctx.clearRect(0, 0, width, height);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        ctx.fillStyle = `rgba(${tiny.data[p]},${tiny.data[p + 1]},${tiny.data[p + 2]},${tiny.data[p + 3] / 255})`;
        const left = Math.floor(x * width / w);
        const top = Math.floor(y * height / h);
        ctx.fillRect(left, top, Math.floor((x + 1) * width / w) - left, Math.floor((y + 1) * height / h) - top);
      }
      return;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(image, 0, 0, width, height);
    if (style === 'original') return;
    const pixels = ctx.getImageData(0, 0, width, height);
    const data = pixels.data;
    for (let p = 0; p < data.length; p += 4) {
      const grain = ((Math.imul(p + 113, 1664525) >>> 17) % 17) - 8;
      const lum = .299 * data[p] + .587 * data[p + 1] + .114 * data[p + 2];
      if (style === 'ink') {
        const tone = Math.round(lum / 22) * 20 + 16 + grain;
        data[p] = tone + 12; data[p + 1] = tone + 3; data[p + 2] = tone - 10;
      } else {
        data[p] = Math.round(data[p] / 22) * 19 + 28 + grain;
        data[p + 1] = Math.round(data[p + 1] / 22) * 19 + 19 + grain;
        data[p + 2] = Math.round(data[p + 2] / 22) * 19 + 14 + grain;
      }
    }
    ctx.putImageData(pixels, 0, 0);
  }

  const demoResult = (style) => style === 'crayon' ? 'painting.webp' : `painting-${style}.webp`;
  const flow = { STYLES, PEEK_MS, WALK_MS, PAINT_MS, describe, paintingSize, holdLayout, renderHeldPainting, paint, demoResult };
  if (typeof module !== 'undefined' && module.exports) module.exports = flow;
  else root.BearShop = flow;
})(typeof globalThis === 'undefined' ? this : globalThis);
