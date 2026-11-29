/**
 * 记忆分层 · Memory Layers
 *
 * 四层不是四份数据，而是**同一个记忆池的四种深度**：
 *   L1 工作记忆：最近 recentKeep 楼原文，不存储、不处理。
 *   L2 阶段摘要：每满 chunkSize 楼做一次总结 → mem_stages。
 *   L3 核心档案：每新增 profileEvery 段合并一次，按五个小节存 → mem_profile.items。
 *   L4 归档索引：可检索度掉到冷阈值的条目折成「楼层区间 + 索引」→ mem_archive。
 *
 * 每条记忆都带衰减状态：s（稳定度，单位楼）、last（上次被提起的楼）、n（被提起次数）。
 *   R = 2^(-Δ/s)        当前可检索度，Δ = 当前楼 - last
 *   R ≥ 0.5   浅层：常驻注入
 *   0.25 ≤ R  中层：有预算就注入
 *   R < 0.25  深层：折成索引，只保留楼层地址；被当前输入命中时按楼层回原文捞回来
 *
 * 被提起一次：
 *   s ← s × (1 + gain × (1 - R))，last ← 当前楼
 * 沉得越深（R 越低）救回来时加固越多，所以「提得越多、沉得越慢」。
 * 已经在浅层的条目不重复加固，否则每轮都注入会让 s 无限膨胀。
 *
 * 目标运行版本：SillyTavern 1.18.0（manifest.minimum_client_version）。
 * 宿主接入：getContext 走 globalThis.SillyTavern（见 core/host.js），
 * 其余能力从 '/script.js' 的命名导出取。
 */

import { extension_prompt_roles, extension_prompt_types, isGenerating as hostIsGenerating } from '/script.js';
import {
    clampParamValue,
    DEFAULT_SETTINGS,
    EXT_ID,
    FAILURE_COOLDOWN_MS,
    FLOAT_LIMITS,
    GENERATION_STALE_MS,
    HOT_R,
    LIMITS,
    MAX_ARCHIVE_ENTRIES,
    MAX_CHUNKS_PER_TICK,
    MAX_CONSECUTIVE_FAILURES,
    PROFILE_SECTIONS,
    PROMPT_KEY,
    RECALL_MIN_SCORE,
} from './core/constants.js';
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
    isFoldedFloor,
    nextCatchUpStep,
    planRun,
    pickFabStateKey,
    progressOf,
    retryProgress,
    selectNextChunk,
    sortByFloor,
} from './core/layers.js';
import { runQuietPrompt } from './core/llm.js';
import { getContext } from './core/host.js';
import {
    SUMMARY_API_DEFAULTS,
    describeEndpoint,
    listModels,
    normalizeSummaryApi,
    requestCompletion,
    testSummaryApi,
} from './core/summary-api.js';
import { createSummaryApiPanel } from './ui/summary-api-panel.js';
import {
    buildProfilePrompt,
    buildStagePrompt,
    buildTranscript,
    cleanSummary,
    fitProfileSections,
    isUiNotice,
    parseProfileSections,
    parseStageSummary,
    pickQueryText,
} from './core/prompt.js';
import { annotate, byRetrievability, elapsed, isAnchor, purgeForgotten, rankForInjection, recall, retrievability, stabilityOf } from './core/salience.js';
import { bindChat, clearMemory, hasChat, readHiddenFloors, readMemory, writeHiddenFloors, writeMemory } from './core/store.js';
import { abortError, buildGrams, clampFloat, clampInt, clipText, flattenText, isAbortError } from './core/util.js';

const LOG = `[${EXT_ID}]`;

/**
 * 注入块开头写给模型看的读法。
 * 这是「情报更新」在提示词侧的处理：让模型知道档案是现状、历史条目是旧影，
 * 同一件事冲突时按楼层更晚的为准，而不是把两条并列当成都在生效。
 */
const PREAMBLE = '（记忆读法：核心档案是现在的状态；历史事件与「被提起」是当时的记录，'
    + '可能与现状不同；同一件事以楼层更晚的为准。）';

/** @type {HTMLElement|null} */
let panel = null;
/** @type {HTMLElement|null} 总结模型面板 */
let apiPanel = null;
/** 正在进行的自定义 API 请求，禁用扩展时中断 */
let summaryAbort = null;
/** @type {Array<[string, Function]>} 已注册的事件监听，onDisable 时逐个摘掉 */
let listeners = [];
/** 正在跑整理流程 */
let running = false;
/** 宿主是否在生成（防止和用户抢同一个模型通道） */
let generating = false;
/** 宿主开始生成的时间，用于识别「ENDED 事件丢了」的卡死 */
let generatingAt = 0;
/** 扩展已被禁用 */
let disposed = false;
/** 失败冷却截止时间 */
let pausedUntil = 0;
/** 连续失败次数 */
let failures = 0;
/** 连续失败后暂停自动整理（不写进设置，避免偷偷改用户配置） */
let halted = false;
/** 用户点了「中止」：本次流程在下一个检查点抛 AbortError */
let abortRequested = false;
/** 正在等重试的那一段：{ attempt, total, until }，悬浮按钮用它显示"第几次" */
let retryState = null;
/** 事件触发的整理防抖定时器 */
let scheduleTimer = null;

/** 追平模式的下一轮定时器（与 scheduleTimer 分开，互不覆盖）。 */
let catchUpTimer = null;

/** 是否正在追平（面板显示用）。 */
let catchUpActive = false;

/** 用户点了「停止追平」：挡住后续所有追平轮次，直到下次手动触发。 */
let catchUpHalt = false;

/** 当前由本扩展隐藏、不进提示词的楼层数（面板显示用）。 */
let hiddenCount = 0;
/** Slash 命令只注册一次 */
let commandRegistered = false;

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

/**
 * 取本扩展的设置对象，缺的字段补默认值（不覆盖用户已有值）。
 * @returns {Record<string, any>}
 */
function settings() {
    const ctx = getContext();
    const root = ctx.extensionSettings;
    if (!root[EXT_ID] || typeof root[EXT_ID] !== 'object') root[EXT_ID] = {};
    const store = root[EXT_ID];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (!Object.hasOwn(store, key)) store[key] = value;
    }
    return store;
}

/**
 * 读取并把整数项夹进合法区间。
 * @param {string} key
 * @returns {number}
 */
function num(key) {
    const store = settings();
    const range = LIMITS[key];
    if (!range) return Number(store[key]) || 0;
    const value = clampInt(store[key], range[0], range[1], DEFAULT_SETTINGS[key]);
    store[key] = value;
    return value;
}

/**
 * 读取并把浮点项夹进合法区间。
 * @param {string} key
 * @returns {number}
 */
function float(key) {
    const store = settings();
    const range = FLOAT_LIMITS[key];
    if (!range) return Number(store[key]) || 0;
    const value = clampFloat(store[key], range[0], range[1], DEFAULT_SETTINGS[key]);
    store[key] = value;
    return value;
}

/** 衰减引擎需要的参数快照。 */
function salienceSettings() {
    return {
        halfLife: num('halfLife'),
        hot: HOT_R,
        cold: float('coldR'),
        gain: float('recallGain'),
        maxStability: num('maxStability'),
    };
}

/**
 * 总结模型配置（读-归一化-写回，保证缺字段也能用）。
 * @returns {ReturnType<typeof normalizeSummaryApi>}
 */
function summaryApiConfig() {
    const store = settings();
    if (!store.summaryApi || typeof store.summaryApi !== 'object') store.summaryApi = { ...SUMMARY_API_DEFAULTS };
    const config = normalizeSummaryApi(store.summaryApi);
    store.summaryApi = config;
    return config;
}

/** 是否跟随酒馆当前模型（true 时用 generateQuietPrompt）。 */
function usingHostApi() {
    return summaryApiConfig().mode !== 'custom';
}

/**
 * 跑一次总结生成：跟随酒馆就走 quiet prompt，自定义就走独立接口。
 * 外面统一裹一层 withRetry，所以这里只负责单次尝试。
 * @param {string} prompt
 * @returns {Promise<string>}
 */
async function runSummaryPrompt(prompt) {
    const config = summaryApiConfig();
    const text = config.mode !== 'custom'
        ? await runQuietPrompt(prompt, { signal: summaryAbort?.signal })
        : (await requestCompletion(
            config,
            [{ role: 'user', content: String(prompt || '') }],
            { signal: summaryAbort?.signal },
        )).text;

    if (abortRequested) throw abortError();
    // 空回复也算一次失败尝试：由 withRetry 决定要不要再来一次，
    // 避免「模型返回一句话都没写」被当成成功、静默丢一段记忆。
    if (!String(text || '').trim()) throw new Error('模型返回空内容');
    return text;
}

function persistSettings() {
    try {
        getContext().saveSettingsDebounced?.();
    } catch (error) {
        console.warn(LOG, '保存设置失败', error);
    }
}

