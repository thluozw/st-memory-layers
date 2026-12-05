/**
 * 纯逻辑冒烟测试：只 import core/ 里的无宿主模块，可以用 node 直接跑。
 *
 *   node tools/smoke.mjs
 *
 * 它证明的是「衰减曲线、下沉、打捞、分片、注入预算、清洗」这些算法行为，
 * 不证明酒馆里的扩展加载、事件时序、模型调用和落盘。
 */

import { readFileSync } from 'node:fs';

import { DEFAULT_SETTINGS, FLOAT_LIMITS, HOT_R, INJECT_CAPS, LIMITS, MAX_NOTES_PER_CHUNK, MAX_NOTES_TOTAL, NOTE_ANCHOR_IMP, NOTE_CONF, NOTE_FIELD_LIMITS, NOTE_KINDS, NOTE_SOFT_CAP, PROFILE_SECTIONS, SCHEMA_MIN_READABLE, SCHEMA_VERSION, VAR_KEYS, clampParamValue } from '../core/constants.js';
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
    applyCorrections,
    backlogCount,
    chooseNoteEvictions,
    chooseNoteFolds,
    chooseNoteFoldsByBudget,
    chooseStaleFolds,
    isLegacyChat,
    matchStaleIds,
    chunkProgress,
    clampNoteFields,
    composeInjection,
    composeMemoryInjection,
    isSupportedSchema,
    itemMatchesQuery,
    makeQuery,
    matchRows,
    memoryLine,
    needsProfileMerge,
    nextCatchUpStep,
    noteCost,
    noteToArchiveEntry,
    notesToIndexLines,
    isFoldedFloor,
    pickFabStateKey,
    planRun,
    progressOf,
    promoteAndPrune,
    retryProgress,
    normalizeMeta,
    selectNextChunk,
    sliceNotesByBudget,
    sortByFloor,
} from '../core/layers.js';
import { buildDreamPrompt, buildProfilePrompt, buildStagePrompt, buildTranscript, builtinPromptTemplates, cleanSummary, fitProfileSections, formatNoteForDream, formatNoteLine, isUiNotice, missingPromptPlaceholders, normalizeNoteKind, parseDreamOutput, parseNoteWho, parseNotes, parseProfileSections, parseStageSummary, pickQueryText, applyPromptTemplate } from '../core/prompt.js';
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
import { bindChat, readMemory, readNotes, writeMemory, writeNotes } from '../core/store.js';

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

const archivedHigh = noteToArchiveEntry({ seq: 9, from: 160, to: 179, at: 2000, what: '他杀了人。', imp: 5, s: 0, last: 170, n: 0 });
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

/* 旧格式（mem_stages 散文）已废弃：chooseFolds / makeArchiveEntry 已随之下线，
   对应的断言一并删除；笔记归档的覆盖在「下沉后还能不能被打捞」一节。 */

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
ok('阶段提示词说明用途', stagePrompt.includes('这段记忆用来做什么'));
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
        LIMITS[key] || FLOAT_LIMITS[key] || ['enabled', 'autoRun', 'catchUp', 'hideSummarized', 'extraInstruction', 'stagePromptTemplate', 'dreamPromptTemplate'].includes(key)),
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

/* ---------------- 笔记模型 v2（P0：数据模型与解析器） ---------------- */

eq('schema 升到 v5（笔记制定稿）', SCHEMA_VERSION, 5);
eq('可读下限是 v4', SCHEMA_MIN_READABLE, 4);
ok('v4 老数据仍能读', isSupportedSchema(4));
ok('v5 当前版本能读', isSupportedSchema(5));
ok('v3 不再兼容读取', isSupportedSchema(3) === false);
ok('v5 以外的未来版本不认', isSupportedSchema(6) === false);
ok('v2/v3 判为旧格式需重建', isLegacyChat(2) && isLegacyChat(3));
ok('v4 不算旧格式', isLegacyChat(4) === false);
ok('v5 不算旧格式', isLegacyChat(5) === false);
ok('没有版本号的历史数据按旧格式算', isLegacyChat(undefined) && isLegacyChat('abc'));
eq('全局笔记上限 150', MAX_NOTES_TOTAL, 150);
eq('存储软上限 40', NOTE_SOFT_CAP, 40);
ok('软上限不大于硬上限', NOTE_SOFT_CAP < MAX_NOTES_TOTAL);
eq('聊天变量键名固定', VAR_KEYS.notes, 'mem_notes');
eq('旧散文键保留', VAR_KEYS.stages, 'mem_stages');
eq('keepStages 默认 8', DEFAULT_SETTINGS.keepStages, 8);
ok('档案默认长度不超过仪表盘预算', DEFAULT_SETTINGS.maxProfileChars <= INJECT_CAPS.dashboard, `${DEFAULT_SETTINGS.maxProfileChars} vs ${INJECT_CAPS.dashboard}`);
ok('单段笔记默认长度不超预算项', DEFAULT_SETTINGS.maxStageChars === 600);
ok('注入预算四项冻结', INJECT_CAPS.index === 500 && INJECT_CAPS.dashboard === 450 && INJECT_CAPS.recall === 300 && INJECT_CAPS.buffer === 150);
eq('注入总预算等于默认值', INJECT_CAPS.index + INJECT_CAPS.dashboard + INJECT_CAPS.recall + INJECT_CAPS.buffer, DEFAULT_SETTINGS.maxInjectChars);
eq('笔记类型只有五种', NOTE_KINDS.length, 5);
ok('conf 只有两档', NOTE_CONF.join(',') === 'confirmed,unconfirmed');
eq('每段笔记上限', MAX_NOTES_PER_CHUNK, 5);
ok('注入三块预算齐备', INJECT_CAPS.dashboard === 450 && INJECT_CAPS.index === 500 && INJECT_CAPS.recall === 300);

/* kind 归一：认不出的一律 event，不抛错 */
eq('kind 原样认', normalizeNoteKind('decision'), 'decision');
eq('kind 认中文', normalizeNoteKind('伏笔'), 'clue');
eq('kind 认近义词', normalizeNoteKind('约定'), 'rule');
eq('kind 不认就退 event', normalizeNoteKind('乱七八糟'), 'event');
eq('kind 空值退 event', normalizeNoteKind(''), 'event');

/* 人物字段拆分 */
eq('人物按顿号拆', parseNoteWho('王威、秋穗').length, 2);
eq('人物按逗号斜杠拆', parseNoteWho('王威,秋穗/沈婉音').length, 3);
eq('人物空值给空数组', parseNoteWho('  ').length, 0);

/* 标准六段行 */
const noteLine = '- [decision] 12-14 晨 | 清风苑三楼 | 王威、秋穗 | 扎辫子后说下午去银行 | 答应陪她办卡 | 柜台上未拆的信';
const parsedOne = parseNotes(noteLine, { from: 240, to: 259, seq: 12 });
eq('六段行解析出一条', parsedOne.length, 1);
eq('kind 认对', parsedOne[0].kind, 'decision');
eq('时间字段落位', parsedOne[0].time, '12-14 晨');
eq('地点字段落位', parsedOne[0].place, '清风苑三楼');
eq('人物拆成数组', parsedOne[0].who.join('、'), '王威、秋穗');
eq('what 落位', parsedOne[0].what, '扎辫子后说下午去银行');
eq('结果落位', parsedOne[0].out, '答应陪她办卡');
eq('伏笔落位', parsedOne[0].clue, '柜台上未拆的信');
ok('带归属区间', parsedOne[0].from === 240 && parsedOne[0].to === 259);
eq('新笔记默认未校对', parsedOne[0].conf, 'unconfirmed');
eq('id 带段号', parsedOne[0].id, 'n12-0');

