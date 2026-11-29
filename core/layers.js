/**
 * 四层记忆的纯逻辑：分片选择、档案合并门槛、相关性检索、下沉折叠、注入拼装。
 * 这个文件不 import 宿主模块，全部函数可在 Node 里直接跑。
 */

import { DEFAULT_SETTINGS, INJECT_CAPS, MAX_NOTES_TOTAL, NOTE_ANCHOR_IMP, NOTE_FIELD_LIMITS, NOTE_SOFT_CAP, SCHEMA_MIN_READABLE, SCHEMA_VERSION } from './constants.js';
import { buildGrams, clampInt, clipText, floorLabel } from './util.js';

/**
 * 按统一上限把一条笔记的字段夹紧（超长用省略号裁，不原样写入）。
 *
 * 为什么必须在上限处做：模型写 2000 字的 out 也照样"格式正确"，
 * 只靠提示词说"600 字"挡不住；而单条笔记破几百字，索引行就会被一条撑爆。
 * 上限表见 constants.NOTE_FIELD_LIMITS（quote ≤40 是冻结项）。
 * @param {object} note
 * @returns {object} 新的笔记对象（不改入参）
 */
export function clampNoteFields(note) {
    const item = note && typeof note === 'object' ? /** @type {Record<string, any>} */ (note) : {};
    const limits = NOTE_FIELD_LIMITS;
    // clipText 是"截到 n 再补省略号"，产出 n+1 个字；这里传 max-1，
    // 保证裁完正好 ≤ max（否则每个字段都会静默超限一个字）。
    const clip = (value, max) => {
        const text = String(value ?? '').trim();
        return text.length > max ? clipText(text, Math.max(1, max - 1)) : text;
    };
    const who = (Array.isArray(item.who) ? item.who : String(item.who || '').split(/[、,，/／+＋]/))
        .map((name) => String(name || '').trim())
        .filter(Boolean)
        .slice(0, limits.who)
        .map((name) => (name.length > limits.whoItem ? clipText(name, Math.max(1, limits.whoItem - 1)) : name));

    return {
        ...item,
        kind: item.kind,
        time: clip(item.time, limits.time),
        place: clip(item.place, limits.place),
        who,
        what: clip(item.what, limits.what),
        out: clip(item.out, limits.out),
        quote: clip(item.quote, limits.quote),
        clue: clip(item.clue, limits.clue),
    };
}

/**
 * 这个版本的数据能不能读。
 *
 * 为什么单独一个函数：v3 是"只有 mem_stages 散文"的旧结构，v4 才有笔记数组。
 * 读侧必须同时接受两者，否则老聊天升级扩展后直接读不出记忆（比丢功能更糟的是丢数据感）。
 * @param {unknown} version
 * @returns {boolean}
 */
export function isSupportedSchema(version) {
    const v = Number(version);
    return Number.isFinite(v) && v >= SCHEMA_MIN_READABLE && v <= SCHEMA_VERSION;
}

/**
 * 这份数据是不是"旧格式、需要重建"。
 *
 * v2/v3 只有 mem_stages 散文，而 v5 已废弃该结构：读进来也只能当摘要用，
 * 等于把新方法的上限按死在旧数据上。所以宿主看到 true 就提示用户跑 /mem rebuild，
 * 不要试图兼容读取（无版本号的历史数据也按旧格式算，宁可让用户重建一次）。
 * @param {unknown} version
 * @returns {boolean}
 */
export function isLegacyChat(version) {
    const v = Number(version);
    if (!Number.isFinite(v)) return true;
    return v < SCHEMA_MIN_READABLE;
}