function toast(kind, message) {
    const fn = globalThis.toastr?.[kind];
    if (typeof fn === 'function') fn(message, '记忆分层');
    else console.log(LOG, message);
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function chatIdentity() {
    const ctx = getContext();
    return `${ctx.chatId ?? ''}|${ctx.groupId ?? ''}|${ctx.characterId ?? ''}`;
}

function currentFloor() {
    const chat = getContext().chat;
    return Math.max(0, (Array.isArray(chat) ? chat.length : 0) - 1);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 可中断的等待：把长等待切成小片，每片之间检查一次中止。
 * 否则点了「中止」还要等满 retryDelayMs 才有反应。
 * @param {number} ms
 */
async function sleepWithAbort(ms) {
    const end = Date.now() + Math.max(0, Math.trunc(Number(ms) || 0));
    while (Date.now() < end) {
        if (abortRequested) throw abortError();
        await sleep(Math.min(120, Math.max(1, end - Date.now())));
    }
}

/**
 * 宿主是否真的在生成。
 *
 * 以前只信自己的事件标记，实测会卡死：生成中途切走会话时，GENERATION_ENDED 不会送到，
 * 标记就一直是 true，之后每次整理都回「宿主正在生成」。所以先问宿主本体，
 * 它说不在生成就以它为准；只有拿不到时才退回自己的标记 + 超时兜底。
 */
function hostBusy() {
    try {
        if (typeof hostIsGenerating === 'function' && !hostIsGenerating()) {
            if (generating) {
                generating = false;
                generatingAt = 0;
            }
            return false;
        }
    } catch (error) {
        console.debug(LOG, '读取宿主生成状态失败，退回事件标记', error);
    }
    if (!generating) return false;
    if (Date.now() - generatingAt > GENERATION_STALE_MS) {
        generating = false;
        return false;
    }
    return true;
}

const stageId = (item) => `s:${item?.seq || `${item?.from}-${item?.to}`}`;
const archiveId = (item) => `a:${item?.seq || `${item?.from}-${item?.to}`}`;
const profileId = (item) => `p:${item?.name}`;

/**
 * 给三条来源的条目统一算出 R 与深度。
 * @param {ReturnType<typeof readMemory>} memory
 * @param {number} floor
 * @param {ReturnType<typeof salienceSettings>} sal
 * @returns {{stages:any[], archive:any[], profile:any[]}}
 */
function buildRows(memory, floor, sal) {
    return {
        stages: memory.stages.filter((item) => !item.retired)
            .map((item) => ({ ...annotate({ item, id: stageId(item), floor, settings: sal }), kind: 'stage' })),
        archive: memory.archive.filter((item) => !item.retired)
            .map((item) => ({ ...annotate({ item, id: archiveId(item), floor, settings: sal }), kind: 'archive' })),
        // 档案是聚合层，不设永久锚点（重要度只影响它的初始稳定度）
        profile: memory.profile.items.filter((item) => !item.retired)
            .map((item) => ({ ...annotate({ item, id: profileId(item), floor, settings: sal }), kind: 'profile', anchor: false })),
    };
}

/** 档案小节按固定顺序排（认不出的名字排到最后）。 */
function sortProfile(rows) {
    const order = (name) => {
        const index = PROFILE_SECTIONS.indexOf(String(name || ''));
        return index === -1 ? PROFILE_SECTIONS.length : index;
    };
    return [...rows].sort((a, b) => order(a.item?.name) - order(b.item?.name));
}

/* ------------------------------------------------------------------ */
/* 注入提示词                                                          */
/* ------------------------------------------------------------------ */

function applyInjection(text) {
    const ctx = getContext();
    try {
        if (!text) {
            // 直接删键，比写空串干净：写空串会把 position 变成 NaN
            if (ctx.extensionPrompts) delete ctx.extensionPrompts[PROMPT_KEY];
            return;
        }
        ctx.setExtensionPrompt(
            PROMPT_KEY,
            text,
            extension_prompt_types.IN_CHAT,
            num('depth'),
            false,
            extension_prompt_roles.SYSTEM,
        );
    } catch (error) {
        console.warn(LOG, '注入记忆失败', error);
    }
}

/**
 * 按归档条目记录的楼层区间，回原聊天里把原文捞出来（这就是「按图索骥」）。
 * @param {{from:number, to:number}} entry
 * @returns {string}
 */
function recallExcerpt(entry) {
    const budget = num('recallChars');
    const chat = getContext().chat;
    const start = Math.max(0, Math.trunc(Number(entry?.from) || 0));
    const end = Math.min(chat.length - 1, Math.trunc(Number(entry?.to) || 0));
    /** @type {string[]} */
    const parts = [];
    let length = 0;
    for (let i = start; i <= end && length < budget; i += 1) {
        const message = chat[i];
        if (!message || isUiNotice(message)) continue;
        const text = flattenText(message.mes);
        if (!text) continue;
        parts.push(text);
        length += text.length + 1;
    }
    return clipText(parts.join(' '), budget);
}

/** 被提起的条目该显示什么：活着的阶段用摘要，折叠过的按楼层回原文。 */
function recallTextOf(row) {
    if (row.kind === 'archive') return recallExcerpt(row.item);
    return String(row.item?.text || '');
}

/**
 * 把加固结果写回三个容器。
 * @param {Map<string, object>} boosted
 */
function persistBoosts(boosted) {
    const memory = readMemory();
    const stages = memory.stages.map((item) => boosted.get(stageId(item)) || item);
    const archive = memory.archive.map((item) => boosted.get(archiveId(item)) || item);
    const items = memory.profile.items.map((item) => boosted.get(profileId(item)) || item);
    writeMemory({ stages, archive, profile: { at: memory.profile.at, items } });
}

/**
 * 按当前聊天重新计算并写入注入块。同时完成「打捞即提起」的加固。
 * @returns {string}
 */
function refreshInjection() {
    if (!settings().enabled || !hasChat()) {
        applyInjection('');
        return '';
    }
    try {
        const sal = salienceSettings();
        const floor = currentFloor();
        const memory = readMemory();
        const rows = buildRows(memory, floor, sal);
        const query = makeQuery(pickQueryText(getContext().chat, 2, 400));

        // 只有沉下去、且不是「刻骨铭心」的才需要打捞；浅层本来就在注入里，重复命中也不加固
        const deepRows = [
            ...rows.archive.filter((row) => row.tier !== 'hot' && !row.anchor),
            ...rows.stages.filter((row) => row.tier !== 'hot' && !row.anchor),
            ...rows.profile.filter((row) => row.tier !== 'hot' && !row.anchor),
        ];
        const matches = matchRows(deepRows, query, { limit: num('recallLimit'), minScore: RECALL_MIN_SCORE });

        const boosted = new Map();
        const recalled = matches.map(({ row, score }) => {
            const next = recall(row.item, { floor, r: row.r, gain: sal.gain, maxStability: sal.maxStability, halfLife: sal.halfLife });
            boosted.set(row.id, next);
            return { row: { ...row, item: next, r: 1, tier: 'hot' }, score };
        });
        if (boosted.size) persistBoosts(boosted);

        const recalledIds = new Set(recalled.map(({ row }) => row.id));

        const profileLines = sortProfile(rows.profile.filter((row) => row.tier === 'hot' || row.anchor || recalledIds.has(row.id)))
            .map((row) => `【${row.item.name}】${boosted.get(row.id)?.text ?? row.item.text}`);

        // 选谁进提示词看可检索度，但渲染必须按楼层升序——否则被加固的旧事会排在新事前面
        const chosenStages = rankForInjection(
            rows.stages.filter((row) => (row.tier !== 'cold' || row.anchor) && !recalledIds.has(row.id)),
        ).slice(0, num('keepStages'));
        const stageLines = sortByFloor(chosenStages).map((row) => memoryLine(row.item, row.item.text));

        const recallLines = recalled.map(({ row }) => `${memoryLine(row.item, recallTextOf(row))}（当时记录）`);

        const text = composeInjection({
            preamble: PREAMBLE,
            blocks: [
                { title: '[记忆·当前状态]', lines: profileLines },
                { title: '[记忆·历史事件]', lines: stageLines },
                { title: '[记忆·被提起]', lines: recallLines },
            ],
            maxChars: num('maxInjectChars'),
            // 给「被提起」留够一条摘录的位置（默认 400 字），否则它会因为放不下一整条而被裁掉
            reserveForLastBlock: Math.min(num('maxInjectChars'), Math.max(240, num('recallChars') + 40)),
        });
        applyInjection(text);
        return text;
    } catch (error) {
        console.warn(LOG, '构建记忆块失败', error);
        return '';
    }
}

/* ------------------------------------------------------------------ */
/* 整理流程                                                            */
/* ------------------------------------------------------------------ */

function registerFailure(reason) {
    failures += 1;
    pausedUntil = Date.now() + FAILURE_COOLDOWN_MS;
    if (failures >= MAX_CONSECUTIVE_FAILURES) halted = true;
    console.warn(LOG, '整理失败', reason);
    toast('warning', `记忆整理失败：${reason}${halted ? '（已自动暂停，点「立即总结」可恢复）' : ''}`);
}

/**
 * 做一段阶段总结（L2）。
 * @param {{from:number, to:number}} range
 * @returns {Promise<boolean>}
 */
async function summarizeOnce({ from, to }) {
    const identity = chatIdentity();
    const chat = getContext().chat;
    const transcript = buildTranscript(chat, from, to, num('transcriptChars'));
    const before = readMemory();
    const seq = before.meta.stageSeq + 1;
    const floor = currentFloor();

    // 这段区间全是界面提示或空内容：没有可总结的东西，只推进游标，但要如实记一笔，
    // 不能让「跳过」看起来像「总结成功」。
    if (!transcript) {
        writeMemory({ meta: { ...before.meta, cursor: to + 1, updatedAt: Date.now() } });
        console.warn(LOG, `第 ${from + 1}-${to + 1} 楼没有可用正文，跳过（只推进游标）`);
        return { ok: true, created: false, skipped: true };
    }

    const prompt = buildStagePrompt({
        transcript,
        maxChars: num('maxStageChars'),
        extra: settings().extraInstruction,
    });
    const raw = await withRetry(() => runSummaryPrompt(prompt));

    // 生成期间切了聊天：结果属于别的对话，直接丢弃。
    if (disposed || chatIdentity() !== identity) {
        console.debug(LOG, '聊天已切换，丢弃本次摘要');
        return { ok: false, created: false, skipped: false };
    }

    // 重要度由模型在这段总结时判定：1 琐事 … 5 不可磨灭
    const { text, importance } = parseStageSummary(raw, { maxChars: num('maxStageChars') });
    if (!text) {
        registerFailure('模型返回空摘要');
        return { ok: false, created: false, skipped: false };
    }

    const fresh = readMemory();
    const now = Date.now();
    // 新生成的记忆是新鲜的：last 记当前楼，R 从 1 开始往下掉。
    const stage = { seq, from, to, at: now, text, imp: importance, s: 0, last: floor, n: 0 };
    const kept = fresh.stages.filter((item) => Number(item?.seq) < seq);
    writeMemory({
        stages: [...kept, stage],
        meta: { ...fresh.meta, cursor: to + 1, stageSeq: seq, updatedAt: now, failures: 0 },
    });
    return { ok: true, created: true, skipped: false };
}

/**
 * 合并核心档案（L3），按小节存成独立条目，各自衰减。
 * @param {boolean} [force] 忽略 profileEvery 门槛（面板「重建档案」用）
 * @returns {Promise<boolean>}
 */
async function mergeProfile(force = false) {
    const memory = readMemory();
    if (!force && !needsProfileMerge(memory.meta, { profileEvery: num('profileEvery') })) return false;

    const pending = memory.stages.filter((item) => Number(item?.seq) > memory.meta.profileAt && !item.retired);
    if (!pending.length) return false;

    const identity = chatIdentity();
    const use = pending.slice(-6);
    // 作废的小节不再喂进合并，否则模型会把它写回来
    const profileText = sortProfile(
        memory.profile.items.filter((item) => !item.retired).map((item) => ({ item })),
    ).map(({ item }) => `【${item.name}】${item.text}`).join('\n');

    const prompt = buildProfilePrompt({
        profileText,
        stageTexts: use.map((item) => String(item?.text || '')),
        maxChars: num('maxProfileChars'),
        extra: settings().extraInstruction,
    });
    const raw = await withRetry(() => runSummaryPrompt(prompt));

    if (disposed || chatIdentity() !== identity) return false;

    // 收紧到总预算内：模型偶尔不按【】分节，兜底整块会超长且带标签
    const sections = fitProfileSections(parseProfileSections(raw), num('maxProfileChars'));
    if (!sections.length) {
        registerFailure('模型返回空档案');
        return false;
    }

    const sal = salienceSettings();
    const floor = currentFloor();
    const covered = use.map((item) => ({
        imp: Math.min(5, Math.max(1, Math.trunc(Number(item?.imp) || 3))),
        grams: new Set(buildGrams(item.text, 120)),
    }));

    const items = sections.map(({ name, text }) => {
        const grams = buildGrams(text, 200);
        const hits = covered.filter((entry) => grams.some((gram) => entry.grams.has(gram)));
        const mentionedImp = hits.length ? Math.max(...hits.map((entry) => entry.imp)) : 0;

        const previous = memory.profile.items.find((item) => item.name === name);
        if (!previous) {
            // 新小节：重要度沿用本轮命中的最高一条，没有就按普通推进
            return { name, text, grams, imp: mentionedImp || 3, s: 0, last: floor, n: 0 };
        }

        const imp = Math.max(Math.min(5, Math.max(1, Math.trunc(Number(previous.imp) || 3))), mentionedImp || 0);
        // 作废状态跟着小节走：用户手动作废过的，合并时不能悄悄复活
        const retired = previous.retired === true;
        // 这一轮新增的剧情里提到了它，算被提起一次；没提到就保持原衰减状态。
        if (hits.length) {
            const row = annotate({ item: previous, id: profileId(previous), floor, settings: sal });
            const next = recall(previous, { floor, r: row.r, gain: sal.gain, maxStability: sal.maxStability, halfLife: sal.halfLife });
            return { name, text, grams, imp, retired, s: next.s, last: next.last, n: next.n };
        }
        return { name, text, grams, imp, retired, s: previous.s, last: previous.last, n: previous.n };
    });

    const fresh = readMemory();
    const coveredSeq = Number(use[use.length - 1]?.seq) || fresh.meta.profileAt;
    writeMemory({
        profile: { at: Date.now(), items },
        meta: { ...fresh.meta, profileAt: coveredSeq, updatedAt: Date.now() },
    });
    return true;
}

/**
 * 下沉：把冷掉的阶段折进归档。纯本地运算，不调模型。
 * @returns {number}
 */
function foldArchive() {
    const memory = readMemory();
    const sal = salienceSettings();
    const floor = currentFloor();
    const rows = memory.stages.map((item) => ({
        ...annotate({ item, id: stageId(item), floor, settings: sal }),
        kind: 'stage',
    }));

    // 只折已经被核心档案吸收过的，避免档案还没记住就丢细节；刻骨铭心的不折
    const candidates = rows.filter((row) => Number(row.item?.seq) <= memory.meta.profileAt && !row.anchor);
    const folds = chooseFolds({
        candidates,
        totalStages: rows.length,
        keepStages: num('keepStages'),
        coldR: sal.cold,
    });
    if (!folds.size) return 0;

    const folded = memory.stages.filter((item) => folds.has(stageId(item)));
    const kept = memory.stages.filter((item) => !folds.has(stageId(item)));
    writeMemory({
        stages: kept,
        archive: [...memory.archive, ...folded.map(makeArchiveEntry)].slice(-MAX_ARCHIVE_ENTRIES),
        meta: { ...memory.meta, updatedAt: Date.now() },
    });
    return folded.length;
}

/**
 * 彻底遗忘：把归档里可检索度已经掉到阈值以下的条目删掉（锚点除外）。
 *
 * 这是「下沉」之后的下一站，不是「折成索引」——按遗忘曲线，这类记忆已经从
 * 「想不起来」变成「不记得有这回事」，继续留在变量里只是占地方。
 * 原文仍在聊天记录里，本扩展只是不再持有它的索引。
 * @returns {number} 本次遗忘条数
 */
function forgetDeep() {
    const memory = readMemory();
    if (!memory.archive.length) return 0;
    const sal = salienceSettings();
    const { kept, forgotten } = purgeForgotten(memory.archive, {
        floor: currentFloor(),
        forgetR: float('forgetR'),
        halfLife: sal.halfLife,
    });
    if (!forgotten.length) return 0;
    writeMemory({ archive: kept, meta: { ...memory.meta, updatedAt: Date.now() } });
    console.debug(LOG, `彻底遗忘 ${forgotten.length} 条（可检索度低于阈值）`);
    return forgotten.length;
}

/**
 * 带着重试地跑一次总结请求：失败后按设置等待并重试。
 * 重试用尽才抛错，让上层按一次失败处理（进冷却、计连续失败）。
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
async function withRetry(task) {
    const total = num('retryCount');
    const gap = num('retryDelayMs');
    let lastError = null;

    try {
        for (let attempt = 0; attempt <= total; attempt += 1) {
            if (disposed) throw new Error('扩展已停用');
            if (abortRequested) throw abortError();
            retryState = null;

            try {
                return await task();
            } catch (error) {
                if (isAbortError(error) || abortRequested) throw abortError();
                lastError = error;
                if (attempt >= total) break;
                console.warn(LOG, `总结失败（第 ${attempt + 1} 次），${gap}ms 后重试`, error);
                // 悬浮按钮靠 retryState 变成"黄色 + 中间显示还剩几次"
                const remaining = total - attempt;
                retryState = { attempt: attempt + 1, total, remaining, until: Date.now() + gap };
                renderStatus(`总结失败，${Math.round(gap / 1000)} 秒后重试（还剩 ${remaining}/${total} 次）…`);
                await sleepWithAbort(gap);
            }
        }
        throw lastError ?? new Error('总结失败');
    } finally {
        retryState = null;
        renderFab();
    }
}

/**
 * 主流程：补阶段摘要 → 视情况合并档案 → 折归档 → 彻底遗忘 → 刷新注入。
 * @param {{force?:boolean}} [options]
 * @returns {Promise<{ok:boolean, reason?:string, chunks?:number, created?:number, skipped?:number, forgotten?:number, backlog?:number}>}
 */
async function runPipeline({ force = false } = {}) {
    if (!settings().enabled) return { ok: false, reason: '扩展未启用' };
    if (running) return { ok: false, reason: '正在整理中' };
    if (!hasChat()) return { ok: false, reason: '当前没有打开的聊天' };
    if (Date.now() < pausedUntil && !force) return { ok: false, reason: '失败冷却中' };
    if (halted && !force) return { ok: false, reason: '连续失败已暂停' };
    // 跟随酒馆模型时不能和用户抢同一条生成通道；用独立 API 时可以并行跑
    if (usingHostApi() && hostBusy()) return { ok: false, reason: '宿主正在生成' };

    if (force) {
        halted = false;
        failures = 0;
        pausedUntil = 0;
    }

    running = true;
    abortRequested = false;
    retryState = null;
    summaryAbort = new AbortController();
    renderStatus('正在整理记忆…');
    let chunks = 0;
    let created = 0;
    let skipped = 0;

    try {
        while (chunks < MAX_CHUNKS_PER_TICK) {
            if (abortRequested) throw abortError();
            const memory = readMemory();
            const range = selectNextChunk({
                totalFloors: getContext().chat.length,
                cursor: memory.meta.cursor,
                recentKeep: num('recentKeep'),
                chunkSize: num('chunkSize'),
            });
            if (!range) break;

            const result = await summarizeOnce(range);
            if (!result.ok) break;
            chunks += 1;
            if (result.created) created += 1;
            if (result.skipped) skipped += 1;
            await sleep(0);
        }

        // 中止后不要再合并/折叠：半途而废的整理不该改档案
        if (abortRequested) throw abortError();
        await mergeProfile(force && chunks === 0);
        foldArchive();
        failures = 0;
        const forgotten = forgetDeep();
        const backlog = backlogCount({
            totalFloors: getContext().chat.length,
            cursor: readMemory().meta.cursor,
            recentKeep: num('recentKeep'),
            chunkSize: num('chunkSize'),
        });
        return { ok: true, chunks, created, skipped, forgotten, backlog };
    } catch (error) {
        if (isAbortError(error) || abortRequested) {
            // 用户主动中止不算失败：不进冷却、不加连续失败计数
            catchUpHalt = true;
            toast('info', '已中止本次整理');
            return { ok: false, reason: '已中止', cancelled: true };
        }
        registerFailure(error?.message || String(error));
        return { ok: false, reason: '异常' };
    } finally {
        running = false;
        abortRequested = false;
        retryState = null;
        summaryAbort = null;
        refreshInjection();
        renderStatus();
        refreshPreview();
        void applyPromptHiding();
    }
}

/**
 * 中止当前这一轮整理。
 *
 * 两条通道的能力不同，必须说清楚：
 * - 自定义接口：`AbortController` 真的掐断 fetch；
 * - 跟随酒馆：`generateQuietPrompt` 没有取消接口，我们只是**不再等**它，
 *   它可能在酒馆后台跑完，但结果会被丢弃，不写进记忆。
 * @returns {boolean} 是否确实有在跑的流程被标记中止
 */
function abortCurrentRun() {
    if (!running) return false;
    abortRequested = true;
    catchUpHalt = true;
    try {
        summaryAbort?.abort();
    } catch (error) {
        console.debug(LOG, '中断请求失败', error);
    }
    renderStatus('正在中止…');
    renderFab();
    return true;
}

/**
 * 追平模式：一次整理只做 2 段（避免单次请求拖太久），剩下的接着跑下一轮，
 * 直到追上当前楼层、被用户停掉、或某一轮失败。
 *
 * 为什么不在一次调用里 while 到底：长聊天可能几十段，一口气跑完会长时间占着
 * 生成通道/吞掉几十次请求，中途失败还得从头再来。分段推进 + 间隔重排更可控，
 * 而且每轮结束都会刷新面板，用户能看到「还剩几段」。
 * @param {{reason:string}} options
 */
function scheduleCatchUp({ reason }) {
    if (!settings().enabled || !settings().catchUp || disposed || catchUpHalt) return;
    if (catchUpTimer) clearTimeout(catchUpTimer);
    const gap = num('catchUpGapMs');
    catchUpActive = true;
    renderStatus();
    catchUpTimer = setTimeout(() => {
        catchUpTimer = null;
        if (!settings().enabled || !settings().catchUp || disposed || catchUpHalt) {
            catchUpActive = false;
            renderStatus();
            return;
        }
        void runPipeline().then((result) => {
            const step = nextCatchUpStep(result);
            if (step === 'halt') {
                catchUpActive = false;
                if (result?.reason && result.reason !== '宿主正在生成') {
                    console.debug(LOG, `追平停止（${reason}）：${result.reason}`);
                }
                renderStatus();
                return;
            }
            if (step === 'retry') {
                // 被别人占着（用户发消息触发的整理 / 宿主在生成）：延后再来，别把链子掐了
                console.debug(LOG, `追平让路（${reason}）：${result.reason}，${gap}ms 后再试`);
                scheduleCatchUp({ reason });
                return;
            }
            if (step === 'continue') {
                scheduleCatchUp({ reason });
                return;
            }
            catchUpActive = false;
            renderStatus();
            console.debug(LOG, `追平完成（${reason}）：已追上当前楼层`);
        });
    }, gap);
}

/**
 * 停掉追平（面板按钮与 /mem stop 共用）。
 *
 * 光清定时器不够：正在飞的那一轮结束时若还有积压，它自己会把下一轮排上，
 * 用户点了停止却看到它继续跑。所以置一个 halt 标志，调度入口与回调都要看它；
 * 下一次手动触发（立即总结 / /mem now / 重新勾选追平）才清掉。
 */
function stopCatchUp() {
    catchUpHalt = true;
    if (catchUpTimer) {
        clearTimeout(catchUpTimer);
        catchUpTimer = null;
    }
    catchUpActive = false;
    renderStatus();
}

/**
 * 现在这一轮有没有活干（只算，不执行）。
 *
 * 事件是每回合都来，但真正能总结要攒满一整段。先算一遍，没活干就安静跳过，
 * 避免每轮回一句都闪「正在整理记忆…」、拿运行锁、顺手改数据。
 * @returns {ReturnType<typeof planRun>}
 */
function planCurrentRun() {
    const ctx = getContext();
    const memory = readMemory();
    const sal = salienceSettings();
    const floor = currentFloor();

    const candidates = memory.stages.map((stage) => ({
        id: stageId(stage),
        r: retrievability(elapsed({ item: stage, floor }), stabilityOf(stage, sal.halfLife)),
    }));
    const foldable = chooseFolds({
        candidates,
        totalStages: memory.stages.length,
        keepStages: num('keepStages'),
        coldR: sal.coldR,
    }).size;
    const forgettable = memory.archive.length
        ? purgeForgotten(memory.archive, { floor, forgetR: float('forgetR'), halfLife: sal.halfLife }).forgotten.length
        : 0;

    return planRun({
        totalFloors: Array.isArray(ctx.chat) ? ctx.chat.length : 0,
        cursor: memory.meta.cursor,
        recentKeep: num('recentKeep'),
        chunkSize: num('chunkSize'),
        stageSeq: memory.meta.stageSeq,
        profileAt: memory.meta.profileAt,
        profileEvery: num('profileEvery'),
        foldable,
        forgettable,
    });
}

/**
 * 事件触发的整理调度（延迟合并多次事件，避免连点）。
 *
 * 触发点挂在「一轮回复结束」上：MESSAGE_RECEIVED / GENERATION_ENDED 之后 800ms 合并，
 * 这时正文已经落盘、用户也没在打字；用独立接口时它和用户下一句并行跑，
 * 用「跟随酒馆」时会因为宿主正在生成而自动让路。
 * @param {string} reason
 */
function scheduleRun(reason) {
    if (!settings().enabled || !settings().autoRun || disposed) return;
    if (scheduleTimer) clearTimeout(scheduleTimer);
    scheduleTimer = setTimeout(() => {
        scheduleTimer = null;
        // 先判断有没有活干：攒满一整段 / 该合并档案 / 有该折叠或该遗忘的条目。
        // 没到点就安静跳过——不进 pipeline、不闪状态、不拿运行锁。
        const plan = planCurrentRun();
        if (!plan.run) {
            renderStatus();
            return;
        }
        void runPipeline().then((result) => {
            if (!result.ok) {
                if (result.reason && result.reason !== '宿主正在生成') {
                    console.debug(LOG, `跳过整理（${reason}）：${result.reason}`);
                }
                return;
            }
            if (result.backlog > 0) scheduleCatchUp({ reason });
        });
    }, 800);
}

/* ------------------------------------------------------------------ */
/* 界面                                                                */
/* ------------------------------------------------------------------ */

/**
 * 参数分组。只影响界面排版；输入框 id 一律 `stmem-<key>`，绑定按 key 走。
 * `hint` 进 title 提示，不再挤在标签里（长标签会把输入框挤得不对齐）。
 */
const PARAM_GROUPS = [
    {
        key: 'layers',
        title: '分层与预算',
        hint: '多细、注入多少',
        fields: [
            { key: 'chunkSize', label: '每几楼总结一次', hint: '默认 20。越小越细，请求越多' },
            { key: 'recentKeep', label: '尾部保留原文楼数', hint: '这一段永远不总结，保证最近剧情是原文' },
            { key: 'keepStages', label: '常驻注入几段', hint: '浅层再多也只注入这么多' },
            { key: 'profileEvery', label: '每几段合并档案', hint: '合并一次 = 一次模型调用' },
            { key: 'depth', label: '注入深度', hint: '距最后一条消息多少楼' },
            { key: 'maxInjectChars', label: '注入字符上限', hint: '整块记忆的预算' },
            { key: 'maxStageChars', label: '单段摘要上限', hint: '字' },
            { key: 'maxProfileChars', label: '档案上限', hint: '字，按五小节均分' },
            { key: 'transcriptChars', label: '压缩原文上限', hint: '一段对话压进提示词时的字符上限' },
        ],
    },
    {
        key: 'curve',
        title: '遗忘曲线',
        hint: '多快淡、多容易忘',
        fields: [
            { key: 'halfLife', label: '半衰期（楼）', hint: '多少楼之后可检索度掉一半' },
            { key: 'coldR', label: '下沉阈值', hint: '可检索度低于它就折成索引（0.05–0.9）', step: '0.05' },
            { key: 'forgetR', label: '彻底遗忘阈值', hint: '归档低于它就删除；0 = 永不删除', step: '0.01' },
            { key: 'recallGain', label: '提起加固系数', hint: '越大越"救回来就难再忘"', step: '0.1' },
            { key: 'maxStability', label: '稳定度上限（楼）', hint: '防止反复提起后无限膨胀' },
            { key: 'recallChars', label: '回捞原文上限', hint: '字' },
            { key: 'recallLimit', label: '每次最多回捞几条' },
        ],
    },
    {
        key: 'runtime',
        title: '触发与容错',
        hint: '什么时候跑、失败怎么办',
        fields: [
            { key: 'retryCount', label: '失败重试次数', hint: '0 = 不重试' },
            { key: 'retryDelayMs', label: '重试间隔（毫秒）' },
            { key: 'catchUpGapMs', label: '追平间隔（毫秒）', hint: '追平时两轮之间留的口子' },
        ],
    },
];

/** 所有数值字段（扁平），绑定与校验都按它遍历。 */
const PARAM_FIELDS = PARAM_GROUPS.flatMap((group) => group.fields);


function buildPanel() {
    const container = document.getElementById('extensions_settings');
    if (!container) {
        console.warn(LOG, '#extensions_settings 不存在，跳过界面挂载');
        return null;
    }
    if (document.getElementById('stmem-drawer')) {
        panel = document.getElementById('stmem-drawer');
        // 面板已经在（热重载/重复激活），把总结模型区块补挂进去
        if (!apiPanel) apiPanel = buildApiPanel(document.getElementById('stmem-api-slot'));
        return panel;
    }

    const wrapper = document.createElement('div');
    wrapper.className = 'inline-drawer';
    wrapper.id = 'stmem-drawer';
    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>分层记忆</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div id="stmem-status" class="stmem-status">就绪</div>

            <div class="stmem-toggles">
                <label class="checkbox_label" title="总开关；关掉后不再注入、不再整理"><input type="checkbox" id="stmem-enabled"><span>启用</span></label>
                <label class="checkbox_label" title="每回合检查一次，攒满一整段才真的跑"><input type="checkbox" id="stmem-autorun"><span>自动整理</span></label>
                <label class="checkbox_label" title="有积压就一段一段接着跑，直到追上当前楼层"><input type="checkbox" id="stmem-catchup"><span>追平</span></label>
                <label class="checkbox_label" title="把已总结的楼层标成「从提示词中排除」（同每层楼的 mes_hide 按钮），省上下文；随时可还原"><input type="checkbox" id="stmem-hide"><span>旧楼层不进提示词</span></label>
            </div>

            <div class="stmem-actions">
                <div id="stmem-run" class="menu_button" title="立刻整理一次（忽略冷却与门槛）">立即总结</div>
                <div id="stmem-stop" class="menu_button" title="当前这段跑完就不再排下一轮">停止追平</div>
                <div id="stmem-rebuild" class="menu_button" title="强制重新合并核心档案">重建档案</div>
                <div id="stmem-clear" class="menu_button" title="清空当前聊天的记忆（原文不动）">清空记忆</div>
                <div id="stmem-refresh" class="menu_button" title="重新计算并显示注入文本">刷新预览</div>
            </div>

            <details class="stmem-subsection">
                <summary class="stmem-subsection-title">注入预览 <span class="stmem-subsection-hint">实际发给模型的那段文本</span></summary>
                <div class="stmem-subsection-body">
                    <textarea id="stmem-preview" class="text_pole stmem-preview" rows="8" readonly></textarea>
                </div>
            </details>

            ${PARAM_GROUPS.map((group) => `
            <details class="stmem-subsection">
                <summary class="stmem-subsection-title">${group.title} <span class="stmem-subsection-hint">${group.hint}</span></summary>
                <div class="stmem-subsection-body stmem-grid">
                    ${group.fields.map((field) => `
                    <label class="stmem-field" title="${field.hint || ''}">
                        <span>${field.label}</span>
                        <input type="number"${field.step ? ` step="${field.step}"` : ''} id="stmem-${field.key}" class="text_pole stmem-number">
                    </label>`).join('')}
                </div>
            </details>`).join('')}

            <div id="stmem-api-slot"></div>

            <details class="stmem-subsection">
                <summary class="stmem-subsection-title">额外要求 <span class="stmem-subsection-hint">追加到摘要提示词</span></summary>
                <div class="stmem-subsection-body">
                    <textarea id="stmem-extra" class="text_pole" rows="3" placeholder="例如：重点关注战斗细节与物品得失"></textarea>
                </div>
            </details>

            <small class="stmem-hint">
                记忆写在聊天变量里（mem_meta / mem_stages / mem_profile / mem_archive），随聊天文件保存，切换聊天自动隔离。
                每条记忆都有稳定度：被剧情提起会加固、久不提起会下沉；沉到底只留楼层地址，命中时回原聊天取原文。
            </small>
        </div>`;
    container.append(wrapper);

    const store = settings();

    const enabled = wrapper.querySelector('#stmem-enabled');
    enabled.checked = Boolean(store.enabled);
    enabled.addEventListener('change', () => {
        store.enabled = enabled.checked;
        persistSettings();
        if (store.enabled) {
            refreshInjection();
            scheduleRun('enable');
        } else {
            applyInjection('');
        }
        renderStatus();
    });

    const autorun = wrapper.querySelector('#stmem-autorun');
    autorun.checked = Boolean(store.autoRun);
    autorun.addEventListener('change', () => {
        store.autoRun = autorun.checked;
        persistSettings();
        renderStatus();
    });

    const catchup = wrapper.querySelector('#stmem-catchup');
    catchup.checked = Boolean(store.catchUp);
    catchup.addEventListener('change', () => {
        store.catchUp = catchup.checked;
        persistSettings();
        if (!store.catchUp) {
            stopCatchUp();
        } else {
            catchUpHalt = false;
            if (store.autoRun) scheduleRun('catchup-on');
        }
        renderStatus();
    });

    const hide = wrapper.querySelector('#stmem-hide');
    hide.checked = Boolean(store.hideSummarized);
    hide.addEventListener('change', () => {
        store.hideSummarized = hide.checked;
        persistSettings();
        void applyPromptHiding().then(() => renderStatus());
    });

    // 是整数还是小数，按 constants 里的区间表决定（FLOAT_LIMITS 里有的就是小数），避免两处各写一套
    for (const field of PARAM_FIELDS) {
        const input = wrapper.querySelector(`#stmem-${field.key}`);
        if (!input) continue;
        const isFloat = Object.prototype.hasOwnProperty.call(FLOAT_LIMITS, field.key);
        input.value = String(isFloat ? float(field.key) : num(field.key));
        input.addEventListener('change', () => {
            // 必须从输入框取值再夹紧：读设置再写回设置会读到自己刚写的旧值（永远改不动）
            const value = clampParamValue(field.key, input.value);
            store[field.key] = value;
            input.value = String(value);
            persistSettings();
            refreshInjection();
            renderStatus();
        });
    }

    const extra = wrapper.querySelector('#stmem-extra');
    extra.value = String(store.extraInstruction || '');
    extra.addEventListener('change', () => {
        store.extraInstruction = extra.value;
        persistSettings();
    });

    wrapper.querySelector('#stmem-run').addEventListener('click', () => {
        void (async () => {
            catchUpHalt = false; // 手动点就跑，之前停过的追平一并解除
            catchUpActive = Boolean(settings().catchUp);
            const result = await runPipeline({ force: true });
            if (result.ok && result.backlog > 0 && settings().catchUp) scheduleCatchUp({ reason: 'manual' });
            else catchUpActive = false;
            renderStatus();
        })();
    });
    wrapper.querySelector('#stmem-stop').addEventListener('click', () => {
        stopCatchUp();
        toast('info', '已停止追平，本轮到当前段结束就不再继续');
    });
    wrapper.querySelector('#stmem-rebuild').addEventListener('click', () => {
        void (async () => {
            if (!hasChat()) return toast('info', '当前没有打开的聊天');
            running = true;
            renderStatus('正在重建核心档案…');
            try {
                const ok = await mergeProfile(true);
                foldArchive();
                refreshInjection();
                toast(ok ? 'success' : 'info', ok ? '核心档案已更新' : '没有可合并的阶段记录');
            } catch (error) {
                registerFailure(error?.message || String(error));
            } finally {
                running = false;
                renderStatus();
                refreshPreview();
            }
        })();
    });
    wrapper.querySelector('#stmem-clear').addEventListener('click', () => {
        if (!hasChat()) return;
        if (!globalThis.confirm?.('清空当前聊天的记忆？只删本扩展的四个聊天变量，不影响其他扩展。')) return;
        clearMemory();
        applyInjection('');
        renderStatus('已清空');
        refreshPreview();
    });
    wrapper.querySelector('#stmem-refresh').addEventListener('click', () => {
        refreshInjection();
        renderStatus();
        refreshPreview();
    });

    // 总结模型并进同一个菜单：嵌在参数下方，用 <details> 折叠，默认收起
    apiPanel = buildApiPanel(wrapper.querySelector('#stmem-api-slot'));

    return wrapper;
}

/**
 * 挂载「总结模型」区块。状态用本地副本编辑，改完再归一化写回设置。
 * @param {HTMLElement|null} mountTo 主面板里的挂载点；给了就嵌进去，不再单独占一个抽屉。
 * @returns {HTMLElement|null}
 */
function buildApiPanel(mountTo = null) {
    if (apiPanel) return apiPanel;
    const state = { ...summaryApiConfig() };
    return createSummaryApiPanel({
        state,
        mountTo,
        onChange: () => {
            settings().summaryApi = normalizeSummaryApi(state);
            persistSettings();
        },
        onTest: async () => {
            const result = await testSummaryApi(normalizeSummaryApi(state));
            return `连接成功，返回：${result.sample}`;
        },
        onPullModels: () => listModels(normalizeSummaryApi(state)),
        onDescribeEndpoint: () => {
            const config = normalizeSummaryApi(state);
            const base = describeEndpoint(config);
            if (!base) return '';
            return config.transport === 'direct'
                ? base
                : `${base}（酒馆后端会再拼 /chat/completions）`;
        },
    });
}

/**
 * 让已总结的楼层不再进提示词。
 *
 * 酒馆的「不进提示词」就是 `message.is_system = true`（`/hide` 干的是同一件事），
 * 发送时 `coreChat = chat.filter(x => !x.is_system)`（script.js:4437）会把它们剔掉。
 * 所以这里只是把 `cursor` 之前的楼层标成隐藏，正文、变量、楼层编号都不动。
 *
 * 只动本方改过的那批（账本 mem_hidden），用户自己 /hide 的楼不会被我们还原。
 * @param {{save?:boolean}} [options]
 * @returns {Promise<number>} 当前由本扩展隐藏的楼层数
 */
async function applyPromptHiding({ save = true } = {}) {
    const ctx = getContext();
    if (!Array.isArray(ctx.chat)) return 0;
    const on = Boolean(settings().hideSummarized);
    const cursor = readMemory().meta.cursor;
    const ours = new Set(readHiddenFloors());
    const before = ours.size;
    let changed = false;

    if (on) {
        for (let id = 0; id < ctx.chat.length; id += 1) {
            const message = ctx.chat[id];
            if (!message || message.is_system) continue;
            if (!isFoldedFloor(id, cursor)) continue;
            message.is_system = true;
            ours.add(id);
            changed = true;
            document.querySelector(`.mes[mesid="${id}"]`)?.setAttribute('is_system', 'true');
        }
    } else {
        for (const id of [...ours]) {
            ours.delete(id);
            const message = ctx.chat[id];
            if (!message || !message.is_system) continue;
            message.is_system = false;
            changed = true;
            document.querySelector(`.mes[mesid="${id}"]`)?.setAttribute('is_system', 'false');
        }
    }

    if (changed || before !== ours.size) writeHiddenFloors([...ours].sort((a, b) => a - b));
    if (changed && save) await persistChat();
    hiddenCount = ours.size;
    // 刷新/切会话时这里是异步跑完的，面板得跟着重绘，否则数字停在旧值
    renderStatus();
    return hiddenCount;
}

/** 保存聊天（不同版本导出名不同，按可用性挑一个）。 */
async function persistChat() {
    const ctx = getContext();
    try {
        if (typeof ctx.saveChat === 'function') await ctx.saveChat();
        else if (typeof ctx.saveChatConditional === 'function') await ctx.saveChatConditional();
        else await ctx.executeSlashCommandsWithOptions?.('/save');
    } catch (error) {
        console.debug(LOG, '保存聊天失败（隐藏状态可能在刷新后回落）', error);
    }
}

/** 关掉开关/停用扩展时，把我们隐藏过的楼层放回去。 */
async function restoreHiddenFloors() {
    const ctx = getContext();
    if (!Array.isArray(ctx.chat)) return 0;
    const ours = readHiddenFloors();
    let restored = 0;
    for (const id of ours) {
        const message = ctx.chat[id];
        if (!message || !message.is_system) continue;
        message.is_system = false;
        restored += 1;
        document.querySelector(`.mes[mesid="${id}"]`)?.setAttribute('is_system', 'false');
    }
    writeHiddenFloors([]);
    hiddenCount = 0;
    if (restored) await persistChat();
    renderStatus();
    return restored;
}

function renderStatus(extra = '') {
    renderFab();
    const node = document.getElementById('stmem-status');
    if (!node) return;
    if (!hasChat()) {
        node.textContent = '当前没有打开的聊天';
        return;
    }
    const memory = readMemory();
    const sal = salienceSettings();
    const rows = buildRows(memory, currentFloor(), sal);
    const count = (list, tier) => list.filter((row) => row.tier === tier).length;
    const all = [...rows.stages, ...rows.archive, ...rows.profile];

    const parts = [
        `共 ${getContext().chat.length} 楼`,
        memory.meta.cursor > 0 ? `已总结至第 ${memory.meta.cursor} 楼` : '尚未总结',
        `浅 ${count(all, 'hot')} / 中 ${count(all, 'warm')} / 深 ${count(all, 'cold')}`,
        `锚 ${all.filter((row) => row.anchor).length}`,
        `档案 ${rows.profile.length} 节`,
        `归档 ${rows.archive.length} 条`,
    ];
    const retiredCount = memory.stages.filter((item) => item.retired).length
        + memory.archive.filter((item) => item.retired).length
        + memory.profile.items.filter((item) => item.retired).length;
    if (retiredCount) parts.push(`作废 ${retiredCount}`);

    const backlog = backlogCount({
        totalFloors: getContext().chat.length,
        cursor: memory.meta.cursor,
        recentKeep: num('recentKeep'),
        chunkSize: num('chunkSize'),
    });
    if (backlog > 0) parts.push(catchUpActive ? `追平中 · 还剩 ${backlog} 段` : `待总结 ${backlog} 段`);
    else {
        // 没攒满一段：告诉用户还差多少楼，省得以为没在动
        const plan = planCurrentRun();
        if (plan.needFloors > 0 && settings().autoRun) parts.push(`再攒 ${plan.needFloors} 楼满一段`);
        else if (plan.reason === 'profile') parts.push('待合并档案');
        else if (plan.reason === 'housekeeping') parts.push('有内务待处理');
    }
    if (settings().hideSummarized) parts.push(`已隐藏 ${hiddenCount} 楼不进提示词`);

    if (!settings().enabled) parts.push('已停用');
    else if (halted) parts.push('连续失败已暂停');
    else if (!settings().autoRun) parts.push('自动整理关');
    node.textContent = extra ? `${extra}（${parts.join(' · ')}）` : parts.join(' · ');
}

function refreshPreview() {
    const node = document.getElementById('stmem-preview');
    if (!node) return;
    node.value = refreshInjection();
}

/* ------------------------------------------------------------------ */
/* 悬浮按钮：一眼看到状态，点开改常用项                                */
/* ------------------------------------------------------------------ */

const FAB_RADIUS = 15;
/** 进度环周长（r=15）。 */
const FAB_CIRC = 2 * Math.PI * FAB_RADIUS;
/** "正在总结"缺口环的缺口长度（周长约 94.25，12 ≈ 13% 缺口）。 */
const FAB_SPIN_GAP = 12;
/** 位置记忆（localStorage：跟人走，不跟着聊天走）。 */
const FAB_POS_KEY = 'stmem-fab-pos';

let fab = null;
let fabOutsideHandler = null;
let fabKeyHandler = null;

/**
 * 按钮状态（互斥，按优先级从高到低）：
 * `off` 停用 → `run` 正在总结 → `retry` 失败等待重试 → `failed` 重试用尽 → `cool` 冷却 → `idle` 就绪。
 * 视觉与交互约定见 style.css 里的 `.stmem-fab.is-*`。
 */
function fabState() {
    const key = pickFabStateKey({
        enabled: Boolean(settings().enabled),
        running,
        retrying: Boolean(retryState),
        halted,
        coolingDown: Date.now() < pausedUntil,
    });
    const label = {
        off: '已停用',
        retry: retryState ? `还剩 ${retryState.remaining} 次重试` : '等待重试',
        run: catchUpActive ? '追平中' : '正在总结',
        failed: '重试用尽，已暂停',
        cool: '冷却中',
        idle: catchUpActive ? '等待继续' : '就绪',
    }[key] || key;
    return { key, label };
}

/** 改了悬浮面板里的值，主面板对应控件也要跟着变。 */
function syncPanelField(key) {
    const input = document.getElementById(`stmem-${key}`);
    if (input) input.value = String(num(key));
}

function syncPanelCheck(id, value) {
    const input = document.getElementById(id);
    if (input) input.checked = Boolean(value);
}

/** 从悬浮面板打开主设置抽屉（必要时把它和酒馆的扩展面板一起打开）。 */function openMainDrawer() {
    const block = document.getElementById('rm_extensions_block');
    const holder = document.getElementById('extensions-settings-button');
    if (block && block.classList.contains('closedDrawer') && holder) {
        holder.querySelector('.drawer-toggle')?.click();
    }
    const drawer = document.getElementById('stmem-drawer');
    if (!drawer) return;
    const content = drawer.querySelector('.inline-drawer-content');
    if (content && getComputedStyle(content).display === 'none') {
        drawer.querySelector('.inline-drawer-toggle')?.click();
    }
    drawer.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function toggleFabPanel(force) {
    if (!fab) return;
    const panel = fab.querySelector('#stmem-fab-panel');
    if (!panel) return;
    const next = typeof force === 'boolean' ? force : panel.hidden;
    panel.hidden = !next;
    fab.classList.toggle('stmem-fab-open', next);
    if (next) renderFab();
}

/* 位置：右下角常被别的扩展占着（实测有固定在 bottom:16 / z-index:9000 的监控面板，
   而且它还会自己变大），所以默认抬高一截，并且允许拖动、记住位置。 */

function applyFabPosition(root) {
    try {
        const saved = JSON.parse(localStorage.getItem(FAB_POS_KEY) || 'null');
        if (!saved || !Number.isFinite(saved.right) || !Number.isFinite(saved.bottom)) return;
        // 夹回视口：换分辨率/改窗口大小后，旧坐标可能把按钮顶到屏幕外
        const maxRight = Math.max(8, window.innerWidth - 60);
        const maxBottom = Math.max(8, window.innerHeight - 60);
        root.style.right = `${Math.min(Math.max(8, Math.round(saved.right)), maxRight)}px`;
        root.style.bottom = `${Math.min(Math.max(8, Math.round(saved.bottom)), maxBottom)}px`;
    } catch { /* 记忆坏了就用样式表里的默认位置 */ }
}

function persistFabPosition(root) {
    try {
        const right = Number.parseInt(root.style.right, 10) || 0;
        const bottom = Number.parseInt(root.style.bottom, 10) || 0;
        localStorage.setItem(FAB_POS_KEY, JSON.stringify({ right, bottom }));
    } catch { /* 无痕模式等写不进去，忽略 */ }
}

function resetFabPosition(root) {
    try {
        localStorage.removeItem(FAB_POS_KEY);
    } catch { /* 同上 */ }
    root.style.right = '';
    root.style.bottom = '';
}

function buildFab() {
    if (document.getElementById('stmem-fab')) return document.getElementById('stmem-fab');

    const root = document.createElement('div');
    root.id = 'stmem-fab';
    root.className = 'stmem-fab is-idle';
    root.innerHTML = `
        <div id="stmem-fab-panel" class="stmem-fab-panel" hidden>
            <div class="stmem-fab-head">
                <span id="stmem-fab-title" class="stmem-fab-title">空闲</span>
                <span id="stmem-fab-sub" class="stmem-fab-sub">尚未总结</span>
            </div>
            <div id="stmem-fab-bars" class="stmem-fab-bars"></div>
            <div class="stmem-fab-quick">
                <label title="每多少楼做一次阶段总结"><span>每几楼总结</span><input type="number" id="stmem-fab-chunk" class="text_pole"></label>
                <label title="尾部保留原文不总结的楼数"><span>保留原文</span><input type="number" id="stmem-fab-keep" class="text_pole"></label>
            </div>
            <div class="stmem-fab-toggles">
                <label class="checkbox_label" title="每回合检查一次，攒满一段才真跑"><input type="checkbox" id="stmem-fab-autorun"><span>自动整理</span></label>
                <label class="checkbox_label" title="把已总结的楼层标成不进提示词"><input type="checkbox" id="stmem-fab-hide"><span>旧楼不进提示词</span></label>
                <label class="checkbox_label" title="有积压就接着跑，直到追上当前楼层"><input type="checkbox" id="stmem-fab-catchup"><span>追平</span></label>
            </div>
            <div class="stmem-fab-actions">
                <button type="button" class="menu_button" id="stmem-fab-run" title="立刻整理一次">立即总结</button>
                <button type="button" class="menu_button" id="stmem-fab-stop" title="当前这段跑完就不再排下一轮">停止追平</button>
                <button type="button" class="menu_button" id="stmem-fab-open" title="打开完整设置">设置</button>
            </div>
        </div>
        <button type="button" id="stmem-fab-btn" class="stmem-fab-btn"
                aria-label="分层记忆状态" title="点击打开 · 按住可拖动 · Shift+点击复位位置">
            <svg viewBox="0 0 40 40" width="40" height="40" aria-hidden="true">
                <circle class="stmem-fab-track" cx="20" cy="20" r="${FAB_RADIUS}"></circle>
                <circle class="stmem-fab-arc" cx="20" cy="20" r="${FAB_RADIUS}"
                        transform="rotate(-90 20 20)"
                        stroke-dasharray="0 ${FAB_CIRC.toFixed(2)}"></circle>
                <g class="stmem-fab-spinner">
                    <circle class="stmem-fab-gap-arc" cx="20" cy="20" r="${FAB_RADIUS}"
                            stroke-dasharray="${(FAB_CIRC - FAB_SPIN_GAP).toFixed(2)} ${FAB_SPIN_GAP}"></circle>
                </g>
                <g class="stmem-fab-glyph">
                    <rect x="13" y="13" width="14" height="3.2" rx="1.6"></rect>
                    <rect x="13" y="18.4" width="14" height="3.2" rx="1.6"></rect>
                    <rect x="13" y="23.8" width="14" height="3.2" rx="1.6"></rect>
                </g>
                <rect class="stmem-fab-stop" x="15.5" y="15.5" width="9" height="9" rx="2"></rect>
            </svg>
            <span id="stmem-fab-num" class="stmem-fab-num" hidden></span>
            <span id="stmem-fab-badge" class="stmem-fab-badge" hidden>0</span>
        </button>`;
    document.body.append(root);
    applyFabPosition(root);

    const btn = root.querySelector('#stmem-fab-btn');
    let suppressClick = false;
    let drag = null;

    btn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (suppressClick) {
            suppressClick = false;
            return;
        }
        // 正在跑的时候，这颗按钮就是"停止"：中心图标也是方块。
        const state = fabState();
        if (state.key === 'run' || state.key === 'retry') {
            if (abortCurrentRun()) toast('info', '已请求中止本次整理');
            return;
        }
        // Shift+点击 = 复位位置。不能绑双击：连点两下开关面板就会被判成双击，
        // 按钮于是"自己跑回右下角"（0.10.1 修的就是这个）。
        if (event.shiftKey) {
            resetFabPosition(root);
            toggleFabPanel(false);
            return;
        }
        toggleFabPanel();
    });

    // 拖动：按住移动超过 4px 才算拖，松手后记住位置；双击回到默认位置
    btn.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        drag = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            rect: root.getBoundingClientRect(),
            moved: false,
        };
        try { btn.setPointerCapture(event.pointerId); } catch { /* 不支持就算了 */ }
    });

    btn.addEventListener('pointermove', (event) => {
        if (!drag) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) < 4) return;
        drag.moved = true;
        root.classList.add('stmem-fab-dragging');
        const right = Math.max(8, window.innerWidth - (drag.rect.right + dx));
        const bottom = Math.max(8, window.innerHeight - (drag.rect.bottom + dy));
        root.style.right = `${Math.round(Math.min(right, window.innerWidth - 60))}px`;
        root.style.bottom = `${Math.round(Math.min(bottom, window.innerHeight - 60))}px`;
    });

    const endDrag = (event) => {
        if (!drag) return;
        const moved = drag.moved;
        drag = null;
        root.classList.remove('stmem-fab-dragging');
        try { btn.releasePointerCapture(event.pointerId); } catch { /* 已释放 */ }
        if (moved) {
            suppressClick = true;
            persistFabPosition(root);
            toggleFabPanel(false);
        }
    };
    btn.addEventListener('pointerup', endDrag);
    btn.addEventListener('pointercancel', endDrag);

    // 点面板内部不要关掉，点外面才关
    root.querySelector('#stmem-fab-panel').addEventListener('click', (event) => event.stopPropagation());

    fabOutsideHandler = () => toggleFabPanel(false);
    document.addEventListener('click', fabOutsideHandler);
    fabKeyHandler = (event) => {
        if (event.key === 'Escape') toggleFabPanel(false);
    };
    document.addEventListener('keydown', fabKeyHandler);

    const chunk = root.querySelector('#stmem-fab-chunk');
    const keep = root.querySelector('#stmem-fab-keep');
    for (const input of [chunk, keep]) {
        input.addEventListener('change', () => {
            const key = input.id === 'stmem-fab-chunk' ? 'chunkSize' : 'recentKeep';
            // 从输入框取值再夹紧；读设置再写回设置只会读回旧值（改了会弹回原样）
            const value = clampParamValue(key, input.value);
            settings()[key] = value;
            input.value = String(value);
            persistSettings();
            syncPanelField(key);
            refreshInjection();
            renderStatus();
        });
    }

    const autorun = root.querySelector('#stmem-fab-autorun');
    autorun.addEventListener('change', () => {
        settings().autoRun = autorun.checked;
        persistSettings();
        syncPanelCheck('stmem-autorun', autorun.checked);
        renderStatus();
    });

    const hide = root.querySelector('#stmem-fab-hide');
    hide.addEventListener('change', () => {
        settings().hideSummarized = hide.checked;
        persistSettings();
        syncPanelCheck('stmem-hide', hide.checked);
        void applyPromptHiding().then(() => renderStatus());
    });

    const catchup = root.querySelector('#stmem-fab-catchup');
    catchup.addEventListener('change', () => {
        settings().catchUp = catchup.checked;
        persistSettings();
        syncPanelCheck('stmem-catchup', catchup.checked);
        if (!settings().catchUp) stopCatchUp();
        else {
            catchUpHalt = false;
            if (settings().autoRun) scheduleRun('catchup-on');
        }
        renderStatus();
    });

    root.querySelector('#stmem-fab-run').addEventListener('click', () => {
        void (async () => {
            catchUpHalt = false;
            catchUpActive = Boolean(settings().catchUp);
            const result = await runPipeline({ force: true });
            if (result.ok && result.backlog > 0 && settings().catchUp) scheduleCatchUp({ reason: 'manual' });
            else catchUpActive = false;
            renderStatus();
        })();
    });

    root.querySelector('#stmem-fab-stop').addEventListener('click', () => {
        stopCatchUp();
        renderStatus();
    });

    root.querySelector('#stmem-fab-open').addEventListener('click', () => {
        openMainDrawer();
        toggleFabPanel(false);
    });

    fab = root;
    return root;
}