/* 多行 + 各种脏格式：一条都不能丢 */
const messy = [
    'IMPORTANCE: 4',
    '1. [clue] 只写了伏笔的笔记',
    '- 没有任何标记的一行原样文字',
    '- [规则] 夜里不能开窗 | 老宅规矩',
    '· [relationship] 12-14 | 清风苑 | 王威、沈婉音 | 关系缓和',
].join('\n');
const parsedMessy = parseNotes(messy, { from: 0, to: 19, seq: 3 });
eq('重要度标记不算笔记', parsedMessy.length, 4);
eq('中文 kind 归一', parsedMessy[2].kind, 'rule');
ok('无标记行的原文进 what', parsedMessy.some((note) => note.what === '没有任何标记的一行原样文字'));
ok('缺字段的笔记 what 不空', parsedMessy.every((note) => note.what.length > 0));
ok('序号连续', parsedMessy.every((note, index) => note.id === `n3-${index}`));

/* 字段数不足时的位置映射 */
const twoFields = parseNotes('- 12-14 晨 | 王威承诺办卡', { from: 5, to: 9, seq: 1 });
eq('两段：时间 + what', `${twoFields[0].time}|${twoFields[0].what}`, '12-14 晨|王威承诺办卡');
const threeFields = parseNotes('- 12-14 | 清风苑 | 王威承诺办卡', { from: 5, to: 9, seq: 1 });
eq('三段：时间 + 地点 + what', `${threeFields[0].time}|${threeFields[0].place}|${threeFields[0].what}`, '12-14|清风苑|王威承诺办卡');
const sevenFields = parseNotes('- 12-14 | 屋里 | 甲 | 事 | 果 | 线 | 多出来的第七段', { from: 0, to: 1, seq: 2 });
eq('七段不丢内容并进最后一段', sevenFields[0].clue, '线 | 多出来的第七段');

/* 空输入 */
eq('空输入返回空数组', parseNotes('', {}).length, 0);
eq('只有重要度行也返回空', parseNotes('IMPORTANCE: 3', {}).length, 0);
eq('at 可单独指定创建楼层', parseNotes('- 事件', { from: 5, to: 9, seq: 1, at: 7 })[0].at, 7);
eq('at 缺省回落 from', parseNotes('- 事件', { from: 5, to: 9, seq: 1 })[0].at, 5);

/* B1：模型写多少行都只收 MAX_NOTES_PER_CHUNK 条 */
const nineLines = Array.from({ length: 9 }, (_, i) => `- [event] 12-14 | 屋里 | 甲 | 第${i}件事 | 结果${i}`).join('\n');
const nineParsed = parseNotes(nineLines, { from: 0, to: 19, seq: 1 });
eq('9 行输入只收 5 条', nineParsed.length, 5);
eq('收的是前 5 条', nineParsed[4].what, '第4件事');
eq('条数上限只能收紧', parseNotes(nineLines, { from: 0, to: 19, seq: 1, maxNotes: 2 }).length, 2);
eq('传 20 也放不到 20（不能绕过 F1）', parseNotes(nineLines, { from: 0, to: 19, seq: 1, maxNotes: 20 }).length, 5);

/* B4：字段先按上限夹紧，再计费 */
const fieldLimits = clampNoteFields({
    kind: 'event',
    time: 'T'.repeat(200),
    place: 'P'.repeat(200),
    who: ['甲'.repeat(30), '乙', '丙', '丁', '戊', '己'],
    what: 'W'.repeat(500),
    out: 'O'.repeat(200),
    quote: 'Q'.repeat(200),
    clue: 'C'.repeat(200),
});
ok('time 被夹到上限', fieldLimits.time.length <= NOTE_FIELD_LIMITS.time, String(fieldLimits.time.length));
ok('place 被夹到上限', fieldLimits.place.length <= NOTE_FIELD_LIMITS.place);
ok('what 被夹到上限', fieldLimits.what.length <= NOTE_FIELD_LIMITS.what, String(fieldLimits.what.length));
ok('out 被夹到上限', fieldLimits.out.length <= NOTE_FIELD_LIMITS.out);
ok('clue 被夹到上限', fieldLimits.clue.length <= NOTE_FIELD_LIMITS.clue);
ok('quote 被夹到 40（冻结项 F3）', fieldLimits.quote.length <= NOTE_FIELD_LIMITS.quote && NOTE_FIELD_LIMITS.quote === 40, String(fieldLimits.quote.length));
eq('who 最多 4 项', fieldLimits.who.length, 4);
ok('每个名字不超 8 字', fieldLimits.who.every((name) => name.length <= NOTE_FIELD_LIMITS.whoItem), JSON.stringify(fieldLimits.who.map((n) => n.length)));
ok('夹字段不改入参', (() => { const src = { what: 'X'.repeat(99) }; clampNoteFields(src); return src.what.length === 99; })());

/* B7：边界不越界——正好 max 原样通过（不带省略号），max+1 裁到 ≤max */
const atLimit = clampNoteFields({ quote: 'Q'.repeat(NOTE_FIELD_LIMITS.quote) });
eq('正好 40 字的 quote 原样保留', atLimit.quote.length, NOTE_FIELD_LIMITS.quote);
ok('正好 40 字不加省略号', !atLimit.quote.endsWith('…'));
const overLimit = clampNoteFields({ quote: 'Q'.repeat(NOTE_FIELD_LIMITS.quote + 1) });
ok('41 字的 quote 被裁到 ≤40', overLimit.quote.length <= NOTE_FIELD_LIMITS.quote, String(overLimit.quote.length));
ok('裁过才带省略号', overLimit.quote.endsWith('…'));
eq('实测 quote 长度就是 40', overLimit.quote.length, NOTE_FIELD_LIMITS.quote);

/* B4 实测场景：2000 字的 out 不许原样入库 */
const fatOut = parseNotes(`- [event] 12-14 | 屋里 | 甲 | 事 | ${'细节'.repeat(1000)} | 线`, { from: 0, to: 19, seq: 6 });
eq('长 out 的笔记仍只收一条', fatOut.length, 1);
ok('out 被裁到上限', fatOut[0].out.length <= NOTE_FIELD_LIMITS.out, String(fatOut[0].out.length));
ok('单条成本远低于 600', noteCost(fatOut[0]) <= 600, String(noteCost(fatOut[0])));

/* B2：整段预算硬封顶 */
const longLines = Array.from({ length: 5 }, (_, i) => `- [event] 12-14 | 屋里 | 甲 | ${'很长的描述'.repeat(30)}${i} | 结果`).join('\n');
const longParsed = parseNotes(longLines, { from: 0, to: 19, seq: 2, maxChars: 600 });
const longTotal = longParsed.reduce((sum, note) => sum + noteCost(note), 0);
ok('超长输入总字数不超预算', longTotal <= 600, String(longTotal));
ok('每条字段都在上限内', longParsed.every((note) => note.what.length <= NOTE_FIELD_LIMITS.what));

const pairOf = () => [0, 1].map((i) => `- [event] 12-14 | 屋里 | 甲 | ${'一'.repeat(28)}${i} | 结果`);
const twoNotesTight = parseNotes(pairOf().join('\n'), { from: 0, to: 19, seq: 4, maxChars: 60 });
eq('预算装不下第二条且裁无可裁时丢掉它', twoNotesTight.length, 1);
ok('留下的那条仍带完整元信息', twoNotesTight[0].time === '12-14' && twoNotesTight[0].out === '结果');