/**
 * 挑出该下沉（折进 L4 归档）的笔记 id。
 *
 * 规则，按顺序判断，一条不合格就跳过：
 *   1. `imp === anchorImp`（默认 5）**永不下沉** —— 与"永久锚点"语义一致；
 *   2. `retired === true` 不下沉 —— 等用户自己处理，别替他决定；
 *   3. 只有 `r < coldR` 才下沉（**等于**阈值不下沉，与 chooseFolds 的"低于才折"一致）；
 *   4. 其余一律不下沉。
 *
 * 刻意**不做**"必须先被核心档案吸收"的前置：笔记要不要下沉取决于"还需不需要被检索"，
 * 而不是"有没有被总结过"。下沉只是把细节挪到 L4 地址里，原文随时能按楼层回捞。
 *
 * r 由宿主用现有 salience 层算好再传（这个函数保持纯函数，不碰时间也不碰设置）。
 * @param {Array<{id?:string, r?:number, imp?:number, seq?:number, retired?:boolean}>} rows
 * @param {{coldR?:number, anchorImp?:number}} [options]
 * @returns {Set<string>}
 */
export function chooseNoteFolds(rows, { coldR = DEFAULT_SETTINGS.coldR, anchorImp = NOTE_ANCHOR_IMP } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const cold = Math.max(0, Number(coldR) || 0);
    const anchor = clampInt(anchorImp, 1, 5, NOTE_ANCHOR_IMP);

    /** @type {Set<string>} */
    const chosen = new Set();
    for (const row of list) {
        if (!row || typeof row !== 'object') continue;
        const id = String(row.id || '').trim();
        if (!id) continue;
        if (Number(row.imp) === anchor) continue;
        if (row.retired === true) continue;
        const r = Number(row.r);
        if (!Number.isFinite(r)) continue;
        if (r < cold) chosen.add(id);
    }
    return chosen;
}

/**
 * 按条数预算挑出要下沉的笔记（软上限下沉）。
 *
 * 与 chooseNoteFolds 的分工：那个看"还需不需要被检索"（R 掉下去），
 * 这个看"L2 会不会太胖"（规模兜底）。两者结果可以重叠，宿主做并集去重。
 *
 * 规则：不超 cap 就返回空 Set；超出部分按 r 升序取最冷的；
 * `imp === anchorImp` 与 `retired` 不参与（它们推高实际条数，允许超出 cap——
 * 宁可超，也不动锚点和用户已退休的条目）。同 r 时按 id 升序兜底，保证结果稳定。
 * @param {Array<{id?:string, r?:number, imp?:number, retired?:boolean}>} rows
 * @param {{cap?:number, anchorImp?:number}} [options]
 * @returns {Set<string>}
 */
export function chooseNoteFoldsByBudget(rows, { cap = NOTE_SOFT_CAP, anchorImp = NOTE_ANCHOR_IMP } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const limit = Math.max(1, Math.trunc(Number(cap) || NOTE_SOFT_CAP));
    const anchor = clampInt(anchorImp, 1, 5, NOTE_ANCHOR_IMP);
    if (list.length <= limit) return new Set();

    const over = list.length - limit;
    const eligible = [];
    for (let index = 0; index < list.length; index += 1) {
        const row = list[index];
        if (!row || typeof row !== 'object') continue;
        const id = String(row.id || '').trim();
        if (!id) continue;
        if (Number(row.imp) === anchor) continue;
        if (row.retired === true) continue;
        const r = Number(row.r);
        eligible.push({ id, r: Number.isFinite(r) ? r : 0, index });
    }

    eligible.sort((a, b) => a.r - b.r
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        || a.index - b.index);

    /** @type {Set<string>} */
    const chosen = new Set();
    for (const row of eligible.slice(0, over)) chosen.add(row.id);
    return chosen;
}

/**
 * 把 dreaming 报"过时"的 id 对应到真实笔记上，对不上的单独列出。
 *
 * 为什么要分两步：parseDreamOutput 只认字面 id，无法知道它还在不在；
 * 这里做匹配，把"已不存在的 id"显式交回宿主（进 skipped 日志），不静默吞掉。
 * @param {Array<object>} notes
 * @param {string[]} staleIds
 * @returns {{rows:Array<object>, unknown:string[]}}
 */
