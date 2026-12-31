// Recognize the medium in titles, rather than in a long prompt that may list
// unwanted styles in its negative instructions.
const media = [
  ['水彩', /水彩/], ['水粉', /水粉|丙烯|干刷|蛋彩/], ['蜡笔', /蜡笔|粉蜡|油画棒|彩铅|色铅/],
  ['油画', /油画|印象派|厚涂|莫奈|梵高/], ['速写线描', /速写|素描|炭笔|线稿|线描|简笔|钢笔|马克笔|圆珠笔/],
  ['水墨', /水墨|墨色|水晕|墨绘|泼墨/], ['印刷版画', /版画|木刻|丝网|套色|印刷|印章|橡皮章|图章|浮世绘/],
  ['纸艺拼贴', /剪纸|纸雕|纸艺|纸片|拼贴|剪贴|折纸|手账/], ['像素', /像素|点阵|8[\s-]*bit|16[\s-]*bit/i],
  ['立体手作', /黏土|粘土|泥塑|毛毡|刺绣|钩织|陶瓷|积木|玩偶|乐高/], ['三维卡通', /3d|立体卡通|低多边形|皮克斯/i],
  ['漫画', /漫画|漫像|波普|网点|涂鸦|动漫/], ['绘本插画', /绘本|平涂|手绘|插画|童话/],
  ['摄影胶片', /胶片|拍立得|宝丽来|摄影|写真|逆光|电影|过曝/], ['平面设计', /海报|牌面|贺卡|广告|封面|图标|徽章/],
];
const compact = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const subjectTypes = new Set(['person', 'pet', 'mixed', 'other', 'unknown']);
export const photoCues = ['close', 'group', 'scene', 'detail', 'soft', 'warm', 'contrast', 'action', 'clean', 'food', 'travel', 'night'];
export const moodLabels = { auto: '没有指定', cute: '可爱一点', cool: '酷一点', funny: '搞怪一点', gentle: '温柔一点' };
export const maxRequirements = 160;
const shortlistSize = 16;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

const moodSignals = {
  cute: /可爱|萌|圆润|童趣|童话|玩偶|毛绒|绒感|Q\s*版|chibi|kawaii|cute/i,
  cool: /酷|硬朗|锐利|霓虹|高反差|高对比|强对比|街头|潮流|赛璐璐|GTA|noir|neon/i,
  funny: /搞怪|搞笑|荒诞|夸张|诙谐|滑稽|幽默|潦草|怪趣|戏谑|caricature|whimsical/i,
  gentle: /温柔|柔和|温润|温暖|松弛|治愈|浅色|淡彩|低饱和|奶油|柔光|水彩|gentle|muted/i,
};
const directMood = { cute: /可爱|萌|Q\s*版/i, cool: /酷|硬朗|前卫|街头|霓虹/, funny: /搞怪|搞笑|滑稽|戏谑|怪趣|诙谐/, gentle: /温柔|温润|柔和|治愈|暖色|淡彩/ };
const faithful = /严格(?:保留|保持)|严保|准确保留|完全不变|保持同一|原图布局|原照构图|原始构图|原始姿势|原场景不变|只修改.*调色|photo-only|faithful/i;
const bold = /大幅|彻底重构|超现实|夸张|场景替换|更换背景|重构成|重新设计|拼贴|立体纸雕|caricature|surreal/i;
const themed = /圣诞|新年|春节|财神|发财|麻将|万圣|生日|军装|塔罗|姜饼人|绵羊大游行|年画|祝福小卡|贺卡|换装|头套|围巾|贝雷帽|仰望繁星/;
// Occasion-specific entries need a positive request, not just matching colors or subject type.
const specialUsage = [/百日|满月|月龄|百天/, /生日|庆生|周岁/, /圣诞|姜饼人/, /春节|贺岁|新年|拜年|财神|年画/, /万圣/, /塔罗|占卜/, /婚纱|婚礼/];
const solo = /单人|单个头像|单只宠物|单人头像|仅.{0,4}一.{0,3}(人|宠物)/;
const humanOnly = /^(?:把|将|以|根据)?[^。\n]{0,15}(?:人物|人像|真人|自拍)[^。\n]{0,45}(?:五官|发型|穿搭|脸型|服饰|人像|肖像|立绘)|人物插画|人像摄影|人像肖像/;

