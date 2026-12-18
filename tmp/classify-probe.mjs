import fs from "node:fs";

const env = Object.fromEntries(
  fs
    .readFileSync(".env", "utf8")
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    })
);

for (const id of ["llmtoken", "uuapi", "kuaipao"]) {
  const upper = id.toUpperCase();
  const base = env[`IMAGE_API_${upper}_BASE_URL`];
  const key = env[`IMAGE_API_${upper}_KEY`];
  const model = env[`IMAGE_API_${upper}_VISION_MODEL`];
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [{ role: "user", content: '回复JSON：{"ok":true}' }]
      })
    });
    clearTimeout(timer);
    const text = await res.text();
    console.log(id, model, res.status, `${Date.now() - started}ms`, text.slice(0, 300));
  } catch (error) {
    console.log(id, model, "ERR", `${Date.now() - started}ms`, error.message);
  }
}