export function matchStaleIds(notes, staleIds) {
    const list = Array.isArray(notes) ? notes.filter((note) => note && typeof note === 'object') : [];
    const ids = (Array.isArray(staleIds) ? staleIds : []).map((item) => String(item || '').trim()).filter(Boolean);
    const byId = new Map(list.map((note) => [String(note.id || ''), note]));

    /** @type {Array<object>} */
    const rows = [];
    /** @type {string[]} */
    const unknown = [];
    const seen = new Set();
    for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const note = byId.get(id);
        if (note) rows.push(note);
        else unknown.push(id);
    }
    return { rows, unknown };
}

/**
 * 挑出"LLM 判过时"且可以真的下沉的笔记 id。
 *
 * 锚点（imp === anchorImp）不下沉——这条例外写在这里而不是宿主，
 * 是为了让三个下沉判据（R 冷 / 超预算 / 过时）共用同一套例外，别各写一遍。
 * retired 同样跳过：那本来就是"等用户处理"的状态。
 * @param {Array<{id?:string, imp?:number, retired?:boolean}>} rows
 * @param {{anchorImp?:number}} [options]
 * @returns {Set<string>}
 */
export function chooseStaleFolds(rows, { anchorImp = NOTE_ANCHOR_IMP } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const anchor = clampInt(anchorImp, 1, 5, NOTE_ANCHOR_IMP);
    /** @type {Set<string>} */
    const chosen = new Set();
    for (const row of list) {
        if (!row || typeof row !== 'object') continue;
        const id = String(row.id || '').trim();
        if (!id) continue;
        if (Number(row.imp) === anchor) continue;
        if (row.retired === true) continue;
        chosen.add(id);
    }
    return chosen;
}

/**
 * 超出全局上限时挑出要淘汰（折进 L4）的笔记 id。
 *
 * 淘汰顺序（严格按此）：可检索度 R 最低的先走；
 * 只动 `imp < 5` 且 `conf === 'unconfirmed'` 的（没校对过、也不重要）；
 * 第一轮淘完还超，再动已校对但仍不重要的；`imp === 5` 是永久锚点，永远不动。
 * @param {{notes:Array<object>, cap?:number}} input
 * @returns {{evict:string[], keep:number}}
 */
export function chooseNoteEvictions({ notes, cap = MAX_NOTES_TOTAL } = {}) {
    const list = Array.isArray(notes) ? notes.filter((note) => note && typeof note === 'object') : [];
    const limit = Math.max(1, Math.trunc(Number(cap) || MAX_NOTES_TOTAL));
    const over = list.length - limit;
    if (over <= 0) return { evict: [], keep: list.length };

    const rOf = (note) => {
        const item = /** @type {Record<string, any>} */ (note);
        return Number.isFinite(Number(item.r)) ? Number(item.r) : Number(item.s) || 0;
    };
    const idOf = (note, index) => {
        const item = /** @type {Record<string, any>} */ (note);
        return String(item.id || `idx-${index}`);
    };
    const indexed = list.map((note, index) => ({ note, index, id: idOf(note, index), r: rOf(note) }));

    const pass1 = indexed
        .filter((row) => Number(row.note.imp) < 5 && String(row.note.conf || 'unconfirmed') === 'unconfirmed')
        .sort((a, b) => a.r - b.r || a.index - b.index);
    const pass2 = indexed
        .filter((row) => Number(row.note.imp) < 5 && String(row.note.conf || 'unconfirmed') === 'confirmed')
        .sort((a, b) => a.r - b.r || a.index - b.index);

    /** @type {string[]} */
    const evict = [];
    for (const row of [...pass1, ...pass2]) {
        if (evict.length >= over) break;
        evict.push(row.id);
    }
    return { evict, keep: list.length - evict.length };
}

/**
 * 把一条被淘汰的笔记压成 L4 归档条目：gist 取该条的 what 行（不是前 N 个字）。
 * 淘汰不等于删除——楼层区间还在，命中时仍能回原文捞。
 * @param {object} note
 * @returns {{seq:number, from:number, to:number, at:number, gist:string, grams:string[], imp:number, s:number, last:number, n:number}}
 */
