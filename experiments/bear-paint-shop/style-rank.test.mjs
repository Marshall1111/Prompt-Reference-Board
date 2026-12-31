import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCatalog, mediumOf, modelRecommendations, parseRecommendationReply, quickRecommendations, readPhoto, shortlistStyles, styleCards } from './style-rank.mjs';

const styles = [
  ['猫咪暖色蜡笔', 'pet', '温暖的蜡笔笔触，严格保留原照构图。'],
  ['复古蜡笔', 'both', '严格保持原图布局。'],
  ['温柔水彩', 'both', '保持原照构图，用透明水彩。'],
  ['可爱的黏土玩偶', 'both', '圆润的手作质感，准确保留主体。'],
  ['冷色街头漫画', 'both', '硬朗，保持原始构图。'],
  ['超现实搞怪剪纸', 'both', '夸张变形，彻底重构场景。'],
  ['荒诞可爱比例', 'both', '重构成彩墨线描和剪纸，再用局部透明水彩。'],
  ['单人油画', 'person', '单个头像。'],
  ['国风水墨', 'both', '景物的位置和大小保持同一，温和墨色。'],
  ['童话剧照', 'both', '实拍电影剧照，严禁插画、绘本。'],
  ['百日冰箱贴', 'person', '为宝宝画成百日纪念手绘插画。'],
  ['复古美食摄影', 'both', '为餐厅画一张食物静物。'],
];
const catalog = buildCatalog(new Map(styles.map(([title, subjectType, prompt], i) => [`style_${i}`, {
  id: `style_${i}`, title, subjectType, prompt, tags: ['新风格'],
}])));
const pet = readPhoto({ subject: 'pet', observation: '猫在窗台上', focus: '橘猫的侧脸', cues: ['close', 'warm', 'soft'] });

test('classifies the real medium and prefers the stated approach over incidental materials', () => {
  assert.equal(mediumOf('暖色油画棒'), '蜡笔');
  assert.equal(catalog[6].medium, '速写线描');
  assert.equal(catalog[9].medium, '摄影胶片');
});

test('parses only known photo cues without inventing an observation', () => {
  assert.equal(readPhoto({ observation: '    ' }), null);
  assert.deepEqual(readPhoto({ observation: '一条小路', subject: 'invalid', cues: ['scene', 'scene', 'invalid'] }), {
    observation: '一条小路', subject: 'unknown', cues: ['scene'], focus: '',
  });
});

test('feeling and free-text requirements help retrieve the relevant candidate cards', () => {
  assert.notEqual(shortlistStyles(pet, catalog, 'cute')[0].id, shortlistStyles(pet, catalog, 'cool')[0].id);
  const styles = shortlistStyles(pet, catalog, 'auto', '希望是温柔水彩，保留原照构图，不要剪纸。');
  const cards = styleCards(styles);
  assert.equal(styles[0].title, '温柔水彩');
  assert.deepEqual(cards[0].slice(0, 4), [1, '温柔水彩', '水彩', 'both']);
  assert(cards[0][5].includes('透明水彩'));
});

test('the shortlist filters incompatible subjects and avoids unrequested special occasions', () => {
  const first = shortlistStyles(pet, catalog, 'auto');
  assert.equal(first[0].id, 'style_0');
  assert(!first.some(({ id }) => id === 'style_7' || id === 'style_11'));
  const outdoors = readPhoto({ subject: 'other', observation: '河岸与远山', cues: ['scene', 'travel'] });
  assert.notEqual(first[0].id, shortlistStyles(outdoors, catalog, 'auto')[0].id);
  const group = readPhoto({ subject: 'person', observation: '两个人', cues: ['group'] });
  assert(!shortlistStyles(group, catalog, 'auto').some(({ id }) => id === 'style_7'));
  const person = readPhoto({ subject: 'person', observation: '一个穿碎花衣的孩子', cues: [] });
  assert(!shortlistStyles(person, catalog, 'cute', '不要百日或生日主题').some(({ id }) => id === 'style_10'));
  assert(!shortlistStyles(person, catalog, 'cute').some(({ id }) => id === 'style_10'));
  assert.equal(shortlistStyles(person, catalog, 'cute', '想做一张百日纪念小卡')[0].title, '百日冰箱贴');
});

test('keeps the model’s order and reason; rejects fabricated candidates and repeated media', () => {
  const picks = modelRecommendations({ picks: [
    { n: 99, reason: 'does not exist' }, { n: 4, reason: '用立体造型突出猫的圆脸。' },
    { n: 2, reason: '用蜡笔画暖色毛发。' }, { n: 1, reason: '同一媒介。' }, { n: 3, reason: '用淡彩表现窗光。' },
    { n: 5, reason: 'more than three' },
  ] }, catalog);
  assert.deepEqual(picks.map(({ id }) => id), ['style_3', 'style_1', 'style_2']);
  assert.equal(picks[0].reason, '用立体造型突出猫的圆脸。');
  assert.equal(picks[0].sample, '/api/shop/sample/style_3');
});

test('keeps valid choices when the model wraps its reply, quotes a number, or omits a reason', () => {
  const content = [{ type: 'text', text: '这是推荐：\n```json\n{"picks":[{"n":" 04 "},{"n":"2","reason":"用蜡笔保留暖色。"},{"n":"3abc"},999]}\n```' }];
  const ranked = modelRecommendations(parseRecommendationReply(content), catalog);
  assert.deepEqual(ranked.map(({ id }) => id), ['style_3', 'style_1']);
  assert.match(ranked[0].reason, /样画/);
  assert.equal(ranked[1].reason, '用蜡笔保留暖色。');
  assert.equal(modelRecommendations(parseRecommendationReply('好的：[3,5]'), catalog).length, 2);
  assert.equal(parseRecommendationReply('没有推荐'), null);
});

test('quick fallbacks remain compatible, distinct, and point to actual shortlisted samples', () => {
  const reading = readPhoto({ subject: 'person', observation: '有几个人坐在桌边', cues: ['group', 'warm'] });
  const shortlist = shortlistStyles(reading, catalog, 'gentle');
  const ranked = quickRecommendations(shortlist);
  assert.equal(ranked.length, 3);
  assert.equal(new Set(ranked.map(({ medium }) => medium)).size, 3);
  assert(ranked.every(({ id, sample }) => shortlist.some((style) => style.id === id) && sample.endsWith(id)));
  assert(!ranked.some(({ id }) => ['style_7', 'style_10'].includes(id)));
});
