/**
 * 聊天变量读写层。
 *
 * 为什么直接写 chatMetadata.variables 而不用 getContext().variables.local.set：
 * ST 1.18.0 的 getLocalVariable 会把值过一遍 Number() 判断
 * （public/scripts/variables.js 第 45 行），数组/对象在这种判断下可能被转成数字。
 * 我们要存的是结构化数组，所以直接操作同名容器，再自己调 saveMetadataDebounced()。
 * 存进去的位置和 STScript 的 /getvar /setvar 完全一致，互相能看见。
 */

import { VAR_KEYS } from './constants.js';
import { getContext } from './host.js';
import { clampNoteFields, normalizeMeta } from './layers.js';
import { buildGrams } from './util.js';

/** 条目里统一的衰减字段默认值（具体稳定度由 salience 层按重要度与设置兜底）。 */
const ZERO_SALIENCE = Object.freeze({ imp: 3, s: 0, last: 0, n: 0 });

function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function normSalience(entry) {
    return {
        imp: Math.min(5, Math.max(1, Math.trunc(num(entry?.imp, 3)))),
        s: Math.max(0, num(entry?.s)),
        last: Math.max(0, Math.trunc(num(entry?.last))),
        n: Math.max(0, Math.trunc(num(entry?.n))),
    };
}

function normStage(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const text = String(entry.text || '').trim();
    if (!text) return null;
    const from = Math.max(0, Math.trunc(num(entry.from)));
    const to = Math.max(from, Math.trunc(num(entry.to)));
    return {
        seq: Math.max(0, Math.trunc(num(entry.seq))),
        from,
        to,
        at: Math.max(0, Math.trunc(num(entry.at))),
        text,
        retired: entry.retired === true,
        ...normSalience(entry),
    };
}

/**
 * 规整一条笔记：字段上限与解析层共用 clampNoteFields，缺 id 的用段号+序号补。
 *
 * 为什么要在这里再夹一次：变量是外部可改的（手改聊天文件、别的扩展写同名键），
 * 读进来的东西不能默认"一定是本方写的那份"。
 * @param {unknown} entry
 * @param {number} [index]
 * @returns {object|null}
 */
function normNote(entry, index = 0) {
    if (!entry || typeof entry !== 'object') return null;
    const clamped = clampNoteFields(/** @type {Record<string, any>} */ (entry));
    const what = String(clamped.what || '').trim();
    const clue = String(clamped.clue || '').trim();
    if (!what && !clue) return null;
    const from = Math.max(0, Math.trunc(num(clamped.from)));
    const to = Math.max(from, Math.trunc(num(clamped.to)));
    const seq = Math.max(0, Math.trunc(num(clamped.seq)));
    return {
        ...clamped,
        id: String(clamped.id || '').trim() || `n${seq}-${index}`,
        seq,
        from,
        to,
        at: Math.max(0, Math.trunc(num(clamped.at, from))),
        what,
        clue,
        ...normSalience(clamped),
    };
}

function normArchive(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const gist = String(entry.gist || entry.text || '').trim();
    if (!gist) return null;
    const from = Math.max(0, Math.trunc(num(entry.from)));
    const to = Math.max(from, Math.trunc(num(entry.to)));
    const grams = Array.isArray(entry.grams) && entry.grams.length
        ? entry.grams.map(String)
        : buildGrams(gist, 200);
    return {
        seq: Math.max(0, Math.trunc(num(entry.seq))),
        from,
        to,
        at: Math.max(0, Math.trunc(num(entry.at))),
        gist,
        grams,
        retired: entry.retired === true,
        ...normSalience(entry),
    };
}

function normProfileItem(entry, index) {
    if (!entry || typeof entry !== 'object') return null;
    const text = String(entry.text || '').trim();
    if (!text) return null;
    const name = String(entry.name || `小节${index + 1}`).trim();
    return {
        name,
        text,
        grams: Array.isArray(entry.grams) && entry.grams.length ? entry.grams.map(String) : buildGrams(text, 200),
        retired: entry.retired === true,
        ...normSalience(entry),
    };
}

function normProfile(raw) {
    const at = Math.max(0, Math.trunc(num(raw?.at)));
    if (raw && Array.isArray(raw.items)) {
        const items = raw.items.map(normProfileItem).filter(Boolean);
        return { at, items };
    }
    // 兼容 v1 只有一整块 text 的结构
    const legacy = String(raw?.text || '').trim();
    if (!legacy) return { at, items: [] };
    return { at, items: [{ name: '核心档案', text: legacy, grams: buildGrams(legacy, 200), ...ZERO_SALIENCE }] };
}

/**
 * 当前绑定的聊天 id。
 *
 * 为什么要有这个：`chat_metadata` 是「当前聊天」的容器，而保存是防抖的。
 * 如果写入意图发生在切换聊天之前、落盘发生在切换之后，就会把上一个聊天的
 * 记忆写进新聊天（或反过来把新聊天的空壳覆盖掉旧的）。所以每次写入前核对一次
 * 当前聊天 id，不一致就拒绝写——宁可不写，也不能写错聊天。
 */
let boundChatId = null;

/** 记录「当前是哪个聊天」，activate 与 CHAT_CHANGED 时调用。 */
export function bindChat() {
    try {
        boundChatId = String(getContext().getCurrentChatId?.() ?? '');
    } catch {
        boundChatId = null;
    }
    return boundChatId;
}

