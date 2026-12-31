import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { inRandomPool, participates, randomStyle, recordPainting } from './draw-pool.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const here = fileURLToPath(new URL('./', import.meta.url));
process.loadEnvFile(resolve(root, '.env'));
const port = Number(process.env.BEAR_SHOP_PORT || 39171);
const publicRoot = resolve(root, 'public');
const catalogDir = resolve(root, process.env.BEAR_SHOP_CATALOG_DIR || 'data');
const stylesPath = resolve(catalogDir, 'styles.json');
const publicationsPath = resolve(catalogDir, 'style-publications.json');
const maxUpload = 10 * 1024 * 1024;
const lifetime = 30 * 60_000;
const paintTimeout = 5 * 60_000;
const connectionErrors = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);
const sessions = new Map();
let activeUploads = 0;
let activePaint = false;

const model = 'gpt-image-2.6';
const imageIds = (process.env.IMAGE_API_PROVIDERS || '').split(',').map((id) => id.trim()).filter(Boolean);
function prefixFor(id) { return `IMAGE_API_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`; }
if (!imageIds.some((id) => process.env[prefixFor(id) + 'MODEL'] === model)) throw new Error(`The project has no configured ${model} provider.`);
const imageProvider = process.env.BEAR_SHOP_IMAGE_PROVIDER || 'llmtoken';
const providerPrefix = prefixFor(imageProvider);
const base = process.env[providerPrefix + 'BASE_URL']?.replace(/\/+$/, '');
const token = process.env[providerPrefix + 'KEY'];
if (!base || !token || new URL(base).protocol !== 'https:') throw new Error(`Provider configuration unavailable: ${imageProvider}`);

async function localStyleImage(url) {
  if (typeof url !== 'string' || !/^\/(?:style-previews|style-publications)\//.test(url)) return null;
  const file = resolve(publicRoot, `.${url.split(/[?#]/, 1)[0]}`);
  if (!file.startsWith(publicRoot + sep) || !/^\.(?:jpe?g|png|webp)$/i.test(extname(file))) return null;
  return (await stat(file).catch(() => null))?.isFile() ? file : null;
}

function missingPublication(fallback) {
  return (error) => {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  };
}

async function loadStyleCatalog() {
  const [stylesJson, publicationJson] = await Promise.all([
    readFile(stylesPath, 'utf8'),
    readFile(publicationsPath, 'utf8').catch(missingPublication('[]')),
  ]);
  const publicationCovers = Map.groupBy(JSON.parse(publicationJson), ({ styleId }) => styleId);
  const styles = new Map(await Promise.all(JSON.parse(stylesJson).filter(participates).map(async (style) => {
    let cover = await localStyleImage(style.image);
    for (const { effectImageUrl } of publicationCovers.get(style.id) || []) {
      if (cover) break;
      cover = await localStyleImage(effectImageUrl);
    }
    return [style.id, { ...style, cover }];
  })));
  return { styles, pool: [...styles.values()].filter(inRandomPool) };
}

let cachedCatalog;
async function styleCatalog() {
  const stats = await Promise.all([
    stat(stylesPath, { bigint: true }),
    stat(publicationsPath, { bigint: true }).catch(missingPublication(null)),
  ]);
  const version = stats.map((file) => file ? `${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}` : '-').join('|');
  if (cachedCatalog?.version === version) return cachedCatalog.result;
  const entry = { version, result: loadStyleCatalog() };
  cachedCatalog = entry;
  try {
    return await entry.result;
  } catch (error) {
    if (cachedCatalog === entry) cachedCatalog = undefined;
    throw error;
  }
}

class ShopError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function cleanUpload(file) {
  if (!file?.length) throw new ShopError(400, '请先交给小熊一张照片。');
  try {
    const img = sharp(file, { limitInputPixels: 45_000_000 });
    const meta = await img.metadata();
    if (!['jpeg', 'png', 'webp', 'heif'].includes(meta.format) || meta.pages > 1) throw new Error('format');
    return await img.rotate().resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' }).jpeg({ quality: 90, mozjpeg: true }).toBuffer();
  } catch {
    throw new ShopError(400, '读不出这张照片，试试 JPG、PNG 或 WebP。');
  }
}

async function editRequest(body, signal) {
  let response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await fetch(base + '/images/edits', {
        method: 'POST', signal, redirect: 'error', headers: { Authorization: `Bearer ${token}` }, body,
      });
      break;
    } catch (error) {
      const code = error.cause?.code;
      console.warn(`[bear-shop] image edit: ${error.name} ${code || ''}`.trim());
      // Only retry pre-connection failures. A request that reached the image
      // provider may still be billable even if the local connection drops.
      if (!connectionErrors.has(code)) throw error;
      if (attempt === 0 && !signal.aborted) continue;
      throw new ShopError(503, '连接转绘服务超时，可以手动重试。');
    }
  }
  if (!response.ok) {
    await response.body?.cancel();
    console.warn(`[bear-shop] image edit: upstream HTTP ${response.status}`);
    throw new ShopError(502, '转绘服务暂时不可用，请稍后重试。');
  }
  return response.json();
}

