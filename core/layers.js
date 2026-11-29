/**
 * 四层记忆的纯逻辑：分片选择、档案合并门槛、相关性检索、下沉折叠、注入拼装。
 * 这个文件不 import 宿主模块，全部函数可在 Node 里直接跑。
 */

import { SCHEMA_VERSION } from './constants.js';
import { buildGrams, clampInt, clipText, floorLabel } from './util.js';

/**
 * 把聊天变量里读到的 meta 规整成可信结构（旧值缺字段、被改成字符串都能兜住）。
 * @param {unknown} raw
 * @returns {{v:number, cursor:number, stageSeq:number, profileAt:number, updatedAt:number, failures:number}}
 */
export function normalizeMeta(raw) {
    const m = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {};
    const n = (value) => {
        const num = Number(value);
        return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
    };
    return {
        v: SCHEMA_VERSION,
        /** 下一个待总结的楼层下标（0 起点） */
        cursor: n(m.cursor),
        /** 历史累计生成过多少段阶段记录（单调递增，折叠归档后也不回退） */
        stageSeq: n(m.stageSeq),
        /** 已经被核心档案吸收到第几段 */
        profileAt: n(m.profileAt),
        updatedAt: n(m.updatedAt),
        failures: n(m.failures),
    };
}

/**
 * 选出下一段要总结的楼层区间。
 * 只在「已到 chunkSize 门槛」且「不侵入尾部保留区」时返回。
 * @param {{totalFloors:number, cursor:number, recentKeep:number, chunkSize:number}} input
 * @returns {{from:number, to:number}|null}
 */
export function selectNextChunk({ totalFloors, cursor, recentKeep, chunkSize }) {
    const total = Math.max(0, Math.trunc(Number(totalFloors) || 0));
    const start = Math.max(0, Math.trunc(Number(cursor) || 0));
    const keep = clampInt(recentKeep, 0, 100, 8);
    const size = clampInt(chunkSize, 4, 200, 20);

    const limit = total - keep;
    if (start >= limit) return null;
    if (limit - start < size) return null;

    return { from: start, to: Math.min(start + size, limit) - 1 };
}

/**
 * 外圈进度：离"下一次可以总结"还有多近。
 *
 * 约定（产品决定，别随手改）：
 * - 开了自动整理 → 环按"已攒楼数 / 每段楼数"增长，攒满即触发；
 * - 关了自动整理 → 环**始终满**，意思是"随时可以手动总结"；
 * - 聊天还没长到保留楼数（available 为负）→ 0，环空着。
 * @param {{totalFloors?:number, cursor?:number, recentKeep?:number, chunkSize?:number, autoRun?:boolean}} input
 * @returns {{available:number, required:number, need:number, percent:number, manual:boolean}}
 */
export function chunkProgress({ totalFloors = 0, cursor = 0, recentKeep = 8, chunkSize = 20, autoRun = true } = {}) {
    const total = Math.max(0, Math.trunc(Number(totalFloors) || 0));
    const start = Math.max(0, Math.trunc(Number(cursor) || 0));
    const keep = clampInt(recentKeep, 0, 100, 8);
    const required = clampInt(chunkSize, 4, 200, 20);
    const available = total - keep - start;

    if (!autoRun) {
        return { available, required, need: 0, percent: 100, manual: true };
    }

    return {
        available,
        required,
        need: Math.max(0, required - available),
        percent: Math.max(0, Math.min(100, Math.round((available / required) * 100))),
        manual: false,
    };
}

/**
 * "正在等重试"那一段的环：按**剩余重试次数**递减。
 *
 * 为什么按剩余而不是已用：用户看这个环是想知道"还剩几次机会"，用满 → 用空
 * 与失败后变红是连贯的叙事；按已用会从空涨到满，视觉上像在变好。
 * @param {{remaining?:number, total?:number}} input
 * @returns {{remaining:number, total:number, percent:number}}
 */