const twoNotesTrim = parseNotes(pairOf().join('\n'), { from: 0, to: 19, seq: 7, maxChars: 90 });
eq('预算紧但还有让位空间时裁着收下', twoNotesTrim.length, 2);
ok('被裁的是 later 那条的 what', twoNotesTrim[1].what.length < 28, String(twoNotesTrim[1].what.length));
ok('裁完总成本仍在预算内', twoNotesTrim.reduce((sum, note) => sum + noteCost(note), 0) <= 90);
ok('裁过的那条仍保留时间地点', twoNotesTrim[1].time === '12-14' && twoNotesTrim[1].place === '屋里');

const oneHuge = parseNotes(`- [event] 12-14 | 屋里 | 甲 | ${'长'.repeat(2000)} | 结果`, { from: 0, to: 19, seq: 5, maxChars: 200 });
eq('单行极长时仍留一条（不整段归零）', oneHuge.length, 1);
ok('那条被裁到预算内', noteCost(oneHuge[0]) <= 200, String(noteCost(oneHuge[0])));

/* 还原成行文本 */
const roundTrip = formatNoteLine(parsedOne[0]);
ok('还原行以 kind 开头', roundTrip.startsWith('- [decision] '), roundTrip);
ok('还原行保留伏笔', roundTrip.endsWith('柜台上未拆的信'), roundTrip);
const tailEmpty = formatNoteLine({ kind: 'event', time: 'T', place: '', who: [], what: 'W', out: '', clue: '' });
eq('尾部空字段不输出', tailEmpty, '- [event] T | W');

/* 索引行：楼层区间 + 时间地点 + what + 伏笔 */
const indexNotes = [
    { seq: 1, from: 0, to: 19, time: '12-13', place: '老宅', who: ['甲'], what: '第一件事', out: '', clue: '' },
    { seq: 2, from: 240, to: 259, time: '12-14', place: '清风苑', who: ['王威'], what: '王威承诺陪秋穗办卡', out: '', clue: '未拆的信' },
];
const indexLines = notesToIndexLines(indexNotes, { maxLines: 8, maxChars: 90 });
eq('一条笔记一行', indexLines.length, 2);
ok('索引行以楼层区间开头', /^\d+-\d+ /.test(indexLines[1]), indexLines[1]);
ok('楼层区间是 1 基、带连字符', indexLines[1].startsWith('241-260 '), indexLines[1]);
ok('索引行带时间地点', indexLines[1].includes('12-14 清风苑'), indexLines[1]);
ok('索引行带 what', indexLines[1].includes('王威承诺陪秋穗办卡'), indexLines[1]);
ok('索引行带伏笔', indexLines[1].includes('伏笔:未拆的信'), indexLines[1]);
ok('单条楼层时区间不重复', /^21-21 /.test(notesToIndexLines([{ from: 20, to: 20, what: 'x' }], {})[0]), notesToIndexLines([{ from: 20, to: 20, what: 'x' }], {})[0]);
eq('按 maxLines 取最新', notesToIndexLines(indexNotes, { maxLines: 1 }).length, 1);
ok('取的是最新那条', notesToIndexLines(indexNotes, { maxLines: 1 })[0].includes('清风苑'));
const longNote = [{ from: 240, to: 259, time: '12-14', place: '很长的地点名称', what: '这是一段非常非常长的事件描述'.repeat(4), out: '结果', clue: '线索' }];
const longLine = notesToIndexLines(longNote, { maxChars: 40 })[0];
ok('超长索引不超过上限', longLine.length <= 40, String(longLine.length));
ok('超长索引仍保留楼层区间', /^\d+-\d+ /.test(longLine), longLine);
ok('超长时先丢伏笔', !longLine.includes('伏笔'), longLine);
eq('空笔记不出索引', notesToIndexLines([], {}).length, 0);

/* 按整条丢预算：绝不返回半条 */
const budgetNotes = [
    { what: '短的', time: '', place: '', who: [], out: '', clue: '' },
    { what: '很'.repeat(200), time: '', place: '', who: [], out: '', clue: '' },
];
const keptNotes = sliceNotesByBudget(budgetNotes, 40);
eq('预算够只留能装下的那条', keptNotes.length, 1);
eq('留下的是完整那条', keptNotes[0].what, '短的');
ok('成本估算与内容同量级', noteCost({ what: '一二三' }) === 11, String(noteCost({ what: '一二三' })));
eq('零预算什么都不给', sliceNotesByBudget(budgetNotes, 0).length, 0);
eq('空列表不出错', sliceNotesByBudget([], 100).length, 0);

/* 全局上限：淘 R 最低的未校对笔记，imp=5 永不淘汰，淘汰进 L4 而不是丢掉 */
const manyNotes = Array.from({ length: 5 }, (_, i) => ({
    id: `n${i}`,
    seq: i,
    from: i * 20,
    to: i * 20 + 19,
    at: i * 20,
    what: `第${i}件事`,
    out: '',
    clue: '',
    imp: i === 4 ? 5 : 3,
    conf: i === 3 ? 'confirmed' : 'unconfirmed',
    r: (4 - i) / 4,
    s: 10,
    last: i * 20,
    n: 0,
}));
const evicted = chooseNoteEvictions({ notes: manyNotes, cap: 3 });
eq('超 2 条就淘汰 2 条', evicted.evict.length, 2);
ok('淘汰的是 R 最低的未校对笔记', evicted.evict.includes('n2') && evicted.evict.includes('n1'), JSON.stringify(evicted.evict));
ok('R 最高的那条保住了', !evicted.evict.includes('n0'));
eq('淘汰后剩几条', evicted.keep, 3);
eq('没超上限就不淘汰', chooseNoteEvictions({ notes: manyNotes, cap: 5 }).evict.length, 0);
const anchored = [{ id: 'a', imp: 5, conf: 'unconfirmed', r: 0, what: '誓言' }, { id: 'b', imp: 3, conf: 'unconfirmed', r: 0.1, what: '琐事' }];
ok('imp=5 即使 R 最低也不淘汰', chooseNoteEvictions({ notes: anchored, cap: 1 }).evict[0] === 'b');
const allAnchors = [{ id: 'a', imp: 5, r: 0, what: 'x' }, { id: 'b', imp: 5, r: 0, what: 'y' }];
eq('全是永久锚点时宁可不减', chooseNoteEvictions({ notes: allAnchors, cap: 1 }).evict.length, 0);

/* 淘汰的笔记压成归档：gist 取 what，不是前 60 字 */
const archFromNote = noteToArchiveEntry(manyNotes[0]);
eq('归档 gist 取 what', archFromNote.gist, '第0件事');
eq('归档保留楼层', `${archFromNote.from}-${archFromNote.to}`, '0-19');
eq('归档保留重要度', archFromNote.imp, 3);
ok('归档带特征串', Array.isArray(archFromNote.grams) && archFromNote.grams.length > 0);
const archWithOut = noteToArchiveEntry({ what: '答应办卡', out: '次日就去', clue: '未拆的信', from: 1, to: 2 });
ok('归档会把结果一起带上', archWithOut.gist.includes('答应办卡') && archWithOut.gist.includes('次日就去'), archWithOut.gist);

/* ---------------- 阶段提示词（P1） ---------------- */

