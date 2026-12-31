const flow = require('../../flow.js');
const assets = '/assets/';
const photoDemo = `${assets}photo.webp`;
const initial = () => ({ ...flow.describe('welcome', 0), styleIndex: 0, photo: '', result: '', heldScene: '', frameWidth: 500, demo: false, error: '' });

Page({
  data: initial(),

  show(state) { this.setData(flow.describe(state, this.data.styleIndex)); },

  reset() {
    this.turn = (this.turn || 0) + 1;
    this.setData(initial());
  },

  onUnload() { this.turn = (this.turn || 0) + 1; },

  choosePhoto() {
    wx.chooseMedia({ count: 1, mediaType: ['image'], sourceType: ['album', 'camera'], sizeType: ['compressed'] })
      .then(({ tempFiles }) => { if (tempFiles[0]) this.admit(tempFiles[0].tempFilePath, false); })
      .catch((error) => { if (!String(error.errMsg).includes('cancel')) wx.showToast({ title: '没能打开照片', icon: 'none' }); });
  },

  trySample() { this.admit(photoDemo, true); },

  admit(photo, demo) {
    if (this.data.state !== 'welcome') return;
    const turn = this.turn = (this.turn || 0) + 1;
    this.setData({ photo, demo, styleIndex: 0, error: '', ...flow.describe('peeking', 0) });
    setTimeout(() => { if (this.turn === turn) this.show('recommendation'); }, flow.PEEK_MS);
  },

  nextStyle() {
    if (this.data.state !== 'recommendation') return;
    const styleIndex = (this.data.styleIndex + 1) % flow.STYLES.length;
    this.setData({ styleIndex, error: '', ...flow.describe('recommendation', styleIndex) });
  },

  async confirm() {
    if (this.data.state !== 'recommendation') return;
    const turn = this.turn;
    const { photo, demo, style } = this.data;
    this.show('walking');
    await new Promise((resolve) => setTimeout(resolve, flow.WALK_MS));
    if (turn !== this.turn) return;
    this.show('drawing');
    try {
      const [result] = await Promise.all([
        demo ? `${assets}${flow.demoResult(style.id)}` : this.renderLocal(photo, style.id),
        new Promise((resolve) => setTimeout(resolve, flow.PAINT_MS)),
      ]);
      const heldScene = await this.renderDelivery(result).catch(() => '');
      if (turn === this.turn) this.setData({ result, heldScene, error: '', ...flow.describe('delivery', this.data.styleIndex) });
    } catch {
      if (turn === this.turn) this.setData({ error: '这张照片没画成，换一张试试？', ...flow.describe('recommendation', this.data.styleIndex) });
    }
  },

  renderDelivery(result) {
    return new Promise((resolve, reject) => {
      this.createSelectorQuery().select('#painting-canvas').fields({ node: true }).exec(async ([field]) => {
        const canvas = field && field.node;
        if (!canvas) return reject(new Error('Canvas not available'));
        const load = (src) => new Promise((loaded, failed) => {
          const image = canvas.createImage();
          image.onload = () => loaded(image);
          image.onerror = failed;
          image.src = src;
        });
        try {
          const layers = await Promise.all([result, assets + 'delivery-hold.webp', assets + 'delivery-grip.png'].map(load));
          canvas.width = 480;
          canvas.height = 375;
          flow.renderHeldPainting(canvas.getContext('2d'), ...layers);
          wx.canvasToTempFilePath({ canvas, fileType: 'png', success: ({ tempFilePath }) => resolve(tempFilePath), fail: reject }, this);
        } catch (error) { reject(error); }
      });
    });
  },

  renderLocal(photo, style) {
    return new Promise((resolve, reject) => {
      this.createSelectorQuery().select('#painting-canvas').fields({ node: true }).exec(([field]) => {
        const canvas = field && field.node;
        if (!canvas) return reject(new Error('Canvas not available'));
        const image = canvas.createImage();
        image.onerror = reject;
        image.onload = () => {
          try {
            const [width, height] = flow.paintingSize(image.width, image.height);
            canvas.width = width;
            canvas.height = height;
            flow.paint(canvas.getContext('2d'), image, width, height, style);
            wx.canvasToTempFilePath({ canvas, fileType: 'png', success: ({ tempFilePath }) => resolve(tempFilePath), fail: reject }, this);
          } catch (error) { reject(error); }
        };
        image.src = photo;
      });
    });
  },

  viewResult() {
    if (this.data.result) wx.previewImage({ urls: [this.data.result] });
  },

  fitFrame({ detail: { width, height } }) {
    if (!(width > 0 && height > 0)) return;
    const frameWidth = Math.round(Math.min(500, 440 * width / height + 28));
    if (this.data.frameWidth !== frameWidth) this.setData({ frameWidth });
  },

  async save() {
    if (!this.data.result) return;
    try {
      const filePath = this.data.demo ? await this.renderLocal(this.data.result, 'original') : this.data.result;
      await wx.saveImageToPhotosAlbum({ filePath });
      wx.showToast({ title: '画作已保存' });
    } catch {
      wx.showToast({ title: '无法保存，请检查相册权限', icon: 'none' });
    }
  },
});
