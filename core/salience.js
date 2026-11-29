/**
 * 记忆的“生老病死”：可检索度衰减、下沉分层、被提起后的加固。
 *
 * 模型借用艾宾浩斯 / FSRS 的思路，但把时间刻度换成**楼层**：
 *   R = 2^(-Δ / s)
 *   Δ = 距上次被提起过了多少楼
 *   s = 稳定度（半衰期，单位楼）。s 越大，同样 Δ 下 R 越高，也就是沉得越慢。
 *
 * 为什么用楼层而不是真实小时：聊天的“时间”就是新内容。挂机一周不产生新楼层，
 * 模型看到的上下文也没变，记忆就不该变淡；反过来连聊 50 楼，旧事会真的被挤远。
 * 这条路也更可测——不需要注入时钟就能写确定性测试。
 *
 * 被提起时：
 *   s ← s × (1 + gain × (1 - R))
 *   Δ 归零（last = 当前楼），R 立刻回到 1。
 * R 越低（沉得越深）时提起的增益越大，这正好对应“间隔复习效果更好”。
 */

import { clampFloat } from './util.js';

/** 曲线相关默认值；真正的值来自设置，这里只做兜底。 */
export const SALIENCE = Object.freeze({
    /** 半衰期：默认 40 楼后还记着一半 */
    stability: 40,
    /** 浅层阈值：R ≥ hot 视为“记得”，默认注入 */
    hot: 0.5,
    /** 下沉阈值：R < cold 视为“沉底”，折成索引、不再主动注入 */
    cold: 0.25,
    /** 每次被提起的加固系数 */
    gain: 1.2,
    /** 稳定度上限，防止反复提起后 s 无限膨胀 */
    maxStability: 2000,
    /** 重要度兜底：没判定出来的按普通推进处理 */
    importance: 3,
});

/**
 * 重要度 → 初始半衰期的乘数。
 * 1..5 对应“可忽略的琐事”到“不可磨灭的大事”，
 * 让「杀了一个人」和「街上丢了张废纸」在出生时就差两个数量级。
 */
export const IMPORTANCE_SCALE = Object.freeze({
    1: 0.2,
    2: 0.5,
    3: 1,
    4: 2.5,
    5: 6,
});

/** 达到这个重要度就永久锚定：不折成索引、不因 R 低被剔除。 */
export const ANCHOR_IMPORTANCE = 5;

/**
 * 把任意输入夹成 1..5 的整数重要度。
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeImportance(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return SALIENCE.importance;
    return Math.min(5, Math.max(1, Math.round(n)));
}

/**
 * 是否“刻骨铭心”的锚点记忆。
 * @param {{imp?:number}} item
 * @returns {boolean}
 */
export function isAnchor(item) {
    return normalizeImportance(item?.imp) >= ANCHOR_IMPORTANCE;
}

/**
 * 按重要度算出的初始稳定度（还没被提起过时的半衰期）。
 * @param {unknown} importance
 * @param {number} halfLife
 * @returns {number}
 */
export function baseStability(importance, halfLife) {
    const scale = IMPORTANCE_SCALE[normalizeImportance(importance)] ?? 1;
    const base = Math.max(1, Number(halfLife) || SALIENCE.stability);
    return Math.max(1, base * scale);
}

/**
 * 彻底遗忘：把可检索度掉到阈值以下的归档条目整个删掉（锚点永不遗忘）。
 *
 * L4 已经只存「楼层区间 + 一句话索引」，再往下沉就没有检索价值了；
 * 按遗忘曲线它已经从“想不起来”变成“不记得有这回事”，继续留着只是占变量。
 * 原文仍在聊天记录里，只是本扩展不再持有它的索引。
 * @param {Array<object>} entries
 * @param {{floor:number, forgetR:number, halfLife?:number}} input
 * @returns {{kept:Array<object>, forgotten:Array<object>}}
 */
export function purgeForgotten(entries, { floor, forgetR, halfLife }) {
    const list = Array.isArray(entries) ? entries : [];
    const threshold = Math.max(0, Number(forgetR) || 0);
    if (threshold <= 0) return { kept: list.slice(), forgotten: [] };

    const kept = [];
    const forgotten = [];
    for (const item of list) {
        if (isAnchor(item)) {
            kept.push(item);
            continue;
        }
        const r = retrievability(
            elapsed({ item, floor }),
            stabilityOf(item, halfLife),
        );
        if (r < threshold) forgotten.push(item);
        else kept.push(item);
    }
    return { kept, forgotten };
}