/** 三根小条：各层条目数量对比（就是一个迷你柱状图）。 */
function renderFabBars(memory) {
    const node = fab?.querySelector('#stmem-fab-bars');
    if (!node) return;
    const rows = [
        { key: 'stage', label: '摘要', count: memory.stages.filter((item) => !item.retired).length },
        { key: 'profile', label: '档案', count: memory.profile.items.filter((item) => !item.retired).length },
        { key: 'archive', label: '归档', count: memory.archive.filter((item) => !item.retired).length },
    ];
    const max = Math.max(1, ...rows.map((row) => row.count));
    node.innerHTML = rows.map((row) => `
        <div class="stmem-fab-bar" data-kind="${row.key}" title="${row.label} ${row.count} 条">
            <span class="stmem-fab-bar-label">${row.label}</span>
            <span class="stmem-fab-bar-track"><i style="width:${Math.round((row.count / max) * 100)}%"></i></span>
            <span class="stmem-fab-bar-count">${row.count}</span>
        </div>`).join('');
}

/** 刷新悬浮按钮与它的面板。没有聊天、没有面板时静默返回。 */
function renderFab() {
    if (!fab) return;
    const state = fabState();
    fab.className = `stmem-fab is-${state.key}${fab.classList.contains('stmem-fab-open') ? ' stmem-fab-open' : ''}`;

    const title = fab.querySelector('#stmem-fab-title');
    const sub = fab.querySelector('#stmem-fab-sub');
    const badge = fab.querySelector('#stmem-fab-badge');
    const dotGroup = fab.querySelector('.stmem-fab-arc');
    // 注意：不能叫 num —— 那是模块级的取值助手，遮住它会让下面所有 num('xxx') 抛错，
    // 而 renderStatus 第一行就是 renderFab，于是整块状态渲染一起挂掉（0.11.2 踩过）。
    const numEl = fab.querySelector('#stmem-fab-num');
    const btn = fab.querySelector('#stmem-fab-btn');

    if (title) title.textContent = state.label;

    // 中心数字：只在"等待重试"时显示**还剩几次**
    if (numEl) {
        const show = state.key === 'retry' && Number.isFinite(retryState?.remaining);
        numEl.hidden = !show;
        if (show) numEl.textContent = String(retryState.remaining);
    }

    // 按钮提示随状态变：跑起来之后，它就是一颗"停止"按钮
    if (btn) {
        btn.title = (state.key === 'run' || state.key === 'retry')
            ? '点击中止本次整理 · 按住可拖动'
            : '点击打开 · 按住可拖动 · Shift+点击复位位置';
    }

    if (!hasChat()) {
        if (sub) sub.textContent = '没有打开的聊天';
        if (badge) badge.hidden = true;
        dotGroup?.setAttribute('stroke-dasharray', `0 ${FAB_CIRC.toFixed(2)}`);
        return;
    }

    const memory = readMemory();
    const total = getContext().chat.length;
    const backlog = backlogCount({
        totalFloors: total,
        cursor: memory.meta.cursor,
        recentKeep: num('recentKeep'),
        chunkSize: num('chunkSize'),
    });
    const progress = progressOf({
        totalFloors: total,
        cursor: memory.meta.cursor,
        recentKeep: num('recentKeep'),
        backlog,
    });
    // 外圈涨的是"离下一次可总结还有多近"，不是总体进度：
    // 关了自动整理就直接满圈 = 随时可手动总结
    const chunkState = chunkProgress({
        totalFloors: total,
        cursor: memory.meta.cursor,
        recentKeep: num('recentKeep'),
        chunkSize: num('chunkSize'),
        autoRun: Boolean(settings().autoRun),
    });
    // 环的涨法：等重试时按"剩余重试次数"递减；其余状态按"离下次可总结多近"
    const ringPercent = state.key === 'retry'
        ? retryProgress({ remaining: retryState?.remaining, total: retryState?.total }).percent
        : chunkState.percent;
    const filled = (ringPercent / 100) * FAB_CIRC;
    dotGroup?.setAttribute('stroke-dasharray', `${filled.toFixed(2)} ${(FAB_CIRC - filled).toFixed(2)}`);

    if (backlog > 0 && badge) {
        badge.hidden = false;
        badge.textContent = String(backlog);
    } else if (badge) {
        badge.hidden = true;
    }

    if (sub) {
        const keep = num('recentKeep');
        const bits = [];
        if (chunkState.manual) {
            bits.push('自动整理关 · 随时可手动总结');
        } else if (chunkState.available < 0) {
            // 聊天还没长到保留楼数，谈不上进度
            bits.push(`还没到可总结长度（需超过 ${keep} 楼）`);
        } else if (chunkState.need === 0) {
            bits.push(`已攒满一段（${chunkState.available}/${chunkState.required} 楼）`);
        } else {
            bits.push(`再攒 ${chunkState.need} 楼触发（${chunkState.available}/${chunkState.required} 楼）`);
        }
        if (progress.limit > 0) bits.push(`已总结 ${progress.done} 楼`);
        if (running) {
            if (state.key === 'retry' && retryState) {
                bits.push(`正在等重试（还剩 ${retryState.remaining}/${retryState.total} 次）`);
            } else {
                bits.push(catchUpActive ? '正在追平' : '正在总结');
            }
        } else if (backlog > 0) bits.push(`待总结 ${backlog} 段`);
        else if (planCurrentRun().reason === 'profile') bits.push('待合并档案');
        if (settings().hideSummarized) bits.push(`已隐藏 ${hiddenCount} 楼`);
        sub.textContent = bits.join(' · ');
    }

    renderFabBars(memory);

    const panel = fab.querySelector('#stmem-fab-panel');
    if (panel && !panel.hidden) {
        const chunk = fab.querySelector('#stmem-fab-chunk');
        const keep = fab.querySelector('#stmem-fab-keep');
        if (chunk && document.activeElement !== chunk) chunk.value = String(num('chunkSize'));
        if (keep && document.activeElement !== keep) keep.value = String(num('recentKeep'));
        const autorun = fab.querySelector('#stmem-fab-autorun');
        const hide = fab.querySelector('#stmem-fab-hide');
        const catchup = fab.querySelector('#stmem-fab-catchup');
        if (autorun) autorun.checked = Boolean(settings().autoRun);
        if (hide) hide.checked = Boolean(settings().hideSummarized);
        if (catchup) catchup.checked = Boolean(settings().catchUp);
    }
}