const stagePromptV2 = buildStagePrompt({ transcript: '甲: 早。\n乙: 早。', maxChars: 600 });
ok('提示词讲用途', stagePromptV2.includes('这段记忆用来做什么'), stagePromptV2.slice(0, 40));
ok('提示词要求只记读不回来的', stagePromptV2.includes('读不回来'));
ok('提示词给出行格式', stagePromptV2.includes('- [kind] 时间 | 地点 | 人物 | 发生了什么 | 结果或决定 | 伏笔'));
ok('提示词给样例', stagePromptV2.includes('- [decision] 12-14 清晨'));
ok('提示词保留 IMPORTANCE', stagePromptV2.includes('IMPORTANCE:数字'));
ok('提示词写清行数上限', stagePromptV2.includes('2–5 行'));
ok('提示词带字数预算', stagePromptV2.includes('不超过 600 字'));
ok('提示词带原文', stagePromptV2.includes('甲: 早。'));
ok('不再要求“不分点不换行”', !stagePromptV2.includes('不分点'));
ok('不再堆“不写评论”式硬规则', !stagePromptV2.includes('【不写】'));
const stagePromptTiny = buildStagePrompt({ transcript: 'x', maxChars: 20 });
ok('字数下限兜底', stagePromptTiny.includes('不超过 80 字'));
const stagePromptExtraV2 = buildStagePrompt({ transcript: 'x', maxChars: 600, extra: '关注战斗细节' });
ok('额外要求会被拼进去', stagePromptExtraV2.includes('【额外要求】关注战斗细节'));
ok('没有额外要求就不留空行标题', !buildStagePrompt({ transcript: 'x', maxChars: 600 }).includes('【额外要求】'));

/* 重要度解析仍兼容新格式（模型先写 IMPORTANCE 再写笔记行） */
const newStyleRaw = ['IMPORTANCE: 4', '- [decision] 12-14 | 屋里 | 甲 | 立誓 | 结盟 | —'].join('\n');
const parsedNew = parseStageSummary(newStyleRaw, { maxChars: 600 });
eq('新格式的重要度能解析', parsedNew.importance, 4);
ok('正文里不含重要度标记', !parsedNew.text.includes('IMPORTANCE'), parsedNew.text);
ok('正文保留笔记行', parsedNew.text.includes('[decision]'), parsedNew.text);

/* ---------------- 注入三块（P2） ---------------- */

const injNotes = [
    { seq: 1, time: '12-13', place: '老宅', who: ['甲'], what: '第一件事', out: '', clue: '' },
    { seq: 2, time: '12-14', place: '清风苑', who: ['王威'], what: '王威承诺陪秋穗办卡', out: '', clue: '未拆的信' },
];
const injFull = composeMemoryInjection({
    dashboard: ['当前目标：查清那封信', '下一步：去银行'],
    notes: injNotes,
    recalled: ['· 第1-20楼 归档里捞出来的旧事'],
    maxChars: 1400,
});
ok('注入有当前状态块', injFull.includes('【记忆·当前状态】'), injFull.slice(0, 60));
ok('注入有历史事件块', injFull.includes('【记忆·历史事件】'));
ok('注入有被提起块', injFull.includes('【记忆·被提起】'));
ok('仪表盘内容进注入', injFull.includes('当前目标：查清那封信'));
ok('索引行进注入', injFull.includes('王威承诺陪秋穗办卡'));
ok('召回内容进注入', injFull.includes('归档里捞出来的旧事'));
ok('总长不超预算', injFull.length <= 1401, String(injFull.length));
ok('块顺序：状态→历史→被提起', injFull.indexOf('当前状态') < injFull.indexOf('历史事件') && injFull.indexOf('历史事件') < injFull.indexOf('被提起'));

/* 旧格式已废弃：即便调用方仍传 legacyStages，也绝不能出现在输出里（防回归） */
const injWithLegacy = composeMemoryInjection({
    dashboard: ['当前目标'],
    notes: injNotes,
    legacyStages: [{ from: 0, to: 19, text: '旧的一段散文摘要。' }],
    maxChars: 1400,
});
ok('传了 legacyStages 也不会被渲染', !injWithLegacy.includes('旧的一段散文摘要'), injWithLegacy);
ok('传了 legacyStages 也不影响索引行', injWithLegacy.includes('王威承诺陪秋穗办卡'));
const injOnlyLegacy = composeMemoryInjection({
    legacyStages: [{ from: 0, to: 19, text: '只有旧散文。' }],
    maxChars: 1400,
});
eq('只传旧散文时产出空注入', injOnlyLegacy, '');
eq('全空时不产出注入', composeMemoryInjection({ maxChars: 1400 }), '');

const fatDash = Array.from({ length: 40 }, (_, i) => `仪表盘第${i}行内容`);
const injFatDash = composeMemoryInjection({ dashboard: fatDash, maxChars: 1400 });
const dashBlock = injFatDash.split('【记忆·历史事件】')[0];
ok('仪表盘受 450 字预算约束', dashBlock.length <= 470, String(dashBlock.length));

const fatNotes = Array.from({ length: 40 }, (_, i) => ({
    seq: i, time: '12-14', place: '清风苑', who: ['甲'], what: `第${i}条比较长的事件描述内容`, out: '', clue: '',
}));
const injFatNotes = composeMemoryInjection({ notes: fatNotes, maxChars: 1400 });
const histBlock = injFatNotes.split('【记忆·历史事件】')[1] || '';
ok('历史块受 500 字预算约束', histBlock.length <= 540, String(histBlock.length));
ok('索引行是完整行（带楼层区间）', /^\s*\d+-\d+ /m.test(histBlock), histBlock.slice(0, 40));

const injRecallBig = composeMemoryInjection({
    dashboard: fatDash,
    notes: fatNotes,
    recalled: ['这是被用户这句话触发的召回摘录，哪怕前面塞满了也必须挤进来。'],
    maxChars: 1400,
});
ok('前面塞满时召回仍能挤进来', injRecallBig.includes('被用户这句话触发的召回摘录'), injRecallBig.slice(-80));
ok('召回保留了自己的上限', injRecallBig.slice(injRecallBig.indexOf('被提起')).length <= 340);

const injSmall = composeMemoryInjection({ notes: injNotes, maxChars: 200 });
ok('总预算小时也不炸', injSmall.length <= 201, String(injSmall.length));

/* ---------------- dreaming（P3） ---------------- */

const dreamNotes = [
    { id: 'n1-0', seq: 1, from: 0, to: 19, kind: 'decision', time: '12-14', place: '清风苑', who: ['王威'], what: '王威承诺陪秋穗办卡', out: '', clue: '未拆的信', imp: 3, conf: 'unconfirmed' },
    { id: 'n1-1', seq: 1, from: 0, to: 19, kind: 'event', time: '12-14', place: '银行', who: ['秋穗'], what: '秋穗在银行排队', out: '', clue: '', imp: 2, conf: 'unconfirmed' },
];
const dreamPrompt = buildDreamPrompt({
    notes: dreamNotes,
    transcriptExcerpts: [{ from: 0, to: 19, text: '王威：下午我陪你去。' }],
    dashboard: '当前目标：办卡',
    maxChars: 600,
});
ok('dreaming 提示词带 id', dreamPrompt.includes('n1-0'), dreamPrompt.slice(0, 80));
ok('dreaming 输入用带字段名的格式', dreamPrompt.includes('id=n1-0 | kind=decision | time=12-14 | place=清风苑'), dreamPrompt.slice(0, 120));
ok('dreaming 输入保留空字段位', dreamPrompt.includes('out= |'), dreamPrompt.slice(0, 200));
ok('不再教模型“新增”条目', !dreamPrompt.includes('或新增'));
ok('明确写了不新增条目', dreamPrompt.includes('不新增条目'));
ok('dreaming 提示词教了“过时”写法', dreamPrompt.includes('过时 <id>') && dreamPrompt.includes('已被 n15 取代'));
ok('dreaming 提示词带原文片段', dreamPrompt.includes('第1-20楼'));
ok('dreaming 提示词要求两块标记', dreamPrompt.includes('## CORRECTIONS') && dreamPrompt.includes('## DASHBOARD'));
ok('dreaming 提示词解释校对理由', dreamPrompt.includes('校对'));
ok('dreaming 提示词给三种写法', dreamPrompt.includes('fix <id>') && dreamPrompt.includes('drop <id>') && dreamPrompt.includes('merge <id1>+<id2>'));
ok('dreaming 提示词带仪表盘字数', dreamPrompt.includes('不超过 600 字'));
ok('空笔记也给出占位', buildDreamPrompt({}).includes('（空）'));