export function retryProgress({ remaining = 0, total = 0 } = {}) {
    const t = Math.max(0, Math.trunc(Number(total) || 0));
    const r = Math.max(0, Math.min(t, Math.trunc(Number(remaining) || 0)));
    return { remaining: r, total: t, percent: t > 0 ? Math.round((r / t) * 100) : 0 };
}

/**
 * 悬浮按钮该显示哪个状态（纯函数，优先级即参数顺序）。
 *
 * 顺序是产品决定，不要随手调：停用 > 正在跑 > 等重试 > 跑过但重试用尽 > 冷却 > 就绪。
 * 其中"重试用尽"优先于"冷却"，因为冷却只是暂时的、红色才是真的出事了。
 * @param {{enabled?:boolean, running?:boolean, retrying?:boolean, halted?:boolean, coolingDown?:boolean}} input
 * @returns {'off'|'run'|'retry'|'failed'|'cool'|'idle'}
 */
export function pickFabStateKey({ enabled = true, running = false, retrying = false, halted = false, coolingDown = false } = {}) {
    if (!enabled) return 'off';
    if (running && retrying) return 'retry';
    if (running) return 'run';
    if (halted) return 'failed';
    if (coolingDown) return 'cool';
    return 'idle';
}

/**
 * 悬浮按钮用的进度：已总结多少楼 / 一共该总结多少楼。
 *
 * `limit` 是"可总结到的楼层上限"（总楼数减尾部保留），不是总楼数——
 * 尾部保留永远不总结，算进分母会让进度永远到不了头。
 * @param {{totalFloors?:number, cursor?:number, recentKeep?:number, backlog?:number}} input
 * @returns {{done:number, limit:number, percent:number, pending:number}}
 */
export function progressOf({ totalFloors = 0, cursor = 0, recentKeep = 8, backlog = 0 } = {}) {
    const total = Math.max(0, Math.trunc(Number(totalFloors) || 0));
    const start = Math.max(0, Math.trunc(Number(cursor) || 0));
    const keep = clampInt(recentKeep, 0, 100, 8);
    const limit = Math.max(0, total - keep);
    const done = Math.min(start, limit);
    const percent = limit > 0 ? Math.round((done / limit) * 100) : 0;

    return {
        done,
        limit,
        percent: Math.max(0, Math.min(100, percent)),
        pending: Math.max(0, Math.trunc(Number(backlog) || 0)),
    };
}

/**
 * 这一轮到底有没有活干（纯函数，不碰宿主、不花请求）。
 *
 * 为什么要有它：事件触发是「每回合都来」，但真正能总结要攒满一整段。
 * 早期实现是每回合都进 `runPipeline`，靠 `selectNextChunk` 返回 null 才没花钱，
 * 副作用是每轮回一句都闪一下「正在整理记忆…」、拿一次运行锁、还顺带跑归档折叠。
 * 把判断提到前面，没活干就安静跳过。
 * @param {{
 *   totalFloors?:number, cursor?:number, recentKeep?:number, chunkSize?:number,
 *   stageSeq?:number, profileAt?:number, profileEvery?:number,
 *   foldable?:number, forgettable?:number,
 * }} input
 * @returns {{run:boolean, reason:'chunk'|'profile'|'housekeeping'|'idle', needFloors:number}}
 */
export function planRun({
    totalFloors = 0,
    cursor = 0,
    recentKeep = 8,
    chunkSize = 20,
    stageSeq = 0,
    profileAt = 0,
    profileEvery = 4,
    foldable = 0,
    forgettable = 0,
} = {}) {
    const total = Math.max(0, Math.trunc(Number(totalFloors) || 0));
    const start = Math.max(0, Math.trunc(Number(cursor) || 0));
    const keep = clampInt(recentKeep, 0, 100, 8);
    const size = clampInt(chunkSize, 4, 200, 20);
    // available 可以是负数：聊天还没长到保留楼数时，"还能总结多少楼"是负的。
    // 以前这里 clamp 到 0，于是短聊天会谎报"再攒 20 楼"，实际要 25 楼（0+20+8-3）。
    const available = total - keep - start;
    const needFloors = Math.max(0, size - available);

    // 攒满一段：真正会调模型的活
    if (available >= size) return { run: true, reason: 'chunk', needFloors: 0 };

    // 够数该合并核心档案（也是一次调用）
    const every = clampInt(profileEvery, 2, 50, 4);
    if (Number(stageSeq || 0) - Number(profileAt || 0) >= every) {
        return { run: true, reason: 'profile', needFloors };
    }

    // 内务：有该折叠的阶段、或有该彻底遗忘的归档（不花调用，但确实要改数据）
    if (Number(foldable || 0) > 0 || Number(forgettable || 0) > 0) {
        return { run: true, reason: 'housekeeping', needFloors };
    }

    return { run: false, reason: 'idle', needFloors };
}

