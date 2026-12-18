import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const STYLES_PATH = path.join(ROOT, "data", "styles.json");
const OUT_JSON = path.join(ROOT, "tmp", "style-classification.json");
const OUT_MD = path.join(ROOT, "tmp", "style-classification.md");

const env = Object.fromEntries(
  fs
    .readFileSync(path.join(ROOT, ".env"), "utf8")
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    })
);

const PROVIDERS = ["kuaipao", "llmtoken"].map((id) => {
  const upper = id.toUpperCase();
  return {
    id,
    base: env[`IMAGE_API_${upper}_BASE_URL`],
    key: env[`IMAGE_API_${upper}_KEY`],
    model: env[`IMAGE_API_${upper}_VISION_MODEL`]
  };
});

const CHANNELS = ["人物", "宠物", "旅行", "日常", "搞怪", "其他"];
const SUBJECTS = ["人物", "宠物", "人宠", "物体场景", "不限"];
const ART_STYLES = ["手绘涂鸦", "卡通漫画", "绘本插画", "水彩油画", "复古印刷", "拼贴3D", "极简线稿", "其他"];
const OUTPUT_FORMATS = ["单张头像", "单张插画", "表情包套装", "多格绘本", "海报", "周边实物", "其他"];
const MOODS = ["治愈", "搞怪丑萌", "复古", "高级艺术", "潮流", "温馨", "其他"];

const SYSTEM_PROMPT = `你是图片风格库的分类助手。根据每个风格的标题、现有标签和生图提示词，判断它生成的是什么，输出严格 JSON。

分类维度（只能使用给定的枚举值）：
1. channel：主频道，单选，从 ${JSON.stringify(CHANNELS)} 中选一个。判断"用户为什么会选这个风格"：
   - 人物：主要生成人像、合影、证件照、人物卡通化
   - 宠物：主要生成宠物形象、宠物肖像
   - 旅行：强旅行/景点/地标/明信片/旅行海报属性
   - 日常：生活记录、随手涂鸦、杂志/手账/plog、治愈系、通用
   - 搞怪：丑萌、夸张、猎奇、幽默搞怪是核心卖点
   - 其他：电商主图、认知绘本、纯文字海报等不属于以上
   secondaryChannels：可选的副频道数组（0-2 个，枚举同 channel，不含主频道）。
2. subjects：主体，多选（1-3 个），枚举 ${JSON.stringify(SUBJECTS)}。"人宠"表示提示词明确要求同时保留人和宠物。
3. artStyles：画风大类，多选（1-3 个），枚举 ${JSON.stringify(ART_STYLES)}。
4. outputFormats：成品形态，多选（1-2 个），枚举 ${JSON.stringify(OUTPUT_FORMATS)}。
   - 单张头像：人物/宠物头像、徽章、大头
   - 表情包套装：多款表情/贴纸包/聊天贴纸
   - 多格绘本：九宫格、多页绘本、认知书
   - 海报：带排版/文字/主视觉的海报
   - 周边实物：冰箱贴、卡套、纸艺模型、实体商品效果图
   - 单张插画：普通单张成品图
5. moods：气质/情绪，多选（1-3 个），枚举 ${JSON.stringify(MOODS)}。
6. confidence：对本次分类的整体置信度，0 到 1 的小数。

要求：
- 只依据提示词和标题判断，不要编造提示词里没有的内容。
- 允许不确定，但枚举值必须合法。
- 每个输入项必须原样返回 id。
- 只输出 JSON，不要 markdown 代码块，不要额外解释。

输出格式：
{"items":[{"id":"...","channel":"...","secondaryChannels":[],"subjects":[],"artStyles":[],"outputFormats":[],"moods":[],"confidence":0.9}]}`;

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function extractJson(text) {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("No JSON object in response");
  return JSON.parse(candidate.slice(start, end + 1));
}