function destroyFab() {
    if (fabOutsideHandler) {
        document.removeEventListener('click', fabOutsideHandler);
        fabOutsideHandler = null;
    }
    if (fabKeyHandler) {
        document.removeEventListener('keydown', fabKeyHandler);
        fabKeyHandler = null;
    }
    fab?.remove();
    fab = null;
}

/* ------------------------------------------------------------------ */
/* 事件                                                                */
/* ------------------------------------------------------------------ */

function attachEvents() {
    const ctx = getContext();
    const { eventSource, eventTypes } = ctx;

    const add = (type, handler) => {
        if (!type) return;
        eventSource.on(type, handler);
        listeners.push([type, handler]);
    };

    add(eventTypes.MESSAGE_RECEIVED, () => {
        refreshInjection();
        renderStatus();
        void applyPromptHiding();
        scheduleRun('message');
    });

    add(eventTypes.MESSAGE_SENT, () => {
        refreshInjection();
        renderStatus();
        void applyPromptHiding();
        scheduleRun('message');
    });

    // 酒馆渲染完一条消息会重建节点，收起的 class 得重新盖上去
    add(eventTypes.MESSAGE_RENDERED, () => {
        void applyPromptHiding();
    });

    add(eventTypes.CHAT_CHANGED, () => {
        // 切会话意味着上一场生成已经结束（或被打断），不能留着旧标记
        generating = false;
        generatingAt = 0;
        bindChat(); // 先认下新聊天，避免后续写入落到旧会话
        refreshInjection();
        renderStatus();
        refreshPreview();
        void applyPromptHiding();
        scheduleRun('chat');
    });

    add(eventTypes.GENERATION_STARTED, () => {
        generating = true;
        generatingAt = Date.now();
    });

    const onGenerationDone = () => {
        generating = false;
        generatingAt = 0;
    };
    add(eventTypes.GENERATION_ENDED, onGenerationDone);
    add(eventTypes.GENERATION_STOPPED, onGenerationDone);

    // 消息被删/被改后，已总结的楼层下标会漂移。这里不做自动重建（成本高），
    // 只在状态栏提示用户可手动「清空记忆」重来。
    add(eventTypes.MESSAGE_DELETED, () => renderStatus('检测到消息删除，楼层编号可能变化'));
}

