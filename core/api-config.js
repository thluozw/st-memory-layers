/**
 * 总结 API 的纯配置逻辑：默认值、归一化、baseURL 前缀规则、请求头解析。
 * 这个文件不 import 宿主，可以在 Node 里直接测。
 *
 * 前缀规则照抄 LittleWhiteBox（小白）的 shared/common/openai-url-utils.js：
 * 去掉尾部斜杠；已经带 /vN 版本段就不再补；否则按 auto(/v1) 或自定义前缀拼上。
 */

export const SUMMARY_API_DEFAULTS = Object.freeze({
    /** host = 跟随酒馆当前聊天模型；custom = 自己填一个 OpenAI 兼容接口 */
    mode: 'host',
    /** proxy = 经酒馆后端转发；direct = 浏览器直连 */
    transport: 'proxy',
    baseUrl: '',
    apiKey: '',
    model: '',
    /** auto = 自动补 /v1；custom = 用下面这个前缀 */
    prefixMode: 'auto',
    customPrefix: '/v1',
    /** 额外请求头，每行 key: value */
    headers: '',
    temperature: null,
    maxTokens: null,
    timeoutMs: 120000,
});

/** 连接测试用的一句话。 */
export const CONNECTION_TEST_PROMPT = '只回复两个字：收到';

function toNumberInRange(value, min, max) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.min(max, Math.max(min, n));
}

function toIntInRange(value, min, max) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * 把存储里的配置整理成可信结构（缺字段补默认、非法值夹紧）。
 * @param {unknown} raw
 * @returns {typeof SUMMARY_API_DEFAULTS}
 */
export function normalizeSummaryApi(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        mode: src.mode === 'custom' ? 'custom' : 'host',
        transport: src.transport === 'direct' ? 'direct' : 'proxy',
        baseUrl: String(src.baseUrl ?? '').trim(),
        apiKey: String(src.apiKey ?? '').trim(),
        model: String(src.model ?? '').trim(),
        prefixMode: src.prefixMode === 'custom' ? 'custom' : 'auto',
        customPrefix: String(src.customPrefix ?? '').trim() || '/v1',
        headers: String(src.headers ?? ''),
        temperature: toNumberInRange(src.temperature, -2, 2),
        maxTokens: toIntInRange(src.maxTokens, 1, 32000),
        timeoutMs: Math.min(600000, Math.max(5000, Math.trunc(Number(src.timeoutMs)) || SUMMARY_API_DEFAULTS.timeoutMs)),
    };
}

export function normalizeApiBaseUrl(url) {
    return String(url ?? '').trim().replace(/\/+$/, '');
}

export function normalizeApiPrefix(prefix) {
    const raw = String(prefix ?? '').trim();
    if (!raw) return '';
    return `/${raw.replace(/^\/+/, '').replace(/\/+$/, '')}`;
}

/** base 已经带 /v1、/v2beta 这类版本段时不再补前缀。 */
export function hasExplicitApiVersion(url) {
    return /\/v\d[\w.-]*$/i.test(normalizeApiBaseUrl(url));
}

/**
 * 算出真正要请求的 base（不含 /chat/completions）。
 * @param {{baseUrl?:string, prefixMode?:string, customPrefix?:string}} config
 * @returns {string}
 */
export function resolveBaseUrl(config) {
    const base = normalizeApiBaseUrl(config?.baseUrl);
    if (!base) return '';
    const prefix = config?.prefixMode === 'custom'
        ? normalizeApiPrefix(config?.customPrefix)
        : '/v1';
    if (!prefix) return base;
    if (hasExplicitApiVersion(base)) return base;
    if (base.toLowerCase().endsWith(prefix.toLowerCase())) return base;
    return `${base}${prefix}`;
}

/**
 * 解析“每行 key: value”的额外请求头。
 * @param {unknown} text
 * @returns {Record<string, string>}
 */
export function parseHeaderLines(text) {
    /** @type {Record<string, string>} */
    const out = {};
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const index = trimmed.indexOf(':');
        if (index <= 0) continue;
        const key = trimmed.slice(0, index).trim();
        const value = trimmed.slice(index + 1).trim();
        if (key) out[key] = value;
    }
    return out;
}

/**
 * 合并额外请求头，并在没有 Authorization 时补上 Bearer。
 * @param {{apiKey?:string, headers?:string}} config
 * @returns {Record<string, string>}
 */
export function buildAuthHeaders(config) {
    const headers = parseHeaderLines(config?.headers);
    const hasAuth = Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
    const key = String(config?.apiKey ?? '').trim();
    if (key && !hasAuth) headers.Authorization = `Bearer ${key}`;
    return headers;
}

/** 把请求头对象转成酒馆要求的 YAML 字符串（必须是字符串，传对象会被静默丢弃）。 */
export function toHeaderYaml(headers) {
    return Object.entries(headers || {}).map(([key, value]) => `${key}: ${value}`).join('\n');
}

/**
 * 把可能包含密钥的错误信息打码，避免 toastr / 控制台泄露。
 * @param {unknown} message
 * @param {string} [key]
 * @returns {string}
 */
export function redactSecret(message, key) {
    let text = String(message ?? '');
    const secret = String(key ?? '').trim();
    if (secret) {
        for (const variant of [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]) {
            text = text.split(variant).join('[已隐藏]');
        }
    }
    return text;
}

/**
 * 供面板显示的“实际请求地址”。
 * @param {object} config
 * @returns {string}
 */
export function describeEndpoint(config) {
    const base = resolveBaseUrl(config);
    if (!base) return '';
    return config?.transport === 'direct' ? `${base}/chat/completions` : base;
}