function clamp01(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
}

/**
 * 距离上次被提起经过的楼数。
 * @param {{item:{last?:number}, floor:number}} input
 * @returns {number}
 */
export function elapsed({ item, floor }) {
    const current = Math.max(0, Math.trunc(Number(floor) || 0));
    const last = Math.max(0, Math.trunc(Number(item?.last) || 0));
    return Math.max(0, current - last);
}

/**
 * 可检索度 R ∈ [0, 1]。
 * @param {number} elapsedValue
 * @param {number} stability
 * @returns {number}
 */
export function retrievability(elapsedValue, stability) {
    const s = Math.max(1, Number(stability) || SALIENCE.stability);
    const delta = Math.max(0, Number(elapsedValue) || 0);
    return clamp01(2 ** (-delta / s));
}

/**
 * 分层：hot 浅层 / warm 中层 / cold 深层。
 * @param {number} r
 * @param {{hot?:number, cold?:number}} [thresholds]
 * @returns {'hot'|'warm'|'cold'}
 */
export function tierOf(r, thresholds = {}) {
    const hot = clampFloat(thresholds.hot, 0.05, 0.99, SALIENCE.hot);
    const cold = clampFloat(thresholds.cold, 0.01, hot - 0.01, SALIENCE.cold);
    if (r >= hot) return 'hot';
    if (r >= cold) return 'warm';
    return 'cold';
}

/**
 * 条目的实际稳定度：已经被提起过就用存下来的 s；没提起过就按重要度换算初始半衰期。
 * @param {{s?:number, imp?:number}} item
 * @param {number} halfLife
 * @returns {number}
 */
export function stabilityOf(item, halfLife = SALIENCE.stability) {
    const s = Number(item?.s);
    if (Number.isFinite(s) && s > 0) return s;
    return baseStability(item?.imp, halfLife);
}

/**
 * 给一条记忆算出当前状态。
 * @param {{item:object, id:string, floor:number, settings:{halfLife:number, hot:number, cold:number}}} input
 * @returns {{id:string, item:object, elapsed:number, r:number, tier:'hot'|'warm'|'cold', anchor:boolean}}
 */
export function annotate({ item, id, floor, settings }) {
    const stability = stabilityOf(item, settings?.halfLife);
    const passed = elapsed({ item, floor });
    const r = retrievability(passed, stability);
    return { id, item, elapsed: passed, r, tier: tierOf(r, settings), anchor: isAnchor(item) };
}

/**
 * 被提起一次：加固稳定度、归零计时、次数 +1。
 * 只应在条目「沉下去之后又被捞回来」时调用；已经在浅层的条目重复注入不加成，
 * 否则每一轮都注入会让 s 无限膨胀。
 * @param {object} item
 * @param {{floor:number, r:number, gain:number, maxStability:number, halfLife?:number}} input
 * @returns {object}
 */
export function recall(item, { floor, r, gain, maxStability, halfLife }) {
    const currentStability = stabilityOf(item, halfLife);
    const boost = 1 + Math.max(0, Number(gain) || 0) * (1 - clamp01(r));
    const nextStability = Math.min(
        clampFloat(maxStability, 1, 100000, SALIENCE.maxStability),
        Math.max(1, currentStability * boost),
    );
    return {
        ...item,
        s: Number(nextStability.toFixed(3)),
        last: Math.max(0, Math.trunc(Number(floor) || 0)),
        n: Math.max(0, Math.trunc(Number(item?.n) || 0)) + 1,
    };
}

/**
 * 排序：锚点记忆永远排最前，其余按可检索度。
 * @param {Array<{r:number, item:object}>} rows
 * @returns {Array}
 */
export function rankForInjection(rows) {
    return [...rows].sort((a, b) =>
        (Number(isAnchor(b.item)) - Number(isAnchor(a.item)))
        || (Number(b.r) || 0) - (Number(a.r) || 0)
        || (Number(b.item?.last) || 0) - (Number(a.item?.last) || 0));
}

/**
 * 按可检索度排序（高的在前），同分按楼层靠后的优先。
 * @param {Array<{r:number, item:object}>} rows
 * @returns {Array}
 */
export function byRetrievability(rows) {
    return [...rows].sort((a, b) =>
        (Number(b.r) || 0) - (Number(a.r) || 0)
        || (Number(b.item?.last) || 0) - (Number(a.item?.last) || 0));
}