export function noteToArchiveEntry(note) {
    const item = note && typeof note === 'object' ? /** @type {Record<string, any>} */ (note) : {};
    const what = String(item.what || '').trim();
    const extra = [String(item.out || '').trim(), String(item.clue || '').trim()].filter(Boolean).join('；');
    const gist = clipText(extra ? `${what}（${extra}）` : what, 59);
    return {
        seq: Math.max(0, Math.trunc(Number(item.seq) || 0)),
        from: Math.max(0, Math.trunc(Number(item.from) || 0)),
        to: Math.max(0, Math.trunc(Number(item.to) || 0)),
        at: Math.max(0, Math.trunc(Number(item.at) || 0)),
        gist,
        grams: buildGrams(`${what} ${extra}`, 200),
        imp: Math.min(5, Math.max(1, Math.trunc(Number(item.imp) || 3))),
        s: Math.max(0, Number(item.s) || 0),
        last: Math.max(0, Math.trunc(Number(item.last) || 0)),
        n: Math.max(0, Math.trunc(Number(item.n) || 0)),
    };
}

/**
 * 笔记进注入时的单行成本估算：字数 + 分隔符开销。
 * 抽出来是为了让「按整条丢」的预算判断和真实渲染用同一套口径。
 * @param {object} note
 * @returns {number}
 */
export function noteCost(note) {
    const item = note && typeof note === 'object' ? /** @type {Record<string, any>} */ (note) : {};
    const who = Array.isArray(item.who) ? item.who.join('、') : String(item.who || '');
    const text = [item.time, item.place, who, item.what, item.out, item.clue]
        .map((value) => String(value || '').trim())
        .join('');
    return text.length + 8;
}

/**
 * 把笔记压成「一行一条」的索引，供注入用。
 *
 * 这是文章说的顶层必须小：细节留在 L2，注入只放"我知道什么、去哪找"。
 * 一行样貌：`241-260 12-15 清风苑 | 王威承诺陪秋穗办卡 | 伏笔:未拆的信`
 *
 * 行首**必须是楼层区间**（from+1 到 to+1，与 memoryLine / floorLabel 的 1 基展示一致）：
 * seq 只是排序号，不是可回捞的地址；丢了楼层区间，索引就退化成摘要，
 * "按需回原文"这条链路就断了。
 *
 * 超长时按**字段**退让（先丢伏笔、再丢结果、最后截 what），不切断结构。
 * @param {Array<object>} notes
 * @param {{maxLines?:number, maxChars?:number}} [options] maxLines 取最新几条，maxChars 是单行上限
 * @returns {string[]}
 */
export function notesToIndexLines(notes, { maxLines = 8, maxChars = 60 } = {}) {
    const list = Array.isArray(notes) ? notes.filter((note) => note && typeof note === 'object') : [];
    if (!list.length) return [];

    const limit = Math.max(1, Math.trunc(Number(maxLines) || 8));
    const perLine = Math.max(20, Math.trunc(Number(maxChars) || 60));
    // 最新的笔记信息密度最高（旧的该沉底甚至被 dreaming 下推），所以取尾部
    const picked = list.slice(-limit);

    return picked.map((note) => {
        const item = /** @type {Record<string, any>} */ (note);
        const from = Math.max(0, Math.trunc(Number(item.from) || 0));
        const to = Math.max(from, Math.trunc(Number(item.to) || from));
        const prefix = `${from + 1}-${to + 1}`;
        const head = [String(item.time || '').trim(), String(item.place || '').trim()]
            .filter(Boolean)
            .join(' ');
        const what = String(item.what || '').trim();
        const out = String(item.out || '').trim();
        const clue = String(item.clue || '').trim();

        const build = (clueText, outText, whatText) => {
            const parts = [`${prefix}${head ? ` ${head}` : ''}`];
            if (whatText) parts.push(whatText);
            if (outText) parts.push(outText);
            if (clueText) parts.push(`伏笔:${clueText}`);
            return parts.join(' | ');
        };

        const full = build(clue, out, what);
        if (full.length <= perLine) return full;

        // 依次退让：去掉伏笔 → 去掉结果 → 截断 what（楼层区间与时间地点永不丢）
        const noClue = build('', out, what);
        if (noClue.length <= perLine) return noClue;

        const noOut = build('', '', what);
        if (noOut.length <= perLine) return noOut;

        const room = perLine - `${prefix} | `.length - 1;
        return `${prefix} | ${clipText(what, Math.max(4, room - 1))}`;
    });
}

