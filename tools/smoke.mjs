/**
 * 纯逻辑冒烟测试：只 import core/ 里的无宿主模块，可以用 node 直接跑。
 *
 *   node tools/smoke.mjs
 *
 * 它证明的是「衰减曲线、下沉、打捞、分片、注入预算、清洗」这些算法行为，
 * 不证明酒馆里的扩展加载、事件时序、模型调用和落盘。
 */

import { readFileSync } from 'node:fs';

import { DEFAULT_SETTINGS, FLOAT_LIMITS, HOT_R, LIMITS, PROFILE_SECTIONS, SCHEMA_VERSION, clampParamValue } from '../core/constants.js';
import {
    SUMMARY_API_DEFAULTS,
    buildAuthHeaders,
    describeEndpoint,
    hasExplicitApiVersion,
    normalizeApiBaseUrl,
    normalizeSummaryApi,
    parseHeaderLines,
    redactSecret,
    resolveBaseUrl,
    toHeaderYaml,
} from '../core/api-config.js';
import {
    backlogCount,
    chooseFolds,
    chunkProgress,
    composeInjection,
    itemMatchesQuery,
    makeArchiveEntry,
    makeQuery,
    matchRows,
    memoryLine,
    needsProfileMerge,
    nextCatchUpStep,
    isFoldedFloor,
    pickFabStateKey,
    planRun,
    progressOf,
    retryProgress,
    normalizeMeta,
    selectNextChunk,
    sortByFloor,
} from '../core/layers.js';
import { buildProfilePrompt, buildStagePrompt, buildTranscript, cleanSummary, fitProfileSections, isUiNotice, parseProfileSections, parseStageSummary, pickQueryText } from '../core/prompt.js';
import {
    annotate,
    baseStability,
    byRetrievability,
    elapsed,
    isAnchor,
    normalizeImportance,
    purgeForgotten,
    rankForInjection,
    recall,
    retrievability,
    stabilityOf,
    tierOf,
} from '../core/salience.js';
import { abortError, buildGrams, clampFloat, clampInt, clipText, flattenText, floorLabel, isAbortError } from '../core/util.js';

let checks = 0;
const failures = [];

function ok(label, condition, detail = '') {
    checks += 1;
    if (condition) return;
    failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
}