/**
 * 是否该合并核心档案了（L3）。
 * @param {{stageSeq:number, profileAt:number}} meta
 * @param {{profileEvery:number}} options
 * @returns {boolean}
 */
export function needsProfileMerge(meta, { profileEvery }) {
    const every = clampInt(profileEvery, 2, 50, 4);
    return Number(meta?.stageSeq || 0) - Number(meta?.profileAt || 0) >= every;
}

/**
 * 把一段阶段记录折成归档条目：保留楼层区间（回捞原文的地址）、索引、特征串、
 * 重要度，以及衰减状态（s/last/n）——折下去不等于清空记忆。
 * @param {{seq:number, from:number, to:number, at:number, text:string, s?:number, last?:number, n?:number, imp?:number}} stage
 * @returns {{seq:number, from:number, to:number, at:number, gist:string, grams:string[], imp:number, s:number, last:number, n:number}}
 */
export function makeArchiveEntry(stage) {
    const text = String(stage?.text || '').trim();
    const at = Math.max(0, Math.trunc(Number(stage?.at) || 0));
    return {
        seq: Math.max(0, Math.trunc(Number(stage?.seq) || 0)),
        from: Math.max(0, Math.trunc(Number(stage?.from) || 0)),
        to: Math.max(0, Math.trunc(Number(stage?.to) || 0)),
        at,
        gist: text.length > 60 ? `${text.slice(0, 60)}…` : text,
        grams: buildGrams(text, 200),
        imp: Math.min(5, Math.max(1, Math.trunc(Number(stage?.imp) || 3))),
        s: Math.max(0, Number(stage?.s) || 0),
        last: Math.max(0, Math.trunc(Number(stage?.last) || 0)),
        n: Math.max(0, Math.trunc(Number(stage?.n) || 0)),
    };
}

/**
 * 相关性打分：中文二字窗口命中算 1 分，较长的英文/数字词命中算 3 分。
 * @param {{grams?:string[]}} item
 * @param {{queryGrams:Set<string>, queryLower:string}} query
 * @returns {number}
 */
export function scoreOverlap(item, { queryGrams, queryLower }) {
    const grams = Array.isArray(item?.grams) ? item.grams : [];
    let score = 0;
    for (const gram of grams) {
        if (!queryGrams.has(gram)) continue;
        score += gram.length >= 3 && /[a-z0-9]/.test(gram) && queryLower.includes(gram) ? 3 : 1;
    }
    return score;
}

/**
 * 准备一次检索查询。
 * @param {string} queryText
 * @returns {{queryGrams:Set<string>, queryLower:string, empty:boolean}}
 */
export function makeQuery(queryText) {
    const grams = buildGrams(queryText, 400);
    return {
        queryGrams: new Set(grams),
        queryLower: String(queryText || '').toLowerCase(),
        empty: grams.length === 0,
    };
}

/**
 * 在候选行里找相关内容。行结构：{ id, item, r, tier }。
 * @param {Array<{id:string, item:object, r:number, tier:string}>} rows
 * @param {{queryGrams:Set<string>, queryLower:string, empty:boolean}} query
 * @param {{limit?:number, minScore?:number}} [options]
 * @returns {Array<{row:object, score:number}>}
 */