/**
 * 按整条笔记切预算：装不下就整条丢，绝不返回"半条笔记"。
 *
 * 文章里"整段被截半句"是最伤记忆质量的失败模式（模型会把半句话当真），
 * 所以宁可少一条，也不给半条。
 * @param {Array<object>} notes
 * @param {number} maxChars
 * @returns {Array<object>}
 */
export function sliceNotesByBudget(notes, maxChars) {
    const list = Array.isArray(notes) ? notes.filter((note) => note && typeof note === 'object') : [];
    const budget = Math.max(0, Math.trunc(Number(maxChars) || 0));
    if (!list.length || !budget) return [];

    /** @type {Array<object>} */
    const kept = [];
    let used = 0;
    for (const note of list) {
        const cost = noteCost(note);
        if (used + cost > budget) break; // 停止而不是跳过：保持顺序语义，后面的也不会更短
        kept.push(note);
        used += cost;
    }
    return kept;
}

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
 * 可以被打补丁的字段。白名单而不是黑名单：模型瞎写字段名时宁可跳过，也不要污染笔记。
 */
const EDITABLE_NOTE_FIELDS = Object.freeze(['kind', 'time', 'place', 'who', 'what', 'out', 'quote', 'clue', 'imp']);

/**
 * 把 dreaming 给出的 corrections 应用到笔记上。
 *
 * 三条原则：只改能对上 id 的；对不上就忽略并计入 skipped；改完置 confirmed
 * （dreaming 是对着原文校对的，所以这次修改本身就是一次确认）。
 *
 * `removed` 返回被 drop / merge 掉的原对象：宿主直接 `noteToArchiveEntry` 落 L4，
 * 不用靠"前后差集"猜删了谁。
 * @param {Array<object>} notes
 * @param {Array<object>} corrections
 * @returns {{notes:Array<object>, applied:number, skipped:Array<{op:string, id:string, reason:string}>, removed:Array<object>}}
 */