function detachEvents() {
    const { eventSource } = getContext();
    for (const [type, handler] of listeners) {
        try {
            eventSource.removeListener(type, handler);
        } catch (error) {
            console.debug(LOG, '移除监听失败', error);
        }
    }
    listeners = [];
}

/* ------------------------------------------------------------------ */
/* Slash 命令                                                          */
/* ------------------------------------------------------------------ */

/**
 * 手动打捞：把命中的条目按「被提起」处理（加固 + 立即回到浅层）。
 * @param {string} keyword
 * @returns {string}
 */
function manualRecall(keyword) {
    const memory = readMemory();
    const sal = salienceSettings();
    const floor = currentFloor();
    const rows = buildRows(memory, floor, sal);
    const all = [...rows.stages, ...rows.archive, ...rows.profile].filter((row) => row.tier !== 'hot');
    const query = makeQuery(keyword);

    if (query.empty) return '用法：/mem recall <关键词>';

    const matches = matchRows(all, query, { limit: Math.max(3, num('recallLimit')), minScore: RECALL_MIN_SCORE });
    if (!matches.length) return `没有找到与「${keyword}」相关的沉睡记忆`;

    const boosted = new Map();
    const lines = matches.map(({ row, score }) => {
        const next = recall(row.item, { floor, r: row.r, gain: sal.gain, maxStability: sal.maxStability, halfLife: sal.halfLife });
        boosted.set(row.id, next);
        return `${memoryLine(row.item, recallTextOf(row))}  (分数 ${score}，稳定度 ${Math.round(next.s)} 楼)`;
    });
    persistBoosts(boosted);
    refreshInjection();

    return [`捞回 ${matches.length} 条：`, ...lines].join('\n');
}