/* ---- 自定义提示词模板（0.18.0） ---- */

// applyPromptTemplate：字面替换 + 空模板回落 builtin
ok('空模板返回 null（走 builtin）', applyPromptTemplate('', { TRANSCRIPT: 'x' }) === null);
ok('纯空白模板返回 null', applyPromptTemplate('  \n  ', { TRANSCRIPT: 'x' }) === null);
const filledStage = applyPromptTemplate('上文：{TRANSCRIPT}\n上限 {MAX_CHARS} 字。{EXTRA}', { TRANSCRIPT: '甲: 早', MAX_CHARS: '600', EXTRA: '关注战斗' });
ok('模板占位符被替换', filledStage.includes('甲: 早') && filledStage.includes('600') && filledStage.includes('关注战斗'));
ok('模板不含多余占位符残留', !filledStage.includes('{TRANSCRIPT}') && !filledStage.includes('{MAX_CHARS}'));
const filledPartial = applyPromptTemplate('只有 {TRANSCRIPT}，没有别的', { TRANSCRIPT: 'x', MAX_CHARS: '999', EXTRA: 'y' });
ok('模板未引用的占位符不产生残留', !filledPartial.includes('999') && !filledPartial.includes('y'));
ok('值为空字符串时占位符替换为空', !applyPromptTemplate('a{EXTRA}b', { EXTRA: '' }).includes('{EXTRA}'));
ok('值里的花括号不会被二次解析', applyPromptTemplate('{TRANSCRIPT}', { TRANSCRIPT: '{EXTRA}' }) === '{EXTRA}');

// missingPromptPlaceholders：必填占位符与 dreaming 分段标记
eq('stage 模板缺 TRANSCRIPT 被拦', missingPromptPlaceholders('stage', '没有占位符').length, 1);
eq('stage 模板齐全通过', missingPromptPlaceholders('stage', '有 {TRANSCRIPT} 就行').length, 0);
eq('dream 模板缺数据占位符被拦', missingPromptPlaceholders('dream', '{NOTES} {EXCERPTS} {DASHBOARD}\n## CORRECTIONS\n## DASHBOARD').length, 0);
ok('dream 分段标记必须独占一行才通过', missingPromptPlaceholders('dream', '{NOTES} {EXCERPTS} {DASHBOARD} ## CORRECTIONS\n## DASHBOARD').some((item) => item.includes('CORRECTIONS')));
const dreamMissing = missingPromptPlaceholders('dream', '{NOTES}');
ok('dream 缺项报出占位符与两个标记', dreamMissing.length >= 4 && dreamMissing.some((item) => item.includes('EXCERPTS')) && dreamMissing.some((item) => item.includes('DASHBOARD')) && dreamMissing.some((item) => item.includes('CORRECTIONS')), dreamMissing.join('；'));
ok('dream 缺 CORRECTIONS 标记被拦', missingPromptPlaceholders('dream', '{NOTES} {EXCERPTS} {DASHBOARD} ## DASHBOARD').some((item) => item.includes('CORRECTIONS')));
ok('dream 缺 DASHBOARD 标记被拦', missingPromptPlaceholders('dream', '{NOTES} {EXCERPTS} {DASHBOARD} ## CORRECTIONS').some((item) => item.includes('DASHBOARD')));

// buildStagePrompt / buildDreamPrompt 接受 template 且原版路径不受影响
const viaTemplate = buildStagePrompt({ transcript: '甲: 早', maxChars: 600, extra: '', template: '自定提示词。原文：{TRANSCRIPT}，上限 {MAX_CHARS}' });
ok('stage 走自定义模板', viaTemplate.startsWith('自定提示词') && viaTemplate.includes('甲: 早') && viaTemplate.includes('600'));
ok('自定义模板不含内置原版字样', !viaTemplate.includes('【这段记忆用来做什么】'));
ok('空 template 仍走内置原版', buildStagePrompt({ transcript: 'x', maxChars: 600, template: '' }).includes('【这段记忆用来做什么】'));
const dreamViaTemplate = buildDreamPrompt({
    notes: dreamNotes,
    transcriptExcerpts: [{ from: 0, to: 19, text: '王威：下午我陪你去。' }],
    dashboard: '当前目标：办卡',
    maxChars: 600,
    template: '笔记：{NOTES}\n原文：{EXCERPTS}\n状态：{DASHBOARD}\n上限 {MAX_CHARS}\n## CORRECTIONS\n## DASHBOARD',
});
ok('dream 走自定义模板', dreamViaTemplate.startsWith('笔记：') && dreamViaTemplate.includes('n1-0') && dreamViaTemplate.includes('第1-20楼') && dreamViaTemplate.includes('当前目标：办卡'));
ok('dream 自定义模板原样保留两个标记', dreamViaTemplate.includes('## CORRECTIONS') && dreamViaTemplate.includes('## DASHBOARD'));
ok('dream 空 template 仍走内置原版', buildDreamPrompt({ notes: dreamNotes }).includes('【这次要做什么】'));