/** 写入前核对聊天没被切走（没绑定过就不拦，避免首帧误伤）。 */
function sameChat() {
    if (boundChatId == null) return true;
    let now = '';
    try {
        now = String(getContext().getCurrentChatId?.() ?? '');
    } catch {
        return false;
    }
    if (now === boundChatId) return true;
    console.warn('[st-memory-layers] 聊天已切换，拒绝把记忆写到别的会话（期望 %s，当前 %s）', boundChatId, now);
    return false;
}

/**
 * 当前是否有一份可写的聊天。
 * @returns {boolean}
 */
export function hasChat() {
    const ctx = getContext();
    return Array.isArray(ctx.chat) && ctx.chat.length > 0;
}

/**
 * 拿到聊天变量容器；create=true 时缺了就建。
 * @param {boolean} create
 * @returns {Record<string, unknown>|null}
 */
function bucket(create) {
    const ctx = getContext();
    const metadata = ctx.chatMetadata;
    if (!metadata || typeof metadata !== 'object') return null;
    if (!metadata.variables || typeof metadata.variables !== 'object') {
        if (!create) return null;
        metadata.variables = {};
    }
    return metadata.variables;
}

/**
 * 读四层记忆，并把条目规整成可计算的结构。
 * @returns {{meta:ReturnType<typeof normalizeMeta>, stages:any[], notes:any[], archive:any[], profile:{at:number, items:any[]}}}
 */
export function readMemory() {
    const vars = bucket(false) || {};
    const stages = (Array.isArray(vars[VAR_KEYS.stages]) ? vars[VAR_KEYS.stages] : [])
        .map(normStage)
        .filter(Boolean);
    const archive = (Array.isArray(vars[VAR_KEYS.archive]) ? vars[VAR_KEYS.archive] : [])
        .map(normArchive)
        .filter(Boolean);

    return {
        meta: normalizeMeta(vars[VAR_KEYS.meta]),
        stages,
        notes: (Array.isArray(vars[VAR_KEYS.notes]) ? vars[VAR_KEYS.notes] : [])
            .map(normNote)
            .filter(Boolean),
        archive,
        profile: normProfile(vars[VAR_KEYS.profile]),
    };
}

/**
 * 只读笔记层（宿主接线最常用的那一个）。
 * @returns {object[]}
 */
export function readNotes() {
    const vars = bucket(false) || {};
    const list = vars[VAR_KEYS.notes];
    return (Array.isArray(list) ? list : []).map(normNote).filter(Boolean);
}

/**
 * 只写笔记层。守卫与 writeMemory 完全同一套：hasChat → sameChat → 防抖保存。
 * @param {object[]} notes
 * @returns {boolean}
 */
export function writeNotes(notes) {
    return writeMemory({ notes });
}

/**
 * 写回四层记忆（只写传入的键），随后触发一次防抖保存。
 *
 * 注意 **没有 stages**：旧格式写入通道已关闭（唯一允许碰 mem_stages 的是
 * /mem rebuild 的删除动作，由宿主直接 delete 键）。读通道 readMemory().stages
 * 保留，用来判断"这份聊天是否需要重建"。
 * @param {{meta?:object, notes?:any[], profile?:object, archive?:any[]}} patch
 * @returns {boolean}
 */
export function writeMemory(patch) {
    if (!hasChat()) return false;
    if (!sameChat()) return false;
    const vars = bucket(true);
    if (!vars) return false;

    if (patch.meta !== undefined) vars[VAR_KEYS.meta] = patch.meta;
    if (patch.notes !== undefined) {
        vars[VAR_KEYS.notes] = (Array.isArray(patch.notes) ? patch.notes : []).map(normNote).filter(Boolean);
    }
    if (patch.profile !== undefined) vars[VAR_KEYS.profile] = patch.profile;
    if (patch.archive !== undefined) vars[VAR_KEYS.archive] = patch.archive;

    try {
        getContext().saveMetadataDebounced?.();
    } catch {
        /* 保存失败不影响内存态，下一次写入还会再试 */
    }
    return true;
}

/**
 * 读「我们隐藏过哪些楼层」的账本。
 * 只记本方改过的楼层，还原时就不会把用户自己 /hide 的楼一起放开。
 * @returns {number[]}
 */
export function readHiddenFloors() {
    const vars = bucket(false) || {};
    const list = vars[VAR_KEYS.hidden];
    if (!Array.isArray(list)) return [];
    return list
        .map((value) => Math.trunc(Number(value)))
        .filter((value) => Number.isFinite(value) && value >= 0);
}

/**
 * 写回隐藏账本。
 * @param {number[]} ids
 * @returns {boolean}
 */
export function writeHiddenFloors(ids) {
    if (!hasChat()) return false;
    if (!sameChat()) return false;
    const vars = bucket(true);
    if (!vars) return false;
    vars[VAR_KEYS.hidden] = (Array.isArray(ids) ? ids : [])
        .map((value) => Math.trunc(Number(value)))
        .filter((value) => Number.isFinite(value) && value >= 0);
    try {
        getContext().saveMetadataDebounced?.();
    } catch {
        /* 忽略：下次写入会再试 */
    }
    return true;
}

/**
 * 清空当前聊天的记忆（只删本扩展的四个键，不动别人的变量）。
 * @returns {boolean}
 */
export function clearMemory() {
    if (!sameChat()) return false;
    const vars = bucket(false);
    if (!vars) return false;
    let touched = false;
    for (const key of Object.values(VAR_KEYS)) {
        if (Object.hasOwn(vars, key)) {
            delete vars[key];
            touched = true;
        }
    }
    if (touched) {
        try {
            getContext().saveMetadataDebounced?.();
        } catch {
            /* 同上 */
        }
    }
    return touched;
}