/**
 * 作废（或恢复）命中的记忆条目。作废只加标记：不再注入、不再被召回、不再喂进档案合并，
 * 但数据和楼层地址都留着，所以随时能恢复。
 * @param {string} keyword 关键词或楼层号
 * @param {boolean} retired true = 作废，false = 恢复
 * @returns {string}
 */
function retireByKeyword(keyword, retired) {
    const text = String(keyword || '').trim();
    const verb = retired ? 'forget' : 'restore';
    if (!text) return `用法：/mem ${verb} <关键词或楼层>`;

    const memory = readMemory();
    const query = makeQuery(text);
    const numeric = /^\d+$/.test(text) ? Number(text) : null;
    const target = { numeric, query, minScore: RECALL_MIN_SCORE };

    /** @type {string[]} */
    const changed = [];
    const touch = (item, describe) => {
        if (Boolean(item.retired) === retired) return item;
        if (!itemMatchesQuery(item, target)) return item;
        changed.push(describe(item));
        return { ...item, retired };
    };

    // 命令回显只摘要个大概：以前整段贴出来（档案能有 600 字），刷屏又难读
    const brief = (value, keep = 36) => clipText(String(value || ''), keep);
    const stages = memory.stages.map((item) => touch(item, (i) => memoryLine(i, brief(i.text))));
    const archive = memory.archive.map((item) => touch(item, (i) => memoryLine(i, brief(i.gist))));
    const items = memory.profile.items.map((item) => touch(item, (i) => `【${i.name}】${brief(i.text)}`));

    if (!changed.length) {
        return retired
            ? `没有命中可作废的条目：「${text}」`
            : `没有命中可恢复的作废条目：「${text}」`;
    }

    writeMemory({ stages, archive, profile: { at: memory.profile.at, items } });
    refreshInjection();
    renderStatus();

    const head = retired
        ? `已作废 ${changed.length} 条（不再注入、不再被召回，数据仍在，可用 /mem restore 恢复）：`
        : `已恢复 ${changed.length} 条：`;
    return [head, ...changed.slice(0, 5).map((line) => `  ${line}`)].join('\n');
}