// 内置原版可被完整还原（面板"查看默认/还原默认"依赖这一点）——用 core 出的同一份快照。
// 回归：0.18.0 的"查看默认 → 直接保存"被校验拦下（面板曾自切 dream 数据段，丢了必填占位符）。
// 快照必须原样通过自己的校验，否则面板一键路径就是坏的。
const { stage: builtinSnapshot, dream: dreamSnapshot } = builtinPromptTemplates();
const stageSnapshotMissing = missingPromptPlaceholders('stage', builtinSnapshot);
eq('内置原版 stage 快照能通过自己的校验', stageSnapshotMissing.length, 0);
ok('内置原版 stage 快照带 TRANSCRIPT/EXTRA 占位符', builtinSnapshot.includes('{TRANSCRIPT}') && builtinSnapshot.includes('{EXTRA}'));
const dreamSnapshotMissing = missingPromptPlaceholders('dream', dreamSnapshot);
eq('内置原版 dream 快照能通过自己的校验', dreamSnapshotMissing.length, 0);
ok('dream 快照带全部必填占位符', ['{NOTES}', '{EXCERPTS}', '{DASHBOARD}'].every((token) => dreamSnapshot.includes(token)));
ok('内置原版 dream 快照带两个分段标记', /^\s*#{1,3}\s*CORRECTIONS\s*$/im.test(dreamSnapshot) && /^\s*#{1,3}\s*DASHBOARD\s*$/im.test(dreamSnapshot));
// 快照是"可运行的模板"：替换占位符后应与 builtin 输出等价（数据段即占位符位置）
const dreamRoundTrip = applyPromptTemplate(dreamSnapshot, {
    NOTES: 'n1-0 占位',
    EXCERPTS: '第1-20楼 片段',
    DASHBOARD: '当前目标：测试',
    MAX_CHARS: String(DEFAULT_SETTINGS.maxProfileChars),
    EXTRA: '',
});
ok('dream 快照替换后含注入的数据', dreamRoundTrip.includes('n1-0 占位') && dreamRoundTrip.includes('第1-20楼 片段') && dreamRoundTrip.includes('当前目标：测试'));
ok('dream 快照替换后无占位符残留', !['{NOTES}', '{EXCERPTS}', '{DASHBOARD}', '{MAX_CHARS}'].some((token) => dreamRoundTrip.includes(token)));

const dreamRaw = [
    '## CORRECTIONS',
    'fix n1-0 | place | 清风苑二楼',
    'drop n1-1',
    '- merge n1-0+n1-9',
    '瞎写一行',
    '## DASHBOARD',
    '当前目标：查清那封信',
    '下一步：去银行',
].join('\n');
const dreamParsed = parseDreamOutput(dreamRaw);
eq('解析出两条有效 correction', dreamParsed.corrections.length, 3);eq('fix 解析字段', `${dreamParsed.corrections[0].op}|${dreamParsed.corrections[0].id}|${dreamParsed.corrections[0].field}|${dreamParsed.corrections[0].value}`, 'fix|n1-0|place|清风苑二楼');
eq('drop 解析', `${dreamParsed.corrections[1].op}|${dreamParsed.corrections[1].id}`, 'drop|n1-1');
eq('merge 解析两个 id', dreamParsed.corrections[2].ids.join('+'), 'n1-0+n1-9');
ok('DASHBOARD 块解析出来', dreamParsed.dashboard.includes('查清那封信'), dreamParsed.dashboard);
ok('DASHBOARD 不含 corrections 内容', !dreamParsed.dashboard.includes('fix '), dreamParsed.dashboard);

/* 两块独立：一块坏掉不影响另一块 */
const onlyDash = parseDreamOutput('## DASHBOARD\n只有仪表盘。');
eq('缺 CORRECTIONS 时给空数组', onlyDash.corrections.length, 0);
ok('缺 CORRECTIONS 时仪表盘照常', onlyDash.dashboard === '只有仪表盘。');
const onlyCorr = parseDreamOutput('## CORRECTIONS\ndrop n1-0');
eq('缺 DASHBOARD 时给空串', onlyCorr.dashboard, '');
eq('缺 DASHBOARD 时 corrections 照常', onlyCorr.corrections.length, 1);
eq('整块乱写也不抛错', parseDreamOutput('随便写点什么').corrections.length, 0);
eq('空输入不抛错', parseDreamOutput('').dashboard, '');
ok('【】写法也认', parseDreamOutput('【CORRECTIONS】\ndrop n1-0\n【DASHBOARD】\n状态').corrections.length === 1);
// 用 join 拼换行：源码里直接写 "CORRECTIONS:" + 换行 + "drop" 会被隐私门禁误判成盘符路径
const colonMarkers = ['CORRECTIONS:', 'drop n1-0', 'DASHBOARD:', '状态'].join('\n');
ok('单行标记也认', parseDreamOutput(colonMarkers).dashboard === '状态');

/* corrections 落到笔记上 */
const applied = applyCorrections(dreamNotes, [
    { op: 'fix', id: 'n1-0', field: 'place', value: '清风苑二楼' },
    { op: 'drop', id: 'n1-1' },
]);
eq('fix + drop 都生效', applied.notes.length, 1);
eq('地点被改对', applied.notes[0].place, '清风苑二楼');
eq('改过的笔记标记已校对', applied.notes[0].conf, 'confirmed');
eq('applied 计数', applied.applied, 2);
eq('原数组没被改动', dreamNotes[0].place, '清风苑');

const skippedFix = applyCorrections(dreamNotes, [
    { op: 'fix', id: '不存在', field: 'place', value: 'x' },
    { op: 'fix', id: 'n1-0', field: '不认识的字段', value: 'x' },
    { op: 'fix', id: 'n1-0', field: 'place', value: '' },
    { op: 'drop', id: '也不存在' },
    { op: 'unknown', id: 'n1-0' },
]);
eq('对不上的都进 skipped', skippedFix.skipped.length, 5);
eq('不该改的没改', skippedFix.notes[0].place, '清风苑');
ok('skipped 带原因', skippedFix.skipped.every((item) => typeof item.reason === 'string' && item.reason.length > 0));

const merged = applyCorrections(dreamNotes, [{ op: 'merge', ids: ['n1-0', 'n1-1'] }]);
eq('合并后只剩一条', merged.notes.length, 1);
ok('合并保留两边内容', merged.notes[0].what.includes('承诺') && merged.notes[0].what.includes('排队'), merged.notes[0].what);
eq('合并取较高重要度', merged.notes[0].imp, 3);
ok('合并去重人物', merged.notes[0].who.length === 2, JSON.stringify(merged.notes[0].who));
const badMerge = applyCorrections(dreamNotes, [{ op: 'merge', ids: ['n1-0', 'nope'] }]);
eq('合并缺失 id 时跳过', badMerge.skipped.length, 1);
eq('合并失败不动笔记', badMerge.notes.length, 2);
const sameMerge = applyCorrections(dreamNotes, [{ op: 'merge', ids: ['n1-0', 'n1-0'] }]);
eq('自己和自己合并不算', sameMerge.skipped.length, 1);

/* 必修 4：drop / merge 要把被删的原对象交出来（宿主拿去落 L4） */
const dropped = applyCorrections(dreamNotes, [{ op: 'drop', id: 'n1-1' }]);
eq('drop 把原对象放进 removed', dropped.removed.length, 1);
eq('removed 里就是被删的那条', dropped.removed[0].id, 'n1-1');
eq('removed 保留原内容', dropped.removed[0].what, '秋穗在银行排队');
ok('removed 能直接过 noteToArchiveEntry', noteToArchiveEntry(dropped.removed[0]).gist.includes('排队'));
const mergedRemoved = applyCorrections(dreamNotes, [{ op: 'merge', ids: ['n1-0', 'n1-1'] }]);
eq('merge 把被并掉的原对象放进 removed', mergedRemoved.removed.length, 1);
eq('merge 的 removed 是第二条', mergedRemoved.removed[0].id, 'n1-1');
eq('操作失败时 removed 为空', applyCorrections(dreamNotes, [{ op: 'drop', id: '不存在' }]).removed.length, 0);
eq('fix 不进 removed', applyCorrections(dreamNotes, [{ op: 'fix', id: 'n1-0', field: 'place', value: '别处' }]).removed.length, 0);

/* 必修 3：confirm —— 没改动的笔记也要能被标成"核对过" */
const confirmParse = parseDreamOutput(['## CORRECTIONS', 'confirm n1-0 n1-1', '## DASHBOARD', '状态'].join('\n'));
eq('confirm 解析成 op', confirmParse.corrections[0].op, 'confirm');
eq('confirm 收多个 id', confirmParse.corrections[0].ids.join(','), 'n1-0,n1-1');
const confirmOne = applyCorrections(dreamNotes, [{ op: 'confirm', ids: ['n1-0'] }]);
eq('confirm 后标记已校对', confirmOne.notes[0].conf, 'confirmed');
eq('confirm 不改内容', confirmOne.notes[0].what, '王威承诺陪秋穗办卡');
eq('confirm 不动其它条', confirmOne.notes[1].conf, 'unconfirmed');
const confirmMulti = applyCorrections(dreamNotes, [{ op: 'confirm', ids: ['n1-0', 'n1-1'] }]);
eq('confirm 一次确认多条', confirmMulti.applied, 2);
eq('对不上的 confirm 进 skipped', applyCorrections(dreamNotes, [{ op: 'confirm', ids: ['nope'] }]).skipped[0].reason, 'no-note');
const confirmThenPrune = promoteAndPrune(confirmOne.notes, '当前状态：王威承诺陪秋穗办卡。');
eq('confirm 过的笔记能被下推', confirmThenPrune.removed.length, 1);
eq('下推的正是那条', confirmThenPrune.removed[0].id, 'n1-0');
eq('kind 改动走归一', applyCorrections(dreamNotes, [{ op: 'fix', id: 'n1-0', field: 'kind', value: '伏笔' }]).notes[0].kind, 'clue');
eq('who 改动拆数组', applyCorrections(dreamNotes, [{ op: 'fix', id: 'n1-0', field: 'who', value: '甲、乙' }]).notes[0].who.length, 2);

/* B5：fix 分支也受同一套字段上限约束 */
const quoted = applyCorrections(dreamNotes, [{ op: 'fix', id: 'n1-0', field: 'quote', value: 'Q'.repeat(200) }]);
ok('fix quote 200 字落库不超 40', quoted.notes[0].quote.length <= NOTE_FIELD_LIMITS.quote, String(quoted.notes[0].quote.length));
const fatWhatFix = applyCorrections(dreamNotes, [{ op: 'fix', id: 'n1-0', field: 'what', value: 'W'.repeat(500) }]);
ok('fix what 超长也被裁', fatWhatFix.notes[0].what.length <= NOTE_FIELD_LIMITS.what, String(fatWhatFix.notes[0].what.length));
const fatWhoFix = applyCorrections(dreamNotes, [{ op: 'fix', id: 'n1-0', field: 'who', value: '甲、乙、丙、丁、戊、己' }]);
eq('fix who 最多 4 项', fatWhoFix.notes[0].who.length, 4);

/* 上提后剪枝 */
const pruneNotes = [
    { id: 'a', what: '王威承诺陪秋穗办卡', conf: 'confirmed', imp: 3 },
    { id: 'b', what: '已经被剧情作废的旧约定', conf: 'confirmed', imp: 2 },
    { id: 'c', what: '王威立下的誓言', conf: 'confirmed', imp: 5 },
    { id: 'd', what: '没校对过的猜测', conf: 'unconfirmed', imp: 3 },
];
const pruned = promoteAndPrune(pruneNotes, '当前状态：王威承诺陪秋穗办卡，下一步去银行。');
eq('被仪表盘吸收的那条删掉', pruned.removed.length, 1);
eq('removed 是被删的笔记对象而不是 id', pruned.removed[0].id, 'a');
eq('被删对象带着原文信息，够写进归档', pruned.removed[0].what, '王威承诺陪秋穗办卡');
ok('被删对象能直接过 noteToArchiveEntry', noteToArchiveEntry(pruned.removed[0]).gist.includes('王威承诺'));
eq('剩下的条数', pruned.notes.length, 3);
ok('imp=5 的誓言永不删', pruned.notes.some((note) => note.id === 'c'));
ok('没校对过的保留', pruned.notes.some((note) => note.id === 'd'));
ok('没有出现在仪表盘里的保留', pruned.notes.some((note) => note.id === 'b'));
eq('仪表盘为空时什么都不删', promoteAndPrune(pruneNotes, '').removed.length, 0);
eq('空笔记不出错', promoteAndPrune([], '状态').removed.length, 0);

/* ---------------- store 的笔记通道（必修 1） ---------------- */
/* store 依赖宿主的 getContext；这里塞一个假的 globalThis.SillyTavern，验证守卫语义 */
let savedTimes = 0;
const fakeCtx = {
    chat: [{ mes: 'hi' }],
    chatMetadata: { variables: {} },
    getCurrentChatId: () => 'chat-a',
    saveMetadataDebounced: () => { savedTimes += 1; },
};
globalThis.SillyTavern = { getContext: () => fakeCtx };
bindChat();
eq('没有笔记时读到空数组', readNotes().length, 0);
ok('有聊天时写入成功', writeNotes([{
    id: 'n1-0', seq: 1, from: 0, to: 19, at: 0, kind: 'decision',
    time: '12-14', place: '清风苑', who: ['王威'], what: '王威承诺陪秋穗办卡',
    out: '答应办卡', quote: '', clue: '未拆的信', imp: 3, conf: 'unconfirmed',
}]) === true);
eq('写完读回一条', readNotes().length, 1);
eq('字段原样回来', readNotes()[0].what, '王威承诺陪秋穗办卡');
eq('id 原样回来', readNotes()[0].id, 'n1-0');
eq('写笔记会触发一次防抖保存', savedTimes, 1);
/* 变量可能被手改/别家扩展写坏：读侧也要夹紧 */
fakeCtx.chatMetadata.variables.mem_notes = [{ id: 'x', what: 'W'.repeat(500), quote: 'Q'.repeat(200) }];
ok('读侧把超长字段夹紧', readNotes()[0].what.length <= NOTE_FIELD_LIMITS.what && readNotes()[0].quote.length <= NOTE_FIELD_LIMITS.quote);
/* v4 老数据：有 notes、没有 stages，必须能正常读（这是"不做兼容读取"的边界） */
fakeCtx.chatMetadata.variables = {
    mem_meta: { v: 4, cursor: 20, stageSeq: 1, profileAt: 0 },
    mem_notes: [{ id: 'n1-0', seq: 1, from: 0, to: 19, what: 'v4 时期写下的笔记', imp: 3, conf: 'unconfirmed' }],
};
eq('v4 数据没有 mem_stages 也能读', readNotes().length, 1);
eq('v4 笔记内容完整', readNotes()[0].what, 'v4 时期写下的笔记');
eq('readMemory 也返回 notes', readMemory().notes.length, 1);
eq('v4 数据不被判成旧格式', isLegacyChat(4), false);
eq('v4 数据里有笔记，按可读处理', isSupportedSchema(4), true);
/* 旧格式写入通道已关闭：传 stages 也不会落盘（唯一例外是 /mem rebuild 的删除动作） */
fakeCtx.chatMetadata.variables = {};
ok('写入时不接受 stages', writeMemory({ notes: [], stages: [{ from: 0, to: 19, text: '旧散文' }] }) === true);
eq('mem_stages 没有被写进变量', fakeCtx.chatMetadata.variables.mem_stages, undefined);
eq('笔记键仍然照写', Array.isArray(fakeCtx.chatMetadata.variables.mem_notes), true);
/* 切换聊天：读到的是新聊天的数据 */
fakeCtx.chatMetadata.variables = {};
fakeCtx.getCurrentChatId = () => 'chat-b';
bindChat();
eq('换聊天后读到的是新聊天的数据', readNotes().length, 0);
/* 守卫：聊天被切走（未重新 bind）时拒绝写 */
fakeCtx.getCurrentChatId = () => 'chat-c';
eq('聊天被切走时拒绝写', writeNotes([{ what: '不该落盘' }]), false);
/* 没有聊天时读空、写 false */
const prevChatList = fakeCtx.chat;
fakeCtx.chat = [];
eq('没有聊天时读返回空', readNotes().length, 0);
eq('没有聊天时拒绝写', writeNotes([{ what: 'x' }]), false);
fakeCtx.chat = prevChatList;
delete globalThis.SillyTavern;

/* 笔记下沉：只看"还需不需要被检索"，不看"有没有被总结过" */
const foldRows = [
    { id: 'hot', r: 0.9, imp: 3 },
    { id: 'cold', r: 0.1, imp: 3 },
    { id: 'anchor', r: 0.01, imp: 5 },
    { id: 'retired', r: 0.05, imp: 3, retired: true },
    { id: 'edge', r: 0.25, imp: 3 },
    { id: 'na', r: Number.NaN, imp: 3 },
    { r: 0.01, imp: 3 },
];
const folded = chooseNoteFolds(foldRows, { coldR: 0.25, anchorImp: 5 });
ok('返回的是 Set', folded instanceof Set);
eq('只折 R 低于阈值的那条', [...folded].join(','), 'cold');
ok('R 高于阈值不下沉', !folded.has('hot'));
ok('imp=5 即使 R 极低也不下沉', !folded.has('anchor'));
ok('retired 不下沉', !folded.has('retired'));
ok('R 正好等于阈值不下沉', !folded.has('edge'));
ok('缺 id 的脏行被跳过', folded.size === 1);
eq('空数组返回空 Set', chooseNoteFolds([], { coldR: 0.25 }).size, 0);
eq('全部 R 高时什么都不折', chooseNoteFolds([{ id: 'a', r: 0.9, imp: 3 }, { id: 'b', r: 0.8, imp: 3 }], { coldR: 0.25 }).size, 0);
eq('anchorImp 可配置（4 时 imp4 也不下沉）', chooseNoteFolds([{ id: 'x', r: 0, imp: 4 }], { coldR: 0.25, anchorImp: 4 }).size, 0);
eq('阈值用默认 coldR 时生效', chooseNoteFolds([{ id: 'y', r: 0.01, imp: 3 }]).size, 1);
eq('默认锚点是 5', NOTE_ANCHOR_IMP, 5);
eq('judgement 不依赖 conf（没校对过也可能该下沉）', chooseNoteFolds([{ id: 'z', r: 0, imp: 3, conf: 'unconfirmed' }], { coldR: 0.25 }).size, 1);

/* 软上限下沉：不只靠 R 掉下去，规模也要兜住 */
const capRows = [
    { id: 'a', r: 0.9, imp: 3 },
    { id: 'b', r: 0.2, imp: 3 },
    { id: 'c', r: 0.5, imp: 3 },
    { id: 'd', r: 0.1, imp: 3 },
    { id: 'e', r: 0.3, imp: 3 },
];
eq('不超 cap 时返回空 Set', chooseNoteFoldsByBudget(capRows, { cap: 5 }).size, 0);
eq('超 cap 正好等于 cap 时也返回空', chooseNoteFoldsByBudget(capRows, { cap: 6 }).size, 0);
const capFolded = chooseNoteFoldsByBudget(capRows, { cap: 2 });
eq('超 3 条就折最冷 3 条', [...capFolded].sort().join(','), 'b,d,e');
ok('折的是 r 最低的那几条', capFolded.has('d') && capFolded.has('b') && capFolded.has('e'));
ok('热的那条不折', !capFolded.has('a'));
const anchorColdest = [{ id: 'anchor', r: 0, imp: 5 }, { id: 'x', r: 0.1, imp: 3 }, { id: 'y', r: 0.2, imp: 3 }];
const anchorSkipped = chooseNoteFoldsByBudget(anchorColdest, { cap: 2 });
ok('最冷的是锚点就跳过它选次冷', !anchorSkipped.has('anchor') && anchorSkipped.has('x'), JSON.stringify([...anchorSkipped]));
const allAnchorRows = [{ id: 'a1', r: 0, imp: 5 }, { id: 'a2', r: 0, imp: 5 }, { id: 'a3', r: 0, imp: 5 }];
eq('全是锚点时宁可不折（允许超 cap）', chooseNoteFoldsByBudget(allAnchorRows, { cap: 2 }).size, 0);
const retiredSkip = [{ id: 'r1', r: 0, imp: 3, retired: true }, { id: 'r2', r: 0.1, imp: 3 }, { id: 'r3', r: 0.2, imp: 3 }];
ok('retired 不参与预算淘汰', !chooseNoteFoldsByBudget(retiredSkip, { cap: 2 }).has('r1'));
const tieRows = [{ id: 'c', r: 0.1, imp: 3 }, { id: 'a', r: 0.1, imp: 3 }, { id: 'b', r: 0.1, imp: 3 }];
eq('同 r 时按 id 兜底（超 1 条就折 id 最小的）', [...chooseNoteFoldsByBudget(tieRows, { cap: 2 })].join(','), 'a');
const tieShuffled = [tieRows[2], tieRows[0], tieRows[1]];
eq('输入顺序不影响结果', [...chooseNoteFoldsByBudget(tieShuffled, { cap: 2 })].join(','), 'a');
ok('默认 cap 取 NOTE_SOFT_CAP', chooseNoteFoldsByBudget(Array.from({ length: 41 }, (_, i) => ({ id: `n${i}`, r: i / 100, imp: 3 }))).size === 1);
const overlapFold = new Set([...chooseNoteFolds(capRows, { coldR: 0.25 }), ...chooseNoteFoldsByBudget(capRows, { cap: 2 })]);
ok('两种下沉判据可重叠，宿主并集去重', overlapFold.size >= 3);

/* 过时下沉：LLM 判的，锚点仍是例外 */
const staleRows = [{ id: 's1', imp: 3 }, { id: 's2', imp: 5 }, { id: 's3', imp: 3, retired: true }];
const staleSet = chooseStaleFolds(staleRows);
ok('过时的笔记可下沉', staleSet.has('s1'));
ok('锚点不因过时沉下去', !staleSet.has('s2'));
ok('retired 也不动', !staleSet.has('s3'));
eq('空输入返回空 Set', chooseStaleFolds([]).size, 0);
const staleMatched = matchStaleIds([{ id: 's1', what: '旧结论' }, { id: 's2', what: '另一条' }], ['s1', '不存在', 's1']);
eq('对上的过时 id 交回笔记对象', staleMatched.rows.length, 1);
eq('对不上的单列成 unknown', staleMatched.unknown.join(','), '不存在');
eq('重复 id 不重复上报', staleMatched.unknown.length, 1);

/* 下沉后还能不能被打捞：gist 取 what，grams 取 what+out+clue 的联合 */
const foldTarget = { id: 'f1', seq: 2, from: 240, to: 259, at: 250, what: '王威承诺陪秋穗办卡', out: '答应次日', clue: '未拆的信', imp: 3, s: 40, last: 250, n: 1 };
const foldEntry = noteToArchiveEntry(foldTarget);
ok('归档 gist 以 what 为主', foldEntry.gist.startsWith('王威承诺陪秋穗办卡'), foldEntry.gist);
ok('归档 gist 覆盖 what / out / clue', foldEntry.gist.includes('王威承诺陪秋穗办卡') && foldEntry.gist.includes('答应次日') && foldEntry.gist.includes('未拆的信'), foldEntry.gist);
ok('归档 gist 不超过 60 字', foldEntry.gist.length <= 60, String(foldEntry.gist.length));
const longGistNote = noteToArchiveEntry({ what: '很'.repeat(200), out: '结果', clue: '', from: 1, to: 2 });
ok('超长笔记的 gist 也 ≤60', longGistNote.gist.length <= 60, String(longGistNote.gist.length));
ok('归档 grams 覆盖 what 的词', foldEntry.grams.includes('王威'));
ok('归档 grams 也覆盖 out/clue 的词', buildGrams(foldEntry.gist, 200).length <= foldEntry.grams.length);
const foldQuery = makeQuery('未拆的信');
ok('下沉后仍能被检索命中', matchRows([{ id: 'f1', item: foldEntry, r: 0.2, tier: 'cold' }], foldQuery, { limit: 2, minScore: 2 }).length > 0);

/* 过时行：单独收进 stale，不混进 corrections */
const staleParsed = parseDreamOutput(['## CORRECTIONS', '过时 n12: 已被 n15 取代', '过时 n13', 'fix n12 | place | 别处', '## DASHBOARD', '状态'].join('\n'));
eq('过时行被收进 stale', staleParsed.stale.join(','), 'n12,n13');
eq('过时行不混进 corrections', staleParsed.corrections.length, 1);
eq('同块里的 fix 照常解析', staleParsed.corrections[0].op, 'fix');
eq('没有过时行时 stale 为空数组', parseDreamOutput('## DASHBOARD\n状态').stale.length, 0);
eq('空输入时 stale 也是空数组', parseDreamOutput('').stale.length, 0);
eq('applyCorrections 不处理 stale（它只吃 corrections）', applyCorrections(dreamNotes, staleParsed.corrections).notes.length, 2);

/* ---------------- 汇总 ---------------- */

if (failures.length) {
    console.error(`\n✗ ${failures.length}/${checks} 项未通过：`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
} else {
    console.log(`✓ 全部 ${checks} 项通过`);
}