function eq(label, actual, expected) {
    ok(label, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

function near(label, actual, expected, tolerance = 1e-6) {
    ok(label, Math.abs(actual - expected) <= tolerance, `期望 ${expected}，实际 ${actual}`);
}

/* ---------------- util ---------------- */

eq('clampInt 夹紧上限', clampInt(999, 4, 200, 20), 200);
eq('clampInt 非法回默认', clampInt('abc', 4, 200, 20), 20);
eq('clampFloat 保留小数', clampFloat(0.333, 0.05, 0.9, 0.25), 0.333);
eq('clipText 截断补省略号', clipText('abcdef', 3), 'abc…');
eq('flattenText 去标签', flattenText('<b>你好</b><br>世界'), '你好\n世界');
eq('floorLabel 区间', floorLabel(0, 19), '第1-20楼');
ok('buildGrams 中文二字滑窗', buildGrams('凯尔的伤').includes('凯尔'));
ok('buildGrams 英文单词', buildGrams('Castle black').includes('castle'));

/* ---------------- 遗忘曲线 ---------------- */

near('刚提起时 R = 1', retrievability(0, 40), 1);
near('半衰期后 R = 0.5', retrievability(40, 40), 0.5);
near('两个半衰期 R = 0.25', retrievability(80, 40), 0.25);
near('三个半衰期 R = 0.125', retrievability(120, 40), 0.125);
ok(
    'R 随楼层单调递减',
    retrievability(10, 40) > retrievability(30, 40) && retrievability(30, 40) > retrievability(90, 40),
);
ok('稳定度越大掉得越慢', retrievability(60, 120) > retrievability(60, 40));

eq('浅层判定', tierOf(0.8, { hot: HOT_R, cold: 0.25 }), 'hot');
eq('中层判定', tierOf(0.4, { hot: HOT_R, cold: 0.25 }), 'warm');
eq('深层判定', tierOf(0.1, { hot: HOT_R, cold: 0.25 }), 'cold');
eq('未存过稳定度时用默认值', stabilityOf({}, 40), 40);
eq('已存稳定度时直接使用', stabilityOf({ s: 88 }, 40), 88);
eq('已过楼层数算对', elapsed({ item: { last: 10 }, floor: 26 }), 16);
eq('楼层倒退时不产生负值', elapsed({ item: { last: 30 }, floor: 10 }), 0);

/* ---------------- 重要度 ---------------- */

eq('重要度默认按普通推进', normalizeImportance(undefined), 3);
eq('重要度下界夹到 1', normalizeImportance(0), 1);
eq('重要度上界夹到 5', normalizeImportance(9), 5);
eq('重要度四舍五入', normalizeImportance(2.6), 3);
ok('重要度 5 是锚点', isAnchor({ imp: 5 }));
ok('重要度 4 不是锚点', isAnchor({ imp: 4 }) === false);
ok('没有重要度不算锚点', isAnchor({}) === false);

eq('琐事的初始半衰期只有两成', baseStability(1, 40), 8);
eq('普通推进是基准', baseStability(3, 40), 40);
eq('不可磨灭是六倍', baseStability(5, 40), 240);
ok(
    '重要度越高越难沉（沉到 0.125 所需楼层）',
    Math.log2(1 / 0.125) * baseStability(5, 40) > Math.log2(1 / 0.125) * baseStability(1, 40),
);
eq('没被提起过时按重要度换算', stabilityOf({ imp: 5 }, 40), 240);
eq('被提起过就用实际稳定度', stabilityOf({ imp: 5, s: 100 }, 40), 100);

const rankedAnchor = rankForInjection([
    { id: 'normal', item: { imp: 3, last: 0 }, r: 0.9 },
    { id: 'anchor', item: { imp: 5, last: 0 }, r: 0.02 },
]);
eq('锚点即使 R 很低也排最前', rankedAnchor[0].id, 'anchor');

/* ---------------- 阶段总结解析 ---------------- */

const parsedHigh = parseStageSummary('IMPORTANCE:5\n他在雨夜杀了守夜人，血溅在石板上。', { maxChars: 180 });
eq('解析出重要度 5', parsedHigh.importance, 5);
ok('正文不含标记行', !parsedHigh.text.includes('IMPORTANCE'), parsedHigh.text);

const parsedLow = parseStageSummary('重要度：1\n他把一张废纸丢在街上，没人注意。', { maxChars: 180 });
eq('中文标记也能解析', parsedLow.importance, 1);

const parsedNone = parseStageSummary('剧情继续推进。', { maxChars: 180 });
eq('没有标记时按 3 兜底', parsedNone.importance, 3);

const parsedShifted = parseStageSummary('\n\n【重要度】4\n关系出现裂痕。', { maxChars: 180 });
eq('标记不在第一行也能认', parsedShifted.importance, 4);
eq('标记行被摘掉后正文完整', parsedShifted.text, '关系出现裂痕。');

const archivedHigh = makeArchiveEntry({ seq: 9, from: 160, to: 179, at: 2000, text: '他杀了人。', imp: 5, s: 0, last: 170, n: 0 });
eq('折归档保留重要度', archivedHigh.imp, 5);



const fresh = { s: 40, last: 0, n: 0 };
const strong = recall(fresh, { floor: 80, r: 0.25, gain: 1.2, maxStability: 2000 });
near('提起后稳定度按 (1-r) 加成', strong.s, 76);
eq('提起后计时归零', strong.last, 80);
eq('提起次数累加', strong.n, 1);

const alreadyHot = recall(fresh, { floor: 5, r: 1, gain: 1.2, maxStability: 2000 });
eq('浅层重复提起不加成', alreadyHot.s, 40);

const sinkFloors = (stability) => Math.ceil(Math.log2(1 / 0.25) * stability);
ok('被提起过的条目下次沉得更慢', sinkFloors(strong.s) > sinkFloors(fresh.s), `${sinkFloors(strong.s)} vs ${sinkFloors(fresh.s)}`);

let chain = { s: 40, last: 0, n: 0 };
const chainStability = [];
for (let i = 0; i < 4; i += 1) {
    const atFloor = chain.last + 60;
    chain = recall(chain, { floor: atFloor, r: 0.4, gain: 1.2, maxStability: 2000 });
    chainStability.push(chain.s);
}
ok('提得越多越牢（稳定度单调上升）', chainStability.every((s, i) => i === 0 || s > chainStability[i - 1]), chainStability.join(' → '));

const capped = recall({ s: 1900, last: 0, n: 0 }, { floor: 10, r: 0.1, gain: 5, maxStability: 2000 });
eq('稳定度有上限', capped.s, 2000);

const halfRow = annotate({ item: { s: 40, last: 0, text: 'x' }, id: 's:1', floor: 40, settings: { halfLife: 40, hot: HOT_R, cold: 0.25 } });
eq('半衰期整点仍是浅层（边界含等号）', halfRow.tier, 'hot');
near('条目可检索度算对', halfRow.r, 0.5);

const warmRow = annotate({ item: { s: 40, last: 0, text: 'x' }, id: 's:1', floor: 60, settings: { halfLife: 40, hot: HOT_R, cold: 0.25 } });
eq('继续下沉后进入中层', warmRow.tier, 'warm');

const coldRow = annotate({ item: { s: 40, last: 0, text: 'x' }, id: 's:1', floor: 200, settings: { halfLife: 40, hot: HOT_R, cold: 0.25 } });
eq('沉到底进入深层', coldRow.tier, 'cold');

const sorted = byRetrievability([
    { id: 'a', item: { last: 0 }, r: 0.2 },
    { id: 'b', item: { last: 0 }, r: 0.9 },
]);
eq('按可检索度排序', sorted[0].id, 'b');

/* ---------------- 分片选择 ---------------- */

eq(
    '满一个分片时选出区间',
    JSON.stringify(selectNextChunk({ totalFloors: 30, cursor: 0, recentKeep: 8, chunkSize: 20 })),
    JSON.stringify({ from: 0, to: 19 }),
);
eq('不足一个分片时返回 null', selectNextChunk({ totalFloors: 25, cursor: 0, recentKeep: 8, chunkSize: 20 }), null);
eq('游标超过可总结上限时停止', selectNextChunk({ totalFloors: 30, cursor: 22, recentKeep: 8, chunkSize: 20 }), null);

/* ---------------- 档案门槛 ---------------- */

eq('未达门槛不合并', needsProfileMerge({ stageSeq: 2, profileAt: 0 }, { profileEvery: 4 }), false);
eq('达到门槛合并', needsProfileMerge({ stageSeq: 4, profileAt: 0 }, { profileEvery: 4 }), true);

/* ---------------- 下沉折叠 ---------------- */

const foldCandidates = [{ id: 's:1', r: 0.1 }, { id: 's:2', r: 0.6 }];
eq(
    '冷掉的先折，超量再按最冷补折',
    chooseFolds({ candidates: foldCandidates, totalStages: 6, keepStages: 4, coldR: 0.25 }).size,
    2,
);
eq(
    '数量没超时仍然折掉冷条目',
    chooseFolds({ candidates: [{ id: 's:1', r: 0.1 }], totalStages: 4, keepStages: 4, coldR: 0.25 }).size,
    1,
);
eq(
    '都不冷且数量没超时不折',
    chooseFolds({ candidates: [{ id: 's:1', r: 0.9 }], totalStages: 4, keepStages: 4, coldR: 0.25 }).size,
    0,
);

const archived = makeArchiveEntry({ seq: 3, from: 40, to: 59, at: 1000, text: '他们在雨夜的酒馆里打了一架，凯尔受了伤。', s: 55, last: 40, n: 2 });
eq('折归档保留楼层区间', `${archived.from}-${archived.to}`, '40-59');
eq('折归档保留稳定度', archived.s, 55);
eq('折归档保留提起次数', archived.n, 2);
ok('折归档保留索引与特征串', archived.gist.length > 0 && archived.grams.length > 0);

/* ---------------- 检索（打捞） ---------------- */

const recallItem = {
    seq: 3,
    from: 40,
    to: 59,
    gist: '他们在雨夜的酒馆里打了一架，凯尔受了伤。',
    grams: buildGrams('他们在雨夜的酒馆里打了一架，凯尔受了伤。', 200),
};
const recallRows = [{ id: 'a:3', item: recallItem, r: 0.12, tier: 'cold' }];

eq('相关提问命中沉睡记忆', matchRows(recallRows, makeQuery('凯尔在酒馆受伤了吗'), { limit: 2, minScore: 2 }).length, 1);
eq('无关提问不命中', matchRows(recallRows, makeQuery('今天天气不错'), { limit: 2, minScore: 2 }).length, 0);
eq('limit 为 0 时不检索', matchRows(recallRows, makeQuery('凯尔在酒馆受伤'), { limit: 0, minScore: 2 }).length, 0);
eq('空查询不检索', matchRows(recallRows, makeQuery(''), { limit: 2, minScore: 2 }).length, 0);

/* ---------------- 注入预算 ---------------- */

const blocks = [
    { title: '[记忆·当前状态]', lines: ['【人物与关系】凯尔与守夜人结盟。'.repeat(6)] },
    { title: '[记忆·历史事件]', lines: ['· 第1-20楼 雨夜酒馆的旧事。'.repeat(3)] },
    { title: '[记忆·被提起]', lines: ['· 第41-60楼 凯尔受伤后被抬回营地。'] },
];
const injection = composeInjection({ blocks, maxChars: 600, reserveForLastBlock: 320 });
ok('注入块不超过预算', injection.length <= 600, `实际 ${injection.length}`);
ok('注入块包含当前状态小节', injection.includes('[记忆·当前状态]'));
ok('预留额度保住了被提起那一条', injection.includes('[记忆·被提起]'), injection);

const withPreamble = composeInjection({ preamble: '（记忆读法：档案是现状，历史条目是当时的记录。）', blocks, maxChars: 900 });
ok('读法出现在最前面', withPreamble.startsWith('（记忆读法'));
ok('带读法时仍不超预算', withPreamble.length <= 900, `实际 ${withPreamble.length}`);
eq('没有内容时带读法也不输出', composeInjection({ preamble: 'x', blocks: [], maxChars: 600 }), '');

/* ---------------- 情报更新相关：排序与命中 ---------------- */

const floorRows = [
    { item: { from: 40, to: 59 } },
    { item: { from: 0, to: 19 } },
    { item: { from: 20, to: 39 } },
];
eq('历史事件按楼层升序渲染', sortByFloor(floorRows).map((row) => row.item.from).join(','), '0,20,40');

const retireTarget = makeQuery('凯尔在酒馆受伤');
ok('关键词命中要作废的条目', itemMatchesQuery({ text: '凯尔在酒馆受伤了，被抬回营地。' }, { query: retireTarget, minScore: 2 }));
ok('楼层号命中条目', itemMatchesQuery({ from: 40, to: 59 }, { numeric: 45 }));
ok('序号命中条目', itemMatchesQuery({ seq: 3, from: 0, to: 19 }, { numeric: 3 }));
ok('无关条目不被命中', itemMatchesQuery({ text: '今天天气不错' }, { query: retireTarget, minScore: 2 }) === false);
ok('空关键词不命中任何条目', itemMatchesQuery({ text: '随便什么' }, { query: makeQuery(''), minScore: 2 }) === false);

eq('没有内容时注入块为空', composeInjection({ blocks: [{ title: 'x', lines: [] }], maxChars: 600 }), '');
ok('记忆行带楼层标注', memoryLine({ from: 0, to: 19 }, '测试').includes('第1-20楼'));

/* ---------------- 档案小节解析 ---------------- */

const parsed = parseProfileSections([
    '【人物与关系】凯尔与守夜人结盟。',
    '【主线与目标】找出雨夜袭击者。',
    '【世界设定与规则】无',
].join('\n'));
eq('解析出三个标记里的两个有效小节', parsed.length, 2);
eq('小节名保留', parsed[0].name, '人物与关系');
eq('「无」被跳过', parsed.some((item) => item.name === '世界设定与规则'), false);

const single = parseProfileSections('凯尔是佣兵，与守夜人结盟。');
eq('没有标记时退化成单块档案', single.length, 1);
eq('单块档案有名字', single[0].name, '核心档案');
eq('空输入不产生小节', parseProfileSections('   ').length, 0);

/* ---------------- 提示词与清洗 ---------------- */

const chat = Array.from({ length: 10 }, (_, i) => ({
    name: i % 2 === 0 ? '凯尔' : '旁白',
    is_user: i % 2 === 0,
    mes: `第${i}条消息，`.repeat(100),
}));
const transcript = buildTranscript(chat, 0, 9, 2000);
ok('转录稿按预算截断', transcript.length > 0 && transcript.length < 2600, `实际 ${transcript.length}`);
ok('转录稿保留说话人', transcript.includes('凯尔:'));

const stagePrompt = buildStagePrompt({ transcript: '凯尔: 你好', maxChars: 180, extra: '关注战斗' });
ok('阶段提示词含任务说明', stagePrompt.includes('阶段记录'));
ok('阶段提示词含额外要求', stagePrompt.includes('关注战斗'));

const profilePrompt = buildProfilePrompt({ profileText: '【人物与关系】旧档案', stageTexts: ['新阶段一'], maxChars: 600 });
ok('档案提示词要求固定小节', PROFILE_SECTIONS.every((name) => profilePrompt.includes(`【${name}】`)));

eq('清洗去代码围栏与自报标签', cleanSummary('```\n阶段记录：他在雨夜离开。\n```', 180), '他在雨夜离开。');
ok('清洗截断到上限', cleanSummary('啊'.repeat(500), 100).length <= 101);
ok('检索查询词受长度限制', pickQueryText(chat, 2, 100).length <= 101);
/* 查询词不能因为「楼被隐藏」就变空：is_system 承载正文的聊天也要能自动打捞 */
const hiddenChat = [
    { mes: '上一句被隐藏的正文', is_system: true },
    { mes: '信托那笔钱怎么样了', is_system: true, extra: {} },
];
ok('隐藏楼层照样能当查询词', pickQueryText(hiddenChat, 2, 400).includes('信托'));
ok('界面提示不当查询词', pickQueryText([
    { mes: '正常一句', is_system: false },
    { mes: '这是系统提示，不该当查询词', is_system: true, extra: { type: 'generic' } },
], 1, 400) === '正常一句');

/* 打捞块不能因为「一条摘录太长」被整块裁掉（真机踩到：reserve 320 < recallChars 400） */
const jammed = composeInjection({
    preamble: '短前言',
    blocks: [
        { title: '[记忆·当前状态]', lines: ['状态'.repeat(120)] },
        { title: '[记忆·历史事件]', lines: ['事件'.repeat(120)] },
        { title: '[记忆·被提起]', lines: [`第1-20楼 ${'摘录'.repeat(150)}（当时记录）`] },
    ],
    maxChars: 1200,
    reserveForLastBlock: 440,
});
ok('打捞块仍然出现', jammed.includes('[记忆·被提起]'));
ok('打捞块被截断而不是丢弃', jammed.length <= 1201 && jammed.includes('第1-20楼'));

/* ---------------- meta 规整 ---------------- */

const meta = normalizeMeta({ cursor: '12', stageSeq: '3', profileAt: '2' });
eq('meta 游标转数字', meta.cursor, 12);
eq('meta 数据版本写入', meta.v, SCHEMA_VERSION);
eq('meta 空值兜底', normalizeMeta(null).cursor, 0);

/* ---------------- 常量自检 ---------------- */

ok(
    '默认设置每项都能被区间覆盖',
    Object.keys(DEFAULT_SETTINGS).every((key) =>
        LIMITS[key] || FLOAT_LIMITS[key] || ['enabled', 'autoRun', 'catchUp', 'hideSummarized', 'extraInstruction'].includes(key)),
);
ok(
    '整数默认值落在合法区间内',
    Object.entries(LIMITS).every(([key, [min, max]]) => DEFAULT_SETTINGS[key] >= min && DEFAULT_SETTINGS[key] <= max),
);
ok(
    '浮点默认值落在合法区间内',
    Object.entries(FLOAT_LIMITS).every(([key, [min, max]]) => DEFAULT_SETTINGS[key] >= min && DEFAULT_SETTINGS[key] <= max),
);

/* 每个数值设置都必须出现在面板字段表里（防止"加了参数但忘了加界面"）。
   输入框 id 由字段 key 拼出来，所以查 `key: '<名字>'` 而不是查字面 id。 */
const panelSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const undeclaredFields = [...Object.keys(LIMITS), ...Object.keys(FLOAT_LIMITS)]
    .filter((key) => !panelSource.includes(`key: '${key}'`));
ok(`每个数值设置都在面板字段表里（缺：${undeclaredFields.join(', ') || '无'}）`, undeclaredFields.length === 0);
ok('面板输入框 id 由字段 key 生成', panelSource.includes('id="stmem-${field.key}"'));

/* 局部变量不能遮住 num()/float() 这两个取值助手：
   一旦遮住，函数里所有 num('xxx') 都会抛 TypeError，而 renderStatus 第一行就是 renderFab，
   于是整块状态渲染静默挂掉（0.11.0 踩过，表现是"面板数据与真实状态对不上"）。 */
const shadowedHelpers = /(?:const|let|var)\s+(?:num|float)\s*=[^=]/.exec(panelSource);
ok('没有局部变量遮住 num/float', !shadowedHelpers, shadowedHelpers ? `命中：${shadowedHelpers[0]}` : '');

/* 改设置必须从输入框取值再夹紧；把"读设置"的结果写回设置 = 永远改不动（0.15.0 踩过） */
ok('没有"读设置再写回设置"的写法',
    !/=\s*read\(\)/.test(panelSource) && !/\[key\]\s*=\s*num\(key\)/.test(panelSource));

/* clampParamValue：从输入框原始值算，不许依赖当前设置 */
eq('整数按输入值写入', clampParamValue('chunkSize', '33'), 33);
eq('低于下限夹到下限', clampParamValue('chunkSize', '0'), 4);
eq('高于上限夹到上限', clampParamValue('chunkSize', '999'), 200);
eq('非数字回落默认值', clampParamValue('chunkSize', 'abc'), 20);
eq('小数按输入值写入', clampParamValue('coldR', '0.3'), 0.3);
eq('小数超上限夹紧', clampParamValue('coldR', '5'), 0.9);
eq('小数非数字回落默认', clampParamValue('coldR', 'x'), 0.25);
eq('小数保留三位以内', clampParamValue('recallGain', '2.12345'), 2.123);

/* 悬浮按钮的进度环：分母是"可总结上限"（总楼数减尾部保留），不是总楼数 */
const midProgress = progressOf({ totalFloors: 100, cursor: 40, recentKeep: 8 });
eq('进度 done 只算到尾部保留之前', midProgress.done, 40);
eq('进度 limit 扣掉尾部保留', midProgress.limit, 92);
eq('进度百分比取整', midProgress.percent, 43);
eq('刚开聊是 0%', progressOf({ totalFloors: 5, cursor: 0, recentKeep: 8 }).percent, 0);
eq('追平完成是 100%', progressOf({ totalFloors: 100, cursor: 92, recentKeep: 8 }).percent, 100);
eq('游标超出上限也夹在 100', progressOf({ totalFloors: 100, cursor: 200, recentKeep: 8 }).percent, 100);
eq('没聊天时不报 NaN', progressOf({ totalFloors: 0, cursor: 0, recentKeep: 8 }).percent, 0);
eq('待总结段数原样透传', progressOf({ totalFloors: 100, cursor: 40, recentKeep: 8, backlog: 3 }).pending, 3);

/* 按钮状态优先级：停用 > 跑 > 等重试 > 重试用尽 > 冷却 > 就绪 */
eq('停用优先于一切', pickFabStateKey({ enabled: false, running: true, retrying: true, halted: true, coolingDown: true }), 'off');
eq('等重试时显示 retry 而不是 run', pickFabStateKey({ running: true, retrying: true }), 'retry');
eq('正在跑就是 run', pickFabStateKey({ running: true }), 'run');
eq('重试用尽压过冷却（红比黄优先）', pickFabStateKey({ halted: true, coolingDown: true }), 'failed');
eq('只是冷却', pickFabStateKey({ coolingDown: true }), 'cool');
eq('平时是 idle', pickFabStateKey({}), 'idle');
ok('中止错误按 name 认，不认文案', isAbortError(abortError()) && abortError('随便写的').name === 'AbortError');
ok('普通错误不算中止', !isAbortError(new Error('模型返回空内容')) && !isAbortError(null));

/* ---------------- 总结 API 配置 ---------------- */

const apiDefaults = normalizeSummaryApi(undefined);
eq('默认跟随酒馆模型', apiDefaults.mode, 'host');
eq('默认经酒馆转发', apiDefaults.transport, 'proxy');
eq('默认自动补前缀', apiDefaults.prefixMode, 'auto');
eq('默认前缀是 /v1', apiDefaults.customPrefix, '/v1');
eq('默认不发温度', apiDefaults.temperature, null);
eq('默认超时 120 秒', apiDefaults.timeoutMs, SUMMARY_API_DEFAULTS.timeoutMs);

eq('温度夹到上限', normalizeSummaryApi({ temperature: 9 }).temperature, 2);
eq('温度夹到下限', normalizeSummaryApi({ temperature: -9 }).temperature, -2);
eq('空的温度保持不发', normalizeSummaryApi({ temperature: '' }).temperature, null);
eq('非数字 tokens 变成不发', normalizeSummaryApi({ maxTokens: 'abc' }).maxTokens, null);
eq('超时有下限', normalizeSummaryApi({ timeoutMs: 100 }).timeoutMs, 5000);
eq('超时有上限', normalizeSummaryApi({ timeoutMs: 99999999 }).timeoutMs, 600000);
eq('未知 mode 回落跟随酒馆', normalizeSummaryApi({ mode: 'wat' }).mode, 'host');

eq('base 去尾部斜杠', normalizeApiBaseUrl('  https://api.deepseek.com/  '), 'https://api.deepseek.com');
eq('自动补 /v1', resolveBaseUrl({ baseUrl: 'https://api.deepseek.com' }), 'https://api.deepseek.com/v1');
eq('已带 /v1 不重复补', resolveBaseUrl({ baseUrl: 'https://api.deepseek.com/v1' }), 'https://api.deepseek.com/v1');
eq('已带 /v1 且带斜杠也不重复', resolveBaseUrl({ baseUrl: 'https://api.deepseek.com/v1/' }), 'https://api.deepseek.com/v1');
eq('带其它版本段不补', resolveBaseUrl({ baseUrl: 'https://x.com/v2beta' }), 'https://x.com/v2beta');
eq('自定义前缀拼对', resolveBaseUrl({ baseUrl: 'https://x.com', prefixMode: 'custom', customPrefix: 'api/openai' }), 'https://x.com/api/openai');
eq('自定义前缀与已有结尾相同时不重复', resolveBaseUrl({ baseUrl: 'https://x.com/v1', prefixMode: 'custom', customPrefix: 'v1' }), 'https://x.com/v1');
eq('空地址返回空', resolveBaseUrl({ baseUrl: '   ' }), '');
ok('识别显式版本号', hasExplicitApiVersion('https://x.com/v1'));
ok('无版本号时不误判', hasExplicitApiVersion('https://x.com/openai') === false);

const parsedHeaders = parseHeaderLines('Authorization: Bearer k\nx-title: memory  \n# 注释\n没有冒号的行\nx-empty:');
eq('解析出两个有效头', Object.keys(parsedHeaders).length, 3);
eq('头的值去空格', parsedHeaders['x-title'], 'memory');
eq('空值头也保留', parsedHeaders['x-empty'], '');

const authHeaders = buildAuthHeaders({ apiKey: 'sk-1', headers: 'x-title: t' });
eq('自动补 Authorization', authHeaders.Authorization, 'Bearer sk-1');
eq('额外头保留', authHeaders['x-title'], 't');
eq(
    '已有 Authorization 时不重复',
    buildAuthHeaders({ apiKey: 'sk-1', headers: 'authorization: Bearer other' }).authorization,
    'Bearer other',
);
eq('没有 key 时不加 Authorization', Object.hasOwn(buildAuthHeaders({ headers: '' }), 'Authorization'), false);
eq('转 YAML 字符串', toHeaderYaml({ a: 1, b: 'x y' }), 'a: 1\nb: x y');

eq('错误信息里的密钥被打码', redactSecret('401 invalid key sk-secret', 'sk-secret'), '401 invalid key [已隐藏]');
eq('没有密钥时原样返回', redactSecret('boom'), 'boom');

eq('直连显示完整路径', describeEndpoint({ baseUrl: 'https://x.com', transport: 'direct' }), 'https://x.com/v1/chat/completions');
eq('转发只显示 base', describeEndpoint({ baseUrl: 'https://x.com', transport: 'proxy' }), 'https://x.com/v1');

/* ---------------- 系统消息过滤（真机回归） ---------------- */

ok('没有 extra 的 is_system 不当成界面提示', isUiNotice({ is_system: true }) === false);
ok('带 extra.type 的才算界面提示', isUiNotice({ is_system: true, extra: { type: 'help' } }) === true);
ok('isSmallSys 也算界面提示', isUiNotice({ is_system: true, extra: { isSmallSys: true } }) === true);
ok('非系统消息不算提示', isUiNotice({ is_system: false, extra: { type: 'x' } }) === false);

const mixedChat = [
    { name: '旁白', is_system: true, mes: '这是用 is_system 承载的正文。', extra: {} },
    { name: 'SillyTavern', is_system: true, mes: '消息已删除', extra: { type: 'help' } },
    { name: '玩家', is_user: true, mes: '普通用户消息。' },
];
const mixedTranscript = buildTranscript(mixedChat, 0, 2, 500);
ok('is_system 承载的正文要进 transcript', mixedTranscript.includes('这是用 is_system 承载的正文'), mixedTranscript);
ok('界面提示不进 transcript', !mixedTranscript.includes('消息已删除'), mixedTranscript);
ok('普通消息照常进', mixedTranscript.includes('普通用户消息'), mixedTranscript);

/* ---------------- 摘要清洗（真机回归：标签污染） ---------------- */

eq('包裹标签被剥掉', cleanSummary('<dream_plot><date>2024年</date>雨夜酒馆。', 180), '2024年雨夜酒馆。');
ok('带属性的标签也剥掉', !cleanSummary('<tag a="1">正文</tag>', 180).includes('<'), cleanSummary('<tag a="1">正文</tag>', 180));
ok('纯文本不受影响', cleanSummary('他杀了人，血溅石板。', 180).includes('血溅石板'));
ok('比较符号不会被误删', cleanSummary('3 < 5 且 7 > 6', 180).includes('3 < 5'));

/* ---------------- 档案分节容错（真机回归：模型不按【】写） ---------------- */

const bracketStyle = parseProfileSections('【人物与关系】凯尔。\n【主线与目标】复仇。');
eq('【】分节', bracketStyle.length, 2);
eq('【】分节名字正确', bracketStyle[0].name, '人物与关系');

const hashStyle = parseProfileSections('## 人物与关系\n凯尔与守夜人。\n## 主线与目标\n查清那封信。');
ok('## 分节也认', hashStyle.length === 2 && hashStyle[1].name === '主线与目标', JSON.stringify(hashStyle));

const plainStyle = parseProfileSections('人物与关系：凯尔与守夜人结盟。\n世界设定与规则：守夜人凭信物通行。');
ok('纯名字行分节也认', plainStyle.length === 2, JSON.stringify(plainStyle.map((s) => s.name)));

const noSection = parseProfileSections('就是一大段没有任何标记的档案内容。');
eq('完全认不出时整块兜底', noSection.length, 1);
eq('兜底名字', noSection[0].name, '核心档案');

/* ---------------- 档案小节预算（真机回归：整块兜底超长） ---------------- */

const fatSections = [
    { name: '人物与关系', text: '<dream_plot>甲与乙同住一屋。'.repeat(40) },
    { name: '主线与目标', text: '主角想查清一桩旧事。'.repeat(40) },
];
const fitted = fitProfileSections(fatSections, 200);
const fittedTotal = fitted.reduce((sum, item) => sum + item.text.length, 0);
ok('小节合计不超预算', fittedTotal <= 200, `实际 ${fittedTotal}`);
ok('小节里没有标签', fitted.every((item) => !item.text.includes('<')), JSON.stringify(fitted.map((s) => s.text.slice(0, 20))));
ok('小节内容还在', fitted[0].text.includes('甲与乙'), fitted[0].text);
eq('空输入返回空', fitProfileSections([], 200).length, 0);

/* ---------------- 彻底遗忘与追平进度（本轮新增） ---------------- */

const deepCold = [
    { imp: 3, s: 0, last: 0, gist: '很久以前的琐事' },
    { imp: 5, s: 0, last: 0, gist: '刻骨铭心的事' },
];
const purged = purgeForgotten(deepCold, { floor: 2000, forgetR: 0.02, halfLife: 40 });
eq('低可检索度的归档被遗忘', purged.forgotten.length, 1);
eq('锚点永不遗忘', purged.kept.length, 1);
eq('留下的是锚点', purged.kept[0].imp, 5);
eq('阈值为 0 时什么都不忘', purgeForgotten(deepCold, { floor: 2000, forgetR: 0, halfLife: 40 }).forgotten.length, 0);
const freshArchive = [{ imp: 3, s: 0, last: 1995, gist: '刚刚发生的' }];
eq('新鲜的不会被遗忘', purgeForgotten(freshArchive, { floor: 2000, forgetR: 0.02, halfLife: 40 }).forgotten.length, 0);

eq('追平进度：够一段', backlogCount({ totalFloors: 40, cursor: 0, recentKeep: 8, chunkSize: 20 }), 1);
eq('追平进度：不够一段', backlogCount({ totalFloors: 30, cursor: 20, recentKeep: 8, chunkSize: 20 }), 0);
eq('追平进度：三段', backlogCount({ totalFloors: 70, cursor: 0, recentKeep: 8, chunkSize: 20 }), 3);

/* 追平决策：被占用要延后重试，不能把链子掐了（真机回归） */
eq('还有积压就继续', nextCatchUpStep({ ok: true, backlog: 3 }), 'continue');
eq('追上了就收工', nextCatchUpStep({ ok: true, backlog: 0 }), 'done');
eq('正在整理中要延后，不是停下', nextCatchUpStep({ ok: false, reason: '正在整理中' }), 'retry');
eq('宿主在生成要延后', nextCatchUpStep({ ok: false, reason: '宿主正在生成' }), 'retry');
eq('真异常才停', nextCatchUpStep({ ok: false, reason: '异常' }), 'halt');
eq('冷却中不硬闯', nextCatchUpStep({ ok: false, reason: '失败冷却中' }), 'halt');
eq('空结果按停处理', nextCatchUpStep(null), 'halt');

/* 判定「这一楼是否已整理」（用于不进提示词） */
ok('游标之前的楼已整理', isFoldedFloor(3, 40) === true);
ok('游标之后（含游标）的楼没整理', isFoldedFloor(40, 40) === false && isFoldedFloor(41, 40) === false);
ok('游标为 0 时一个都不动', isFoldedFloor(0, 0) === false);
ok('非法楼层号当成未整理', isFoldedFloor('x', 40) === false && isFoldedFloor(-1, 40) === false);

/* 调度前置判断：攒满一段才动，否则安静跳过 */
const planIdle = planRun({ totalFloors: 25, cursor: 0, recentKeep: 8, chunkSize: 20 });
eq('没攒满就不跑', planIdle.run, false);
eq('没攒满时报出差几楼', planIdle.needFloors, 3);
const planChunk = planRun({ totalFloors: 40, cursor: 0, recentKeep: 8, chunkSize: 20 });
eq('攒满一段就跑', planChunk.run && planChunk.reason, 'chunk');
const planProfile = planRun({ totalFloors: 20, cursor: 20, recentKeep: 8, chunkSize: 20, stageSeq: 8, profileAt: 4, profileEvery: 4 });
eq('该合并档案也算活', planProfile.run && planProfile.reason, 'profile');
const planHouse = planRun({ totalFloors: 20, cursor: 20, recentKeep: 8, chunkSize: 20, stageSeq: 4, profileAt: 4, profileEvery: 4, foldable: 1 });
eq('有折叠活也算', planHouse.run && planHouse.reason, 'housekeeping');
const planForget = planRun({ totalFloors: 20, cursor: 20, recentKeep: 8, chunkSize: 20, stageSeq: 4, profileAt: 4, profileEvery: 4, forgettable: 2 });
eq('有该遗忘的也算', planForget.run && planForget.reason, 'housekeeping');
const planQuiet = planRun({ totalFloors: 30, cursor: 5, recentKeep: 8, chunkSize: 20, stageSeq: 2, profileAt: 2, profileEvery: 4 });
eq('只有半段新内容时安静跳过', planQuiet.run, false);
eq('并报出还差多少楼', planQuiet.needFloors, 3);
const planTiny = planRun({ totalFloors: 3, cursor: 0, recentKeep: 8, chunkSize: 20 });
eq('聊天短于保留楼数时按真实差额报（3+25=28 才会触发）', planTiny.needFloors, 25);
eq('27 楼还没到首次触发门槛', planRun({ totalFloors: 27, cursor: 0, recentKeep: 8, chunkSize: 20 }).run, false);
eq('28 楼才是首次触发点', planRun({ totalFloors: 28, cursor: 0, recentKeep: 8, chunkSize: 20 }).run, true);

/* 外圈进度 = 离下一次可总结有多近；关掉自动整理就满圈 */
eq('攒了 8 楼是 40%', chunkProgress({ totalFloors: 16, cursor: 0, recentKeep: 8, chunkSize: 20 }).percent, 40);
eq('攒满一段是 100%', chunkProgress({ totalFloors: 28, cursor: 0, recentKeep: 8, chunkSize: 20 }).percent, 100);
eq('差 5 楼时报 5', chunkProgress({ totalFloors: 23, cursor: 0, recentKeep: 8, chunkSize: 20 }).need, 5);
eq('短聊天不出负百分比', chunkProgress({ totalFloors: 3, cursor: 0, recentKeep: 8, chunkSize: 20 }).percent, 0);
eq('积压多时封顶 100', chunkProgress({ totalFloors: 100, cursor: 10, recentKeep: 8, chunkSize: 20 }).percent, 100);
const manualRing = chunkProgress({ totalFloors: 3, cursor: 0, recentKeep: 8, chunkSize: 20, autoRun: false });
ok('关掉自动整理时环恒满且标为手动', manualRing.percent === 100 && manualRing.manual === true);

/* 等重试时：环按剩余次数递减，中间数字也是剩余次数 */
eq('还剩 2 次是满环', retryProgress({ remaining: 2, total: 2 }).percent, 100);
eq('还剩 1 次是半环', retryProgress({ remaining: 1, total: 2 }).percent, 50);
eq('用完是空环', retryProgress({ remaining: 0, total: 2 }).percent, 0);
eq('剩余数被夹在 0..total', retryProgress({ remaining: 9, total: 2 }).remaining, 2);
eq('总数为 0 时不出 NaN', retryProgress({ remaining: 1, total: 0 }).percent, 0);

/* ---------------- 汇总 ---------------- */

if (failures.length) {
    console.error(`\n✗ ${failures.length}/${checks} 项未通过：`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
} else {
    console.log(`✓ 全部 ${checks} 项通过`);
}