function registerCommand() {
    if (commandRegistered) return;
    const ctx = getContext();
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = ctx;
    if (!SlashCommandParser || !SlashCommand) return;

    try {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'mem',
            aliases: ['memory'],
            helpString: '记忆分层：status / preview / now / stop / hide / unhide / profile / clear / recall / forget / restore',
            callback: async (_named, unnamed) => {
                if (!settings().enabled) return '记忆分层：扩展未启用';
                const raw = String(unnamed ?? '').trim();
                const [action = 'status', ...rest] = raw.split(/\s+/);
                const arg = rest.join(' ').trim();

                if (action === 'status') {
                    if (!hasChat()) return '记忆分层：当前没有打开的聊天';
                    const memory = readMemory();
                    const sal = salienceSettings();
                    const rows = buildRows(memory, currentFloor(), sal);
                    const all = [...rows.stages, ...rows.archive, ...rows.profile];
                    const count = (tier) => all.filter((row) => row.tier === tier).length;
                    const top = byRetrievability(all).slice(0, 3)
                        .map((row) => `  ${(row.r * 100).toFixed(0)}% ${String(row.item.text || row.item.gist || row.item.name || '').slice(0, 40)}`);
                    return [
                        `共 ${getContext().chat.length} 楼，已总结至第 ${memory.meta.cursor} 楼`,
                        `浅层 ${count('hot')} / 中层 ${count('warm')} / 深层 ${count('cold')}`,
                        `档案 ${rows.profile.length} 节，归档 ${rows.archive.length} 条`,
                        top.length ? `还记得最清楚的三条：\n${top.join('\n')}` : '',
                    ].filter(Boolean).join('\n');
                }
                if (action === 'preview') return refreshInjection() || '（当前记忆块为空）';
                if (action === 'now') {
                    catchUpHalt = false; // 手动作业：解除之前的停止
                    catchUpActive = false;
                    const result = await runPipeline({ force: true });
                    if (!result.ok) return `未整理：${result.reason}`;
                    const parts = [];
                    if (result.created) parts.push(`新增 ${result.created} 段阶段记录`);
                    if (result.skipped) parts.push(`跳过 ${result.skipped} 段（没有可用正文）`);
                    if (result.forgotten) parts.push(`彻底遗忘 ${result.forgotten} 条`);
                    const head = `已整理：${parts.length ? parts.join('，') : '没有需要整理的新楼层'}`;
                    if (result.backlog > 0) {
                        if (settings().catchUp) {
                            scheduleCatchUp({ reason: 'command' });
                            return `${head}\n还剩 ${result.backlog} 段，已开始追平（/mem stop 可停）`;
                        }
                        return `${head}\n还剩 ${result.backlog} 段未总结（追平模式已关，再执行一次 /mem now）`;
                    }
                    return head;
                }
                if (action === 'stop') {
                    stopCatchUp();
                    return '已停止追平';
                }
                if (action === 'hide' || action === 'unhide') {
                    const want = action === 'hide' ? !/^(off|0|false|关)$/i.test(arg) : false;
                    settings().hideSummarized = want;
                    persistSettings();
                    const count = want ? await applyPromptHiding() : await restoreHiddenFloors();
                    renderStatus();
                    return want
                        ? `已把 ${count} 楼标记为「不进提示词」（可在面板取消，或 /mem unhide）`
                        : `已还原 ${count} 楼（不再隐藏）`;
                }
                if (action === 'profile') {
                    const ok = await mergeProfile(true);
                    return ok ? '核心档案已更新' : '没有可合并的阶段记录';
                }
                if (action === 'clear') {
                    const touched = clearMemory();
                    applyInjection('');
                    renderStatus('已清空');
                    return touched ? '已清空当前聊天的记忆' : '当前聊天没有记忆';
                }
                if (action === 'recall') return manualRecall(arg);
                if (action === 'forget') return retireByKeyword(arg, true);
                if (action === 'restore') return retireByKeyword(arg, false);
                return '未知操作，可用：status / preview / now / stop / hide / unhide / profile / clear / recall / forget / restore';
            },
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: 'status | preview | now | profile | clear | recall / forget / restore <关键词>',
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                }),
            ],
        }));
        commandRegistered = true;
    } catch (error) {
        console.warn(LOG, '注册 /mem 命令失败', error);
    }
}