async function makePainting(photo, style) {
  const meta = await sharp(photo).metadata();
  const aspect = (meta.width || 1) / (meta.height || 1);
  const size = aspect > 1.15 ? '1536x1024' : aspect < .87 ? '1024x1536' : '1024x1024';
  const data = new FormData();
  const references = [];
  if (style.useStyleImageAsReference) {
    for (const url of (style.styleReferenceImages || []).slice(0, 9)) {
      const file = await localStyleImage(url);
      if (file) references.push(file);
    }
    if (!references.length && style.cover) references.push(style.cover);
  }
  const prompt = `${style.prompt}\n\n以此处的图号为准：图1 是客户原照片，是主体、身份和内容的唯一依据。保留可见的主体数量、可识别特征与互动关系，按所选画风重绘。不要将照片套成与其内容无关的主体。${references.length ? '图2 及之后只提供画风参考，不要把其中的人物、宠物、标识或文字带到结果里。' : ''}`;
  for (const [key, value] of Object.entries({ model, prompt, size, quality: 'medium', n: '1', output_format: 'png' })) data.set(key, value);
  data.append('image', new Blob([photo], { type: 'image/jpeg' }), 'customer.jpg');
  for (const [index, file] of references.entries()) {
    const bytes = await sharp(file).rotate().resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 87 }).toBuffer();
    data.append('image', new Blob([bytes], { type: 'image/jpeg' }), `style-${index + 1}.jpg`);
  }
  const signal = AbortSignal.timeout(paintTimeout);
  const payload = await editRequest(data, signal);
  const item = payload?.data?.[0];
  let bytes;
  if (item?.b64_json) {
    if (item.b64_json.length > 34_000_000) throw new ShopError(502, '返回的画作文件太大。');
    bytes = Buffer.from(item.b64_json, 'base64');
  } else if (item?.url) {
    const url = new URL(item.url);
    if (url.protocol !== 'https:' || url.username || url.password) throw new ShopError(502, '画作下载地址不可用。');
    const result = await fetch(url, { signal, redirect: 'error' });
    if (!result.ok || !result.body) throw new ShopError(502, '画好了，但画作暂时下载不到。');
    const chunks = [];
    let length = 0;
    for await (const chunk of result.body) {
      length += chunk.length;
      if (length > 25_000_000) throw new ShopError(502, '返回的画作文件太大。');
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks, length);
  }
  if (!bytes?.length) throw new ShopError(502, '转绘服务没有返回画作。');
  return sharp(bytes, { limitInputPixels: 12_000_000 }).png().toBuffer();
}

