import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const i = a.indexOf('=');
    return i > 0 ? [a.slice(0, i).replace(/^--/, ''), a.slice(i + 1)] : [a.replace(/^--/, ''), 'true'];
  })
);

const root = process.cwd();
const envText = fs.readFileSync(path.join(root, '.env'), 'utf8');
const env = (name) => {
  const m = envText.match(new RegExp(`^${name}=(.*)$`, 'm'));
  return m ? m[1].trim().replace(/^"(.*)"$/, '$1') : '';
};

const base = 'http://127.0.0.1:3000';
const loginRes = await fetch(`${base}/api/admin/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: env('ADMIN_USERNAME'), password: env('ADMIN_PASSWORD') })
});
if (!loginRes.ok) throw new Error(`login failed ${loginRes.status}`);
const cookie = (loginRes.headers.getSetCookie?.() || [loginRes.headers.get('set-cookie')])
  .filter(Boolean)
  .map((c) => c.split(';')[0])
  .join('; ');

const prompt = fs.readFileSync(path.resolve(args.promptFile || 'tmp/style-iter/prompt.txt'), 'utf8').trim();
if (!prompt) throw new Error('empty prompt');

const form = new FormData();
form.append('prompt', prompt);
form.append('size', args.size || '1024x1536');
form.append('quality', args.quality || 'high');
form.append('output_format', 'png');
if (args.ref) {
  const buf = fs.readFileSync(path.resolve(args.ref));
  form.append('reference', new Blob([buf], { type: 'image/jpeg' }), path.basename(args.ref));
}

const started = Date.now();
const res = await fetch(`${base}/api/generate-image`, { method: 'POST', headers: { cookie }, body: form });
const payload = await res.json();
if (!res.ok) throw new Error(`generate failed ${res.status}: ${payload.message || JSON.stringify(payload)}`);

let outPath = path.resolve(args.out || `tmp/style-iter/rounds/out-${Date.now()}.png`);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
if (payload.imageDataUrl) {
  const b64 = payload.imageDataUrl.replace(/^data:[^;]+;base64,/, '');
  fs.writeFileSync(outPath, Buffer.from(b64, 'base64'));
} else if (payload.imageUrl) {
  const imgRes = await fetch(payload.imageUrl);
  fs.writeFileSync(outPath, Buffer.from(await imgRes.arrayBuffer()));
} else {
  throw new Error('no image in response');
}
console.log(JSON.stringify({
  ok: true,
  provider: payload.provider?.id,
  mode: payload.mode,
  seconds: Math.round((Date.now() - started) / 1000),
  out: outPath
}, null, 2));