const cueMedia = {
  close: ['蜡笔', '水彩', '油画', '速写线描', '立体手作'],
  group: ['绘本插画', '印刷版画', '纸艺拼贴', '摄影胶片'],
  scene: ['水墨', '水彩', '摄影胶片', '印刷版画', '绘本插画'],
  detail: ['速写线描', '油画', '水彩', '摄影胶片'],
  soft: ['水彩', '水粉', '油画', '绘本插画'],
  warm: ['蜡笔', '水粉', '绘本插画', '立体手作', '摄影胶片'],
  contrast: ['漫画', '印刷版画', '像素', '速写线描'],
  action: ['漫画', '像素', '印刷版画', '绘本插画'],
  clean: ['纸艺拼贴', '像素', '立体手作', '速写线描'],
  food: ['摄影胶片', '绘本插画', '水彩'],
  travel: ['摄影胶片', '印刷版画', '速写线描'],
  night: ['摄影胶片', '漫画', '像素', '油画'],
};
const moodMedia = {
  cute: ['立体手作', '三维卡通', '蜡笔', '绘本插画', '纸艺拼贴'],
  cool: ['漫画', '印刷版画', '像素', '平面设计', '摄影胶片'],
  funny: ['漫画', '立体手作', '纸艺拼贴', '速写线描'],
  gentle: ['水彩', '水粉', '蜡笔', '绘本插画', '油画', '水墨'],
};
export function mediumOf(title) {
  if (/剧照|实拍电影|实景摄影/.test(title)) return '摄影胶片';
  return media.find(([, pattern]) => pattern.test(title))?.[0] || '';
}

function mediumFromPrompt(opening) {
  if (/实拍电影|实景摄影|写实胶片照|实拍摄影/.test(opening)) return '摄影胶片';
  return media.map(([name, pattern]) => [name, opening.search(pattern)])
    .filter(([, position]) => position >= 0).sort((a, b) => a[1] - b[1])[0]?.[0] || '其他';
}

export function buildCatalog(styles) {
  return [...styles.values()].map((style) => {
    const tags = (Array.isArray(style.tags) ? style.tags : []).filter((tag) => tag !== '新风格').slice(0, 5);
    const titleTags = [style.title, ...tags].join(' ');
    // Avoid treating a prompt's negative examples as style keywords.
    const opening = style.prompt?.slice(0, 520).split(/[。；，\n]/)
      .filter((part) => !/^(?:\s*[-*]*\s*)?(?:禁止|避免|不要|不用|不画|不改变|严禁|negative|avoid\b|no\b)/i.test(part)).join(' ') || '';
    return {
      id: style.id,
      title: style.title,
      subjectType: ['person', 'pet'].includes(style.subjectType) ? style.subjectType : 'both',
      medium: mediumOf(style.title) || mediumFromPrompt(opening),
      tags,
      titleTags,
      opening,
      faithful: faithful.test(opening),
      bold: bold.test(titleTags) || bold.test(opening),
      theme: themed.test(titleTags) || themed.test(opening),
      occasions: specialUsage.filter((pattern) => pattern.test(`${titleTags} ${opening.slice(0, 180)}`)),
      solo: solo.test(`${titleTags} ${opening}`),
      humanOnly: humanOnly.test(style.title) || humanOnly.test(opening),
    };
  });
}

export function readPhoto(parsed) {
  const observation = compact(parsed?.observation, 145);
  if (!observation) return null;
  const subject = subjectTypes.has(parsed.subject) ? parsed.subject : 'unknown';
  const cues = photoCues.filter((cue) => Array.isArray(parsed.cues) && parsed.cues.includes(cue));
  return { observation, subject, cues, focus: compact(parsed.focus, 34) };
}

// Recognize simple “want X” retrieval hints without promoting words in e.g. “不要水彩”.
const negation = /不要|不用|别|避免|不想|不加|不需要|拒绝|去掉|去除|无(?:文字|字|水印|边框)/;
function requestHints(requirements) {
  const positive = requirements.split(/[，。；！？,;\n]/).map((part) => part.split(negation, 1)[0]).join(' ');
  const terms = [...new Set([...segmenter.segment(positive)].map(({ segment, isWordLike }) => isWordLike ? segment.trim() : '')
    .filter((word) => word.length >= 2 && !/^(?:想要|希望|不要|保留|保持|原图|照片|原照|可以|最好|画风|需要|特别|要求|生成|变成|帮我|不要太)$/.test(word)))].slice(0, 18);
  return {
    positive, terms,
    faithful: /保留|保持|像原(?:照|图)|别改|不改|不要改变/.test(requirements),
    bold: /大胆|发挥|可以换|夸张|大改|天马行空/.test(positive),
  };
}