function expire() {
  for (const [id, session] of sessions) if (session.expires <= Date.now() && !session.painting) sessions.delete(id);
}
setInterval(expire, 60_000).unref();

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  const port = req.socket.localPort;
  const host = req.get('host');
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return res.sendStatus(403);
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  if (!['GET', 'HEAD'].includes(req.method) && req.get('origin') !== `http://${host}`) return res.sendStatus(403);
  next();
});
app.get(['/', '/preview.html'], (_req, res) => res.sendFile(resolve(here, 'preview.html')));
for (const file of ['preview.css', 'preview.js', 'preview-demo-assets.js', 'miniprogram/flow.js']) {
  app.get(`/${file}`, (_req, res) => res.sendFile(resolve(here, file)));
}
app.use('/miniprogram/assets', express.static(resolve(here, 'miniprogram/assets'), { index: false, redirect: false }));
app.get('/api/shop/sample/:id', async (req, res) => {
  const { styles } = await styleCatalog();
  const cover = styles.get(req.params.id)?.cover;
  if (!cover) return res.sendStatus(404);
  res.sendFile(cover);
});
app.get('/api/shop/status', async (_req, res) => {
  const { styles, pool } = await styleCatalog();
  res.json({ painter: model, styles: styles.size, pool: pool.length, busy: !!(activeUploads || activePaint) });
});
app.get('/api/shop/styles', async (_req, res) => {
  const { styles } = await styleCatalog();
  res.json({ items: [...styles.values()].map((style) => ({
    id: style.id, name: style.title, subject: ['person', 'pet'].includes(style.subjectType) ? style.subjectType : 'both',
    sample: style.cover ? `/api/shop/sample/${encodeURIComponent(style.id)}` : '',
    inRandomPool: inRandomPool(style),
    tags: Array.isArray(style.tags) ? style.tags.filter((tag) => typeof tag === 'string' && tag !== '新风格') : [],
  })) });
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxUpload, files: 1, fields: 1, fieldSize: 32 } });
app.post('/api/shop/photo', upload.single('photo'), async (req, res) => {
  expire();
  if (activeUploads >= 2 || sessions.size + activeUploads >= 12) throw new ShopError(429, '小熊手头订单有点多，稍等一下再试。');
  activeUploads++;
  try {
    const sample = req.body?.sample === 'cat' && !req.file;
    const original = req.file?.buffer || (sample ? await readFile(resolve(here, 'miniprogram/assets/photo.webp')) : null);
    const photo = await cleanUpload(original);
    if (res.destroyed) return;
    const ticket = randomUUID();
    sessions.set(ticket, { photo, lastStyle: '', usedStyles: new Set(), expires: Date.now() + lifetime });
    res.status(201).json({ ticket });
  } finally { activeUploads--; }
});

app.post('/api/shop/paint', express.json({ limit: '2kb' }), async (req, res) => {
  const { ticket, styleId } = req.body || {};
  expire();
  const session = sessions.get(ticket);
  if (!session) throw new ShopError(410, '照片已从暂存区清除，请重新交给小熊。');
  if (activePaint || session.painting) throw new ShopError(429, '小熊正在画上一张，稍后再试。');
  activePaint = session.painting = true;
  try {
    const { styles, pool } = await styleCatalog();
    if (styleId === undefined && !pool.length) throw new ShopError(409, '随机池里暂时没有抽卡权重大于 100 的画风。');
    const selection = styleId === undefined ? randomStyle(pool, session) : { style: styles.get(styleId) };
    if (!selection) throw new ShopError(409, '随机池里暂时没有另一款画风，可以点「我自己选」。');
    const style = selection.style;
    if (!style) throw new ShopError(400, '这款画风没有参与抽卡，请选一个店里的画风。');
    console.log(`[bear-shop] Real edit started (${style.id}, ${model}).`);
    const image = await makePainting(session.photo, style);
    recordPainting(session, style.id, selection.newCycle);
    session.expires = Date.now() + lifetime;
    console.log(`[bear-shop] Real edit finished (${image.length} bytes).`);
    res.set('X-Bear-Style-Id', encodeURIComponent(style.id)).set('X-Bear-Style-Name', encodeURIComponent(style.title)).type('png').send(image);
  } finally { activePaint = session.painting = false; }
});

app.delete('/api/shop/session/:ticket', (req, res) => {
  sessions.delete(req.params.ticket);
  res.sendStatus(204);
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof multer.MulterError) return res.status(400).json({ message: '一次只交一张照片，大小不要超过 10 MB。' });
  if (error instanceof ShopError) return res.status(error.status).json({ message: error.message });
  if (error.name === 'TimeoutError') return res.status(504).json({ message: '这张画等得有点久，转绘超时了。可以手动重试。' });
  console.warn(`[bear-shop] ${req.path}: ${error.name || 'Error'}`);
  res.status(502).json({ message: '画店暂时没有连上服务，请稍后重试。' });
});

const initialCatalog = await styleCatalog();
export const server = app.listen(port, '127.0.0.1', () => {
  console.log(`[bear-shop] http://127.0.0.1:${server.address().port}/ · ${initialCatalog.pool.length} random / ${initialCatalog.styles.size} draw-card styles · ${model}`);
});
