/**
 * 纯工具函数：不 import 宿主模块，可以被 Node 直接测试。
 */

/**
 * 造一个"被中止"的错误。上层靠 `name` 判断，不靠 message 文案——
 * 这样文案以后改了也不会把中止误判成失败。
 * @param {string} [message]
 * @returns {Error}
 */
export function abortError(message = '已中止') {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

/**
 * 是不是一次"被中止"。
 * @param {unknown} error
 * @returns {boolean}
 */
export function isAbortError(error) {
    return Boolean(error) && /** @type {any} */ (error).name === 'AbortError';
}

/**
 * 把值收敛成 [min, max] 区间内的整数；非法值回落到 fallback。
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * 把值收敛成 [min, max] 区间内的浮点数；非法值回落到 fallback。
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampFloat(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/**
 * 截断文本并补省略号。
 * @param {unknown} text
 * @param {number} max
 * @returns {string}
 */
export function clipText(text, max) {
    const s = String(text ?? '').replace(/\r\n/g, '\n').trim();
    if (!s) return '';
    const limit = Math.max(1, Math.trunc(Number(max) || s.length));
    return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/**
 * 把消息正文压成纯文本（去掉简单 HTML 标签、合并空白）。
 * @param {unknown} text
 * @returns {string}
 */
export function flattenText(text) {
    return String(text ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * 楼层编号：内部用 0 起点下标，展示时 +1 变成「第 n 楼」。
 * @param {number} from
 * @param {number} to
 * @returns {string}
 */
export function floorLabel(from, to) {
    const a = Math.max(0, Math.trunc(Number(from) || 0)) + 1;
    const b = Math.max(a, Math.trunc(Number(to) || 0) + 1);
    return a === b ? `第${a}楼` : `第${a}-${b}楼`;
}

/**
 * 提取检索用的特征串：英文取 3 字以上单词，中文取二字滑窗。
 * 纯字符串运算，不用分词库。
 * @param {unknown} text
 * @param {number} [limit]
 * @returns {string[]}
 */
export function buildGrams(text, limit = 240) {
    const source = String(text ?? '').toLowerCase();
    if (!source) return [];
    /** @type {Set<string>} */
    const out = new Set();
    for (const match of source.matchAll(/[a-z0-9_]{3,}/g)) {
        out.add(match[0]);
    }
    const cjk = source.replace(/[^\u3400-\u9fff]+/g, ' ');
    for (const run of cjk.split(/\s+/)) {
        if (run.length < 2) continue;
        for (let i = 0; i + 1 < run.length; i += 1) {
            out.add(run.slice(i, i + 2));
        }
    }
    return [...out].slice(0, Math.max(1, Math.trunc(Number(limit) || 240)));
}