function scoreStyle(style, photo, mood, note) {
  const { titleTags, opening, medium } = style;
  let score = style.subjectType === photo.subject ? 2 : 0;
  for (const cue of photo.cues) if (cueMedia[cue].includes(medium)) score += 1.6;
  if (mood !== 'auto') {
    const signal = moodSignals[mood];
    if (signal.test(titleTags)) score += directMood[mood].test(titleTags) ? 10 : 8;
    else if (signal.test(opening)) score += 4;
    const affinity = moodMedia[mood].indexOf(medium);
    if (affinity >= 0) score += 3 - affinity * .3;
    if (mood === 'gentle' && /荒诞|疯狂|搞怪|硬朗|高饱和撞色|怪趣|惊悚/.test(titleTags)) score -= 7;
  }
  if (note.faithful) score += (style.faithful ? 5 : 0) - (style.bold && !style.faithful ? 4 : 0);
  if (note.bold) score += (style.bold ? 5 : 0) - (style.faithful && !style.bold ? 2 : 0);
  if (!note.faithful && !note.bold && style.bold && !style.faithful) score -= 1;
  if (medium === '其他') score -= 1;
  if (style.occasions.length) score += 13; // These already passed explicit-use filtering.
  else if (style.theme) score -= note.faithful ? 12 : note.bold ? 5 : 9;
  for (const term of note.terms) {
    if (titleTags.includes(term) || medium.includes(term)) score += 5;
    else if (opening.includes(term)) score += 1;
  }
  if (note.positive.includes(style.title) && style.title.length >= 2) score += 18;
  if (/美食|食物|食品/.test(titleTags) && photo.cues.includes('food')) score += 5;
  if (/旅行|城市地标/.test(titleTags)) score += photo.cues.includes('travel') ? 5 : -6;
  if (photo.cues.includes('night') && /夜景|霓虹|王家卫/.test(titleTags)) score += 4;
  return score;
}

export function shortlistStyles(photo, catalog, mood, requirements = '') {
  const note = requestHints(requirements);
  const candidates = catalog.filter((style) => {
    if (style.subjectType !== 'both' && style.subjectType !== photo.subject) return false;
    if (style.subjectType === 'both' && style.humanOnly && !['person', 'mixed'].includes(photo.subject)) return false;
    if (style.occasions.some((occasion) => !occasion.test(note.positive))) return false;
    if (/美食|食物|食品/.test(style.title) && !photo.cues.includes('food')) return false;
    return !(style.solo && (photo.subject === 'mixed' || photo.cues.includes('group')));
  }).map((style) => ({ style, score: scoreStyle(style, photo, mood, note) }))
    .sort((a, b) => b.score - a.score).map(({ style }) => style);
  const shortlist = new Set();
  const mediaCount = new Map();
  function take(limit, perMedium) {
    for (const style of candidates) {
      if (shortlist.size >= limit) break;
      const count = mediaCount.get(style.medium) || 0;
      if (shortlist.has(style) || count >= perMedium) continue;
      shortlist.add(style);
      mediaCount.set(style.medium, count + 1);
    }
  }
  take(8, 2); // Keep the strongest matches, then give the model different media to compare.
  take(shortlistSize, 1);
  take(shortlistSize, 3);
  return [...shortlist];
}

export function styleCards(shortlist) {
  return shortlist.map((style, index) => [index + 1, style.title, style.medium, style.subjectType,
    compact(style.tags.join('、'), 35), compact(style.opening, 96)]);
}

function formatRecommendation(style, reason) {
  const { id, title: name, medium } = style;
  return { id, name, medium, reason, sample: `/api/shop/sample/${encodeURIComponent(id)}` };
}

export function parseRecommendationReply(content) {
  const text = (typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('') : '').slice(0, 12_000).trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const wrapped = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/)?.[0];
  for (const candidate of new Set([text, fenced, wrapped])) {
    if (!candidate) continue;
    try {
      const value = JSON.parse(candidate);
      if (Array.isArray(value) || Array.isArray(value?.picks)) return value;
    } catch { /* The model may have wrapped its reply. */ }
  }
  return null;
}

export function modelRecommendations(parsed, shortlist) {
  const picks = Array.isArray(parsed) ? parsed : parsed?.picks;
  if (!Array.isArray(picks)) return [];
  const used = new Set();
  const ranked = [];
  for (const pick of picks) {
    const code = typeof pick === 'object' ? pick?.n : pick;
    const number = typeof code === 'string' && /^\d{1,2}$/.test(code.trim()) ? Number(code) : code;
    const style = Number.isInteger(number) ? shortlist[number - 1] : null;
    if (!style || used.has(style.medium)) continue;
    used.add(style.medium);
    const reason = compact(pick?.reason, 110) || `可以先看看「${style.title}」的样画。`;
    ranked.push(formatRecommendation(style, reason));
    if (ranked.length === 3) break;
  }
  return ranked;
}

export function quickRecommendations(shortlist) {
  const seen = new Set();
  const ranked = [];
  for (const style of shortlist) {
    if (seen.has(style.medium)) continue;
    seen.add(style.medium);
    ranked.push(formatRecommendation(style, `这是店里「${style.title}」的样画；真画时也会带上你的要求。`));
    if (ranked.length === 3) break;
  }
  return ranked;
}