export function matchRows(rows, query, { limit = 2, minScore = 2 } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const cap = clampInt(limit, 0, 5, 2);
    if (!cap || !list.length || query.empty) return [];

    const scored = [];
    for (const row of list) {
        const grams = Array.isArray(row.item?.grams)
            ? row.item.grams
            : buildGrams(row.item?.text || row.item?.gist || '', 200);
        const score = scoreOverlap({ grams }, query);
        if (score >= minScore) scored.push({ row, score });
    }

    scored.sort((a, b) => b.score - a.score || (Number(b.row.r) || 0) - (Number(a.row.r) || 0));
    return scored.slice(0, cap);
}

/**
 * 决定哪些已吸收的阶段要折进归档（下沉）。
 * 规则：先折「可检索度低于冷阈值」的；若仍超出数量上限，再按最冷的顺序补折。
 * @param {{candidates:Array<{id:string, r:number}>, totalStages:number, keepStages:number, coldR:number}} input
 * @returns {Set<string>}
 */
export function chooseFolds({ candidates, totalStages, keepStages, coldR }) {
    const list = Array.isArray(candidates) ? candidates : [];
    const keep = clampInt(keepStages, 1, 20, 4);
    const total = Math.max(0, Math.trunc(Number(totalStages) || 0));
    const cold = Math.max(0, Number(coldR) || 0);

    const sorted = [...list].sort((a, b) => (Number(a.r) || 0) - (Number(b.r) || 0));
    const chosen = new Set();

    for (const row of sorted) {
        if ((Number(row.r) || 0) < cold) chosen.add(row.id);
    }

    let remaining = total - chosen.size;
    for (const row of sorted) {
        if (remaining <= keep) break;
        if (chosen.has(row.id)) continue;
        chosen.add(row.id);
        remaining -= 1;
    }

    return chosen;
}

/**
 * 这一楼是不是已经整理过了（用来从界面里收起）。
 *
 * 边界就是游标：`cursor` 之前的楼层都进过阶段摘要，折叠成归档的也在这个区间里。
 * 尾部保留区（cursor 之后）永远可见。
 * @param {number} floorId
 * @param {number} cursor
 * @returns {boolean}
 */
export function isFoldedFloor(floorId, cursor) {
    const id = Math.trunc(Number(floorId));
    const limit = Math.trunc(Number(cursor));
    if (!Number.isFinite(id) || !Number.isFinite(limit) || id < 0) return false;
    return limit > 0 && id < limit;
}

/**
 * 追平循环的下一步决策（纯函数，便于测试）。
 *
 * 为什么需要它：追平是一轮一轮排定时器，`running` 是全局单例。
 * 如果某一轮回来时发现「已经有一轮在跑」（用户发消息触发了整理），
 * 这不算失败，也不该中止整条链——延后再试就行；否则用户多聊两句，
 * 追平就永久停在半路，看起来像“自己停了”。
 * @param {{ok?:boolean, reason?:string, backlog?:number}} result
 * @returns {'continue'|'retry'|'done'|'halt'}
 */
export function nextCatchUpStep(result) {
    if (!result || result.ok !== true) {
        const reason = String(result?.reason || '');
        // 被占用不是失败：等这一轮结束再来
        if (reason === '正在整理中' || reason === '宿主正在生成') return 'retry';
        return 'halt';
    }
    return Number(result.backlog) > 0 ? 'continue' : 'done';
}

/**
 * 还剩几段没总结（追平模式的进度显示与停止条件都用它）。
 * @param {{totalFloors:number, cursor:number, recentKeep:number, chunkSize:number}} input
 * @returns {number}
 */
export function backlogCount({ totalFloors, cursor, recentKeep, chunkSize }) {
    const limit = Math.max(0, Math.trunc(Number(totalFloors) || 0) - Math.max(0, Math.trunc(Number(recentKeep) || 0)));
    const size = Math.max(1, Math.trunc(Number(chunkSize) || 1));
    const start = Math.max(0, Math.trunc(Number(cursor) || 0));
    if (limit - start < size) return 0;
    return Math.floor((limit - start) / size);
}