/* ------------------------------------------------------------------ */
/* 生命周期钩子（manifest.hooks 指向这四个导出）                        */
/* ------------------------------------------------------------------ */

export async function onInstall() {
    settings();
    persistSettings();
}

export async function onActivate() {
    disposed = false;
    settings();
    bindChat();

    // 主面板内部会一并挂上「总结模型」区块，所以这里只需要建一次
    if (!panel) panel = buildPanel();
    if (!apiPanel && panel) apiPanel = buildApiPanel(panel.querySelector('#stmem-api-slot'));
    // 悬浮按钮：常驻在右下角显示状态，点开是常用项
    buildFab();
    if (!listeners.length) attachEvents();
    registerCommand();

    renderStatus();
    refreshInjection();
    refreshPreview();
    // 刷新页面后把「已总结楼层不进提示词」重新盖一次（隐藏状态存在聊天文件里，
    // 但 DOM 是新渲染的，属性要重新标；账本保证只动我们自己改过的楼）
    void applyPromptHiding();

    // 不在 activate 里 await 生成请求（会拖住酒馆的启动流程），
    // 排到下一个微任务，让界面先出来。
    queueMicrotask(() => {
        if (!disposed) scheduleRun('activate');
    });

    console.log(LOG, 'activated');
}

export function onDisable() {
    disposed = true;
    running = false;
    detachEvents();
    if (scheduleTimer) {
        clearTimeout(scheduleTimer);
        scheduleTimer = null;
    }
    if (catchUpTimer) {
        clearTimeout(catchUpTimer);
        catchUpTimer = null;
    }
    catchUpActive = false;
    catchUpHalt = false;
    summaryAbort?.abort();
    summaryAbort = null;
    applyInjection('');
    // 停用前把「为了省上下文」而隐藏的楼层放回去：否则关掉扩展后这些楼
    // 仍然不会发给模型，用户却没有任何入口知道为什么。
    try {
        void restoreHiddenFloors();
    } catch (error) {
        console.debug(LOG, '还原隐藏楼层失败', error);
    }
    try {
        panel?.remove();
        apiPanel?.remove();
        destroyFab();
    } catch (error) {
        console.debug(LOG, '移除面板失败', error);
    }
    panel = null;
    apiPanel = null;
    console.log(LOG, 'disabled');
}

export async function onClean() {
    try {
        await restoreHiddenFloors();
    } catch { /* 数据清理以变量为主，隐藏还原失败不阻塞 */ }
    destroyFab();
    clearMemory();
    applyInjection('');
    renderStatus('数据已清理');
}