export function applyCorrections(notes, corrections) {
    /** @type {Array<object>} */
    const list = (Array.isArray(notes) ? notes : [])
        .filter((note) => note && typeof note === 'object')
        .map((note) => ({ ...note, who: Array.isArray(note.who) ? [...note.who] : [] }));
    const ops = Array.isArray(corrections) ? corrections : [];
    /** @type {Array<{op:string, id:string, reason:string}>} */
    const skipped = [];
    /** @type {Array<object>} */
    const removed = [];
    let applied = 0;

    const findIndex = (id) => list.findIndex((note) => String(note.id) === String(id));

    for (const raw of ops) {
        const op = String(raw?.op || '').toLowerCase();
        if (op === 'fix') {
            const id = String(raw?.id || '').trim();
            const field = String(raw?.field || '').trim().toLowerCase();
            const value = String(raw?.value ?? '').trim();
            const at = id ? findIndex(id) : -1;
            if (at < 0) { skipped.push({ op: 'fix', id, reason: 'no-note' }); continue; }
            if (!EDITABLE_NOTE_FIELDS.includes(field)) { skipped.push({ op: 'fix', id, reason: 'field' }); continue; }
            if (!value) { skipped.push({ op: 'fix', id, reason: 'empty' }); continue; }

            const note = /** @type {Record<string, any>} */ (list[at]);
            if (field === 'kind') note.kind = normalizeNoteKindLocal(value);
            else if (field === 'who') note.who = value.split(/[、,，/／+＋]/).map((item) => item.trim()).filter(Boolean);
            else if (field === 'imp') note.imp = clampInt(value, 1, 5, Number(note.imp) || 3);
            else note[field] = value;
            // 修复也要过同一把尺子：模型可能用 fix 把 200 字的 quote 塞回来，
            // 那样"入库的"和"改出来的"就两套标准了。
            const clamped = clampNoteFields(note);
            Object.assign(note, {
                time: clamped.time,
                place: clamped.place,
                who: clamped.who,
                what: clamped.what,
                out: clamped.out,
                quote: clamped.quote,
                clue: clamped.clue,
            });
            note.conf = 'confirmed';
            applied += 1;
        } else if (op === 'drop') {
            const id = String(raw?.id || '').trim();
            const at = id ? findIndex(id) : -1;
            if (at < 0) { skipped.push({ op: 'drop', id, reason: 'no-note' }); continue; }
            removed.push(list[at]);
            list.splice(at, 1);
            applied += 1;
        } else if (op === 'confirm') {
            const ids = Array.isArray(raw?.ids) ? raw.ids.map((item) => String(item).trim()) : [];
            if (!ids.length) { skipped.push({ op: 'confirm', id: '', reason: 'empty' }); continue; }
            for (const id of ids) {
                const at = id ? findIndex(id) : -1;
                if (at < 0) { skipped.push({ op: 'confirm', id, reason: 'no-note' }); continue; }
                list[at].conf = 'confirmed';
                applied += 1;
            }
        } else if (op === 'merge') {
            const ids = Array.isArray(raw?.ids) ? raw.ids.map((item) => String(item).trim()) : [];
            const [targetId, sourceId] = ids;
            const targetAt = targetId ? findIndex(targetId) : -1;
            const sourceAt = sourceId ? findIndex(sourceId) : -1;
            if (targetAt < 0 || sourceAt < 0 || targetAt === sourceAt) {
                skipped.push({ op: 'merge', id: `${targetId || ''}+${sourceId || ''}`, reason: 'no-note' });
                continue;
            }
            const target = /** @type {Record<string, any>} */ (list[targetAt]);
            const source = /** @type {Record<string, any>} */ (list[sourceAt]);
            const join = (a, b) => {
                const left = String(a || '').trim();
                const right = String(b || '').trim();
                if (!right) return left;
                if (!left) return right;
                return left.includes(right) ? left : `${left}；${right}`;
            };
            target.what = join(target.what, source.what);
            target.out = join(target.out, source.out);
            target.clue = join(target.clue, source.clue);
            target.quote = join(target.quote, source.quote);
            target.who = [...new Set([...(target.who || []), ...(source.who || [])])];
            target.imp = Math.max(Number(target.imp) || 3, Number(source.imp) || 3);
            target.conf = 'confirmed';
            removed.push(list[sourceAt]);
            list.splice(sourceAt, 1);
            applied += 1;
        } else {
            skipped.push({ op: op || '?', id: String(raw?.id || ''), reason: 'op' });
        }
    }

    return { notes: list, applied, skipped, removed };
}

/**
 * 和 prompt.js 里的 normalizeNoteKind 同一套规则。
 * 放一份在这里是为了 layers.js 不反过来 import 提示词模块（那会形成环形依赖）。
 * @param {unknown} raw
 * @returns {'decision'|'event'|'relationship'|'clue'|'rule'}
 */
function normalizeNoteKindLocal(raw) {
    const text = String(raw ?? '').trim().toLowerCase();
    const alias = {
        decision: 'decision', decide: 'decision', 决定: 'decision', 抉择: 'decision', 选择: 'decision', 承诺: 'decision',
        event: 'event', 事件: 'event', 剧情: 'event', 发生: 'event', 行动: 'event',
        relationship: 'relationship', 关系: 'relationship', 感情: 'relationship', 态度: 'relationship',
        clue: 'clue', 线索: 'clue', 伏笔: 'clue', 悬念: 'clue', 未解: 'clue',
        rule: 'rule', 规则: 'rule', 设定: 'rule', 约定: 'rule', 机制: 'rule',
    };
    const hit = alias[text];
    return ['decision', 'event', 'relationship', 'clue', 'rule'].includes(hit) ? /** @type {any} */ (hit) : 'event';
}