/**
 * 按楼层升序排（渲染用）。选择用可检索度，呈现必须按时间，否则旧事会排在新事前面。
 * @param {Array<{item:object}>} rows
 * @returns {Array}
 */
export function sortByFloor(rows) {
    return [...rows].sort((a, b) =>
        (Number(a.item?.from) || 0) - (Number(b.item?.from) || 0)
        || (Number(a.item?.to) || 0) - (Number(b.item?.to) || 0));
}

/**
 * 判断一条记忆是否被「关键词 / 楼层 / 序号」命中（作废、手动检索共用）。
 * @param {object} item
 * @param {{numeric?:number|null, query?:{queryGrams:Set<string>, queryLower:string, empty:boolean}, minScore?:number}} target
 * @returns {boolean}
 */
export function itemMatchesQuery(item, { numeric = null, query = null, minScore = 2 } = {}) {
    if (numeric !== null && numeric !== undefined) {
        if (Number(item?.seq) === Number(numeric)) return true;
        const from = Number(item?.from);
        const to = Number(item?.to);
        if (Number.isFinite(from) && Number.isFinite(to) && Number(numeric) >= from && Number(numeric) <= to) return true;
    }
    if (!query || query.empty) return false;
    const grams = Array.isArray(item?.grams)
        ? item.grams
        : buildGrams(item?.text || item?.gist || item?.name || '', 200);
    return scoreOverlap({ grams }, query) >= minScore;
}

/**
 * 拼注入块。
 * blocks 按渲染顺序给：当前状态 → 历史事件 → 被提起。
 * reserveForLastBlock 会给最后一块预留字符，避免「越满越先丢掉刚捞回来的东西」。
 * @param {{blocks:Array<{title:string, lines:string[]}>, maxChars:number, reserveForLastBlock?:number, preamble?:string}} input
 * @returns {string}
 */
export function composeInjection({ blocks, maxChars, reserveForLastBlock = 0, preamble = '' }) {
    const budget = clampInt(maxChars, 200, 8000, 1200);
    const list = Array.isArray(blocks)
        ? blocks.filter((block) => block && Array.isArray(block.lines) && block.lines.length)
        : [];

    const head = clipText(
        String(preamble || '').trim(),
        Math.max(40, Math.floor(budget * 0.35) - 2),
    );
    const headCost = head ? head.length + 2 : 0;
    if (!list.length) return '';

    const reserve = list.length > 1
        ? clampInt(reserveForLastBlock, 0, Math.floor(budget * 0.6), 0)
        : 0;

    const rendered = [];
    let used = headCost;

    for (let i = 0; i < list.length; i += 1) {
        const block = list[i];
        const isLast = i === list.length - 1;
        const cap = isLast ? budget : budget - reserve;
        const title = String(block.title || '');
        const collected = [];

        for (const raw of block.lines) {
            const line = String(raw || '').trim();
            if (!line) continue;
            const titleCost = collected.length === 0 ? title.length + 1 : 0;
            const cost = line.length + 1 + titleCost;
            if (used + cost > cap) {
                // 最后一块是「被提起」——它由用户当前这句话直接触发，最该出现在提示词里。
                // 一条摘录就可能比预留空间长（recallChars 默认 400），整块丢掉等于白打捞，
                // 所以这里截断收下：宁可短一点，也别把刚捞回来的记忆弄丢。
                if (isLast && collected.length === 0) {
                    const room = cap - used - titleCost - 2;
                    if (room > 24) collected.push(clipText(line, room));
                }
                break;
            }
            collected.push(line);
            used += cost;
        }

        if (collected.length) rendered.push(`${title}\n${collected.join('\n')}`);
    }

    if (!rendered.length) return '';
    return [head, ...rendered].filter(Boolean).join('\n\n').trim();
}

/**
 * 生成一行带楼层标注的记忆行。
 * @param {{from:number, to:number}} item
 * @param {string} text
 * @returns {string}
 */
export function memoryLine(item, text) {
    return `· ${floorLabel(item?.from, item?.to)} ${String(text || '').trim()}`;
}
