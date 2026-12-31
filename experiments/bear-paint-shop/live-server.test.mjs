import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inRandomPool } from './draw-pool.mjs';

test('live routes pick up weight changes without restart and reuse the original photo', async (t) => {
  const sample = await readFile(new URL('./miniprogram/assets/photo.webp', import.meta.url));
  const catalogDir = await mkdtemp(join(tmpdir(), 'bear-shop-catalog-'));
  const stylesPath = join(catalogDir, 'styles.json');
  const publicationsPath = join(catalogDir, 'style-publications.json');
  await copyFile(new URL('../../data/styles.json', import.meta.url), stylesPath);
  await copyFile(new URL('../../data/style-publications.json', import.meta.url), publicationsPath);
  t.after(async () => {
    await Promise.all([unlink(stylesPath), unlink(publicationsPath)]);
    await rmdir(catalogDir);
  });
  const catalog = JSON.parse(await readFile(stylesPath, 'utf8'));
  const poolIds = catalog.filter(inRandomPool).map(({ id }) => id);
  Object.assign(process.env, {
    BEAR_SHOP_PORT: '0', BEAR_SHOP_IMAGE_PROVIDER: 'bear_test', BEAR_SHOP_CATALOG_DIR: catalogDir,
    IMAGE_API_PROVIDERS: 'bear_test', IMAGE_API_BEAR_TEST_MODEL: 'gpt-image-2.6',
    IMAGE_API_BEAR_TEST_BASE_URL: 'https://bear-style-test.invalid/v1', IMAGE_API_BEAR_TEST_KEY: 'test-only',
  });
  const localFetch = globalThis.fetch;
  const edits = [];
  let failNext = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://bear-style-test.invalid/v1/images/edits');
    const [photo] = options.body.getAll('image');
    assert.equal(photo.name, 'customer.jpg');
    assert.equal(options.body.get('model'), 'gpt-image-2.6');
    edits.push(Buffer.from(await photo.arrayBuffer()));
    if (failNext) {
      failNext = false;
      return new Response(null, { status: 503 });
    }
    return Response.json({ data: [{ b64_json: sample.toString('base64') }] });
  });
  const { server } = await import('./live-server.mjs');
  if (!server.listening) await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const root = `http://127.0.0.1:${server.address().port}`;
  const api = (path, options) => localFetch(`${root}/api/shop/${path}`, options && {
    ...options, headers: { Origin: root, ...options.headers },
  });
  const upload = new FormData();
  upload.set('photo', new Blob([sample], { type: 'image/webp' }), 'cat.webp');
  const status = await api('status').then((r) => r.json());
  assert.equal(status.painter, 'gpt-image-2.6');
  assert.equal(status.pool, poolIds.length);
  const { items } = await api('styles').then((r) => r.json());
  assert.equal(items.length, status.styles);
  assert(items.length > status.pool);
  assert.deepEqual(items.filter((item) => item.inRandomPool).map(({ id }) => id), poolIds);
  const [manual, promoted] = items.filter((item) => !item.inRandomPool);
  assert(manual && promoted);
  const received = await api('photo', { method: 'POST', body: upload });
  assert.equal(received.status, 201);
  const { ticket } = await received.json();
  const paint = (styleId) => api('paint', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket, styleId }),
  });
  const finish = async (request) => {
    const response = await request;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    const id = decodeURIComponent(response.headers.get('X-Bear-Style-Id'));
    assert.equal(decodeURIComponent(response.headers.get('X-Bear-Style-Name')), items.find((item) => item.id === id).name);
    assert.equal(Buffer.from(await response.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
    return id;
  };
  const rejected = await paint('not-in-draw-card-catalog');
  assert.equal(rejected.status, 400);
  await rejected.body.cancel();
  assert.equal(edits.length, 0);
  failNext = true;
  const failed = await paint();
  assert.equal(failed.status, 502);
  await failed.body.cancel();
  const drawn = [];
  for (let i = 0; i < status.pool; i++) drawn.push(await finish(paint()));
  assert.deepEqual(new Set(drawn), new Set(poolIds));
  assert.notEqual(await finish(paint()), drawn.at(-1));
  assert.equal(await finish(paint(manual.id)), manual.id);

  // Push every old candidate down to the threshold and move one different
  // style above it. The next draw on the same ticket must use the new pool.
  const updatePool = (weight) => writeFile(stylesPath, JSON.stringify(catalog.map((style) =>
    style.id === promoted.id ? { ...style, drawCardWeight: weight }
      : poolIds.includes(style.id) ? { ...style, drawCardWeight: 100 } : style)));
  await updatePool(101);
  assert.equal(await finish(paint()), promoted.id);
  const { items: updated } = await api('styles').then((r) => r.json());
  assert.deepEqual(updated.filter((item) => item.inRandomPool).map(({ id }) => id), [promoted.id]);
  const beforeUnavailable = edits.length;
  const noDifferent = await paint();
  assert.equal(noDifferent.status, 409);
  await noDifferent.json();
  await updatePool(100);
  assert.equal((await api('status').then((r) => r.json())).pool, 0);
  const emptyPool = await paint();
  assert.equal(emptyPool.status, 409);
  await emptyPool.json();
  assert.equal(edits.length, beforeUnavailable);
  assert.equal(await finish(paint(manual.id)), manual.id);
  assert(edits.every((bytes) => bytes.equals(edits[0])));
  assert.equal((await api('status').then((r) => r.json())).busy, false);
  assert.equal((await api(`session/${ticket}`, { method: 'DELETE' })).status, 204);
  const expired = await paint();
  assert.equal(expired.status, 410);
  await expired.body.cancel();
});