/**
 * 把已经被仪表盘吸收的笔记从 L2 删掉，只留 L3 里的那份结论。
 *
 * 判据：笔记已 confirmed，且它的 what 前若干字出现仪表盘里（说明这条结论已经上提）。
 * `imp === 5` 是永久锚点，永不删。
 *
 * 返回的 removed 是**被删笔记对象本身**（不是 id 列表）：上层要拿它们过
 * `noteToArchiveEntry` 追加进 mem_archive，不能凭空消失。
 * 需要 id 时读 `removed[i].id`。
 * @param {Array<object>} notes
 * @param {string|string[]} dashboard
 * @returns {{notes:Array<object>, removed:Array<object>}}
 */
export function promoteAndPrune(notes, dashboard) {
    const list = Array.isArray(notes) ? notes.filter((note) => note && typeof note === 'object') : [];
    const dash = (Array.isArray(dashboard) ? dashboard.join('\n') : String(dashboard || ''))
        .replace(/\s+/g, '');
    if (!list.length || !dash) return { notes: list, removed: [] };

    /** @type {Array<object>} */
    const removed = [];
    const kept = list.filter((note) => {
        if (Number(note.imp) === 5) return true;
        if (String(note.conf || 'unconfirmed') !== 'confirmed') return true;
        const what = String(note.what || '').replace(/\s+/g, '');
        if (what.length < 4) return true;
        const probe = what.slice(0, Math.min(10, what.length));
        if (!dash.includes(probe)) return true;
        removed.push(note);
        return false;
    });

    return { notes: kept, removed };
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

/**
 * 拼记忆注入块：当前状态（仪表盘）→ 历史事件（索引行）→ 被提起（召回）。
 *
 * 三块各有硬预算，靠 composeInjection 兜总账；最后一块预留 recall 的额度，
 * 因为「被提起」由用户当前这句话触发，最该出现在提示词里。
 *
 * 旧格式（mem_stages 散文）已废弃：**本函数不接受也不渲染任何散文摘要**。
 * 历史事件块只放笔记索引行——索引行带楼层区间，回原文靠 L4 地址，
 * 不需要把旧摘要掺进提示词。
 * @param {{dashboard?:string|string[], notes?:Array<object>, recalled?:string[], maxChars?:number, caps?:{index:number,dashboard:number,recall:number,buffer:number}, preamble?:string}} [input]
 * @returns {string}
 */
export function composeMemoryInjection({
    dashboard = [],
    notes = [],
    recalled = [],
    maxChars = 1400,
    caps = INJECT_CAPS,
    preamble = '',
} = {}) {
    const capIndex = Math.max(80, Math.trunc(Number(caps.index) || 500));
    const capDash = Math.max(80, Math.trunc(Number(caps.dashboard) || 450));
    const capRecall = Math.max(60, Math.trunc(Number(caps.recall) || 300));

    /** 按整行装，装不下就停（不返回半行） */
    const takeLines = (lines, limit) => {
        const out = [];
        let used = 0;
        for (const raw of Array.isArray(lines) ? lines : []) {
            const line = String(raw || '').trim();
            if (!line) continue;
            if (used + line.length + 1 > limit) break;
            out.push(line);
            used += line.length + 1;
        }
        return out;
    };

    const dashSource = Array.isArray(dashboard) ? dashboard : String(dashboard || '').split(/\r?\n/);
    const dashLines = takeLines(dashSource, capDash);

    const history = takeLines(notesToIndexLines(notes, { maxLines: 12, maxChars: 60 }), capIndex);
    const recallLines = takeLines(recalled, capRecall);

    return composeInjection({
        blocks: [
            { title: '【记忆·当前状态】', lines: dashLines },
            { title: '【记忆·历史事件】', lines: history },
            { title: '【记忆·被提起】', lines: recallLines },
        ],
        maxChars,
        reserveForLastBlock: capRecall + 40,
        preamble,
    });
}