async function callProvider(provider, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const res = await fetch(`${provider.base}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${provider.key}` },
      body: JSON.stringify({ model: provider.model, stream: false, messages })
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${provider.id} HTTP ${res.status}: ${text.slice(0, 200)}`);
    const data = JSON.parse(text);
    return data?.choices?.[0]?.message?.content ?? "";
  } finally {
    clearTimeout(timer);
  }
}

async function classifyBatch(items) {
  const payload = items.map((s) => ({
    id: s.id,
    title: s.title || "",
    tags: Array.isArray(s.tags) ? s.tags.slice(0, 6) : [],
    prompt: String(s.prompt || "").slice(0, 1800)
  }));
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: JSON.stringify(payload) }
  ];

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (const provider of PROVIDERS) {
      try {
        const content = await callProvider(provider, messages);
        const parsed = extractJson(content);
        if (!Array.isArray(parsed?.items)) throw new Error("items missing");
        return parsed.items;
      } catch (error) {
        lastError = error;
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  }
  throw lastError || new Error("classify failed");
}

function sanitizeItem(raw, fallbackId) {
  const pickArray = (value, allowed, max) => {
    const arr = Array.isArray(value) ? value : value ? [value] : [];
    return [...new Set(arr.filter((v) => allowed.includes(v)))].slice(0, max);
  };
  const channel = CHANNELS.includes(raw?.channel) ? raw.channel : "其他";
  return {
    id: raw?.id || fallbackId,
    channel,
    secondaryChannels: pickArray(raw?.secondaryChannels, CHANNELS, 2).filter((c) => c !== channel),
    subjects: pickArray(raw?.subjects, SUBJECTS, 3),
    artStyles: pickArray(raw?.artStyles, ART_STYLES, 3),
    outputFormats: pickArray(raw?.outputFormats, OUTPUT_FORMATS, 2),
    moods: pickArray(raw?.moods, MOODS, 3),
    confidence: Number.isFinite(Number(raw?.confidence))
      ? Math.max(0, Math.min(1, Number(raw.confidence)))
      : 0
  };
}

const PARTIAL_PATH = path.join(ROOT, "tmp", "style-classification.partial.json");
const CONCURRENCY = 3;

async function main() {
  const styles = JSON.parse(fs.readFileSync(STYLES_PATH, "utf8"));
  const partial = new Map(
    fs.existsSync(PARTIAL_PATH)
      ? JSON.parse(fs.readFileSync(PARTIAL_PATH, "utf8")).map((item) => [item.id, item])
      : []
  );
  const pendingStyles = styles.filter((s) => !partial.has(s.id));
  console.log(`resume: ${styles.length - pendingStyles.length} done, ${pendingStyles.length} pending`);
  const batches = chunk(pendingStyles, 8);
  const results = [...partial.values()];
  const failures = [];
  let done = styles.length - pendingStyles.length;
  let cursor = 0;

  const worker = async () => {
    while (cursor < batches.length) {
      const batch = batches[cursor];
      cursor += 1;
      try {
        const rawItems = await classifyBatch(batch);
        const byId = new Map(rawItems.map((item) => [item.id, item]));
        for (const item of rawItems) results.push(sanitizeItem(item, ""));
        for (const style of batch) {
          if (!byId.has(style.id)) {
            const retry = await classifyBatch([style]);
            results.push(sanitizeItem({ ...retry[0], id: style.id }, style.id));
          }
        }
      } catch (error) {
        failures.push({ ids: batch.map((s) => s.id), error: error.message });
      }
      done += batch.length;
      fs.writeFileSync(PARTIAL_PATH, JSON.stringify(results));
      process.stdout.write(`\rclassified ${Math.min(done, styles.length)}/${styles.length}`);
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  process.stdout.write("\n");

  const styleById = new Map(styles.map((s) => [s.id, s]));
  const unique = new Map();
  for (const item of results) {
    if (styleById.has(item.id)) unique.set(item.id, item);
  }
  for (const [id, style] of styleById) {
    if (!unique.has(id)) {
      unique.set(id, {
        id,
        channel: "未分类",
        secondaryChannels: [],
        subjects: [],
        artStyles: [],
        outputFormats: [],
        moods: [],
        confidence: 0,
        title: style.title
      });
    }
  }

  const finalItems = styles.map((style) => {
    const item = unique.get(style.id);
    return { ...item, title: style.title, tags: style.tags || [] };
  });
  fs.writeFileSync(OUT_JSON, JSON.stringify(finalItems, null, 2));

  const countBy = (key) => {
    const map = {};
    for (const item of finalItems) {
      const values = Array.isArray(item[key]) ? item[key] : [item[key]];
      for (const value of values) map[value] = (map[value] || 0) + 1;
    }
    return Object.entries(map).sort((a, b) => b[1] - a[1]);
  };

  const lines = [];
  lines.push(`# 风格提示词自动分类结果（只读试跑）`);
  lines.push("");
  lines.push(`- 风格总数：${finalItems.length}`);
  lines.push(`- 模型：${PROVIDERS.map((p) => `${p.id}/${p.model}`).join("、")}`);
  lines.push(`- 批次失败：${failures.length}`);
  lines.push("");
  lines.push("## 分布");
  lines.push("");
  for (const [label, key] of [
    ["主频道", "channel"],
    ["副频道", "secondaryChannels"],
    ["主体", "subjects"],
    ["画风大类", "artStyles"],
    ["成品形态", "outputFormats"],
    ["气质", "moods"]
  ]) {
    lines.push(`**${label}**：${countBy(key).map(([k, v]) => `${k} ${v}`).join(" / ")}`);
    lines.push("");
  }
  const lowConfidence = finalItems.filter((i) => i.confidence < 0.6);
  lines.push(`**低置信度（<0.6）**：${lowConfidence.length} 条`);
  lines.push("");
  lines.push("## 明细（按主频道分组）");
  lines.push("");
  const order = [...CHANNELS, "未分类"];
  for (const channel of order) {
    const group = finalItems.filter((i) => i.channel === channel);
    if (!group.length) continue;
    lines.push(`### ${channel}（${group.length}）`);
    lines.push("");
    lines.push("| 风格 | 副频道 | 主体 | 画风 | 形态 | 气质 | 置信度 |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const item of group) {
      lines.push(
        `| ${item.title || item.id} | ${item.secondaryChannels.join("、")} | ${item.subjects.join("、")} | ${item.artStyles.join("、")} | ${item.outputFormats.join("、")} | ${item.moods.join("、")} | ${item.confidence} |`
      );
    }
    lines.push("");
  }
  if (failures.length) {
    lines.push("## 失败批次");
    lines.push("");
    for (const f of failures) lines.push(`- ${f.ids.join(", ")}：${f.error}`);
  }
  fs.writeFileSync(OUT_MD, lines.join("\n"));
  console.log("done. failures:", failures.length);
  console.log(failures.slice(0, 5));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
