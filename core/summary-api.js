/**
 * 总结用的 LLM 通道：真正发请求的那一层。
 *
 * 两条通道：
 *   proxy  —— POST /api/backends/chat-completions/generate（chat_completion_source='custom'）
 *             请求由酒馆的 Node 侧发出，不受浏览器跨域限制；密钥经 custom_include_headers 传过去。
 *   direct —— 浏览器直连 {base}/chat/completions，要求对方允许 CORS。
 *
 * 配置的归一化、URL 前缀规则、请求头解析都在 ./api-config.js（纯函数，可离线测）。
 */

import { getRequestHeaders } from '/script.js';
import {
    CONNECTION_TEST_PROMPT,
    buildAuthHeaders,
    normalizeSummaryApi,
    redactSecret,
    resolveBaseUrl,
    toHeaderYaml,
} from './api-config.js';

export * from './api-config.js';

function describeFailure(data, rawText, status) {
    const fromBody = data?.error?.message || data?.error || data?.message;
    if (typeof fromBody === 'string' && fromBody.trim()) return `${status} ${fromBody.trim()}`;
    if (data?.error && typeof data.error === 'object') return `${status} ${JSON.stringify(data.error).slice(0, 200)}`;
    const snippet = String(rawText || '').replace(/\s+/g, ' ').slice(0, 200);
    return `${status} ${snippet || '请求失败'}`;
}

function extractContent(data) {
    const choice = data?.choices?.[0];
    const content = choice?.message?.content ?? choice?.text ?? data?.content ?? '';
    if (Array.isArray(content)) {
        return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
    }
    return String(content ?? '');
}

/**
 * 发一次对话补全，返回纯文本。
 * @param {object} config
 * @param {Array<{role:string, content:string}>} messages
 * @param {{signal?:AbortSignal}} [options]
 * @returns {Promise<{text:string, usage:object|null}>}
 */
export async function requestCompletion(config, messages, { signal } = {}) {
    const cfg = normalizeSummaryApi(config);
    if (!cfg.model) throw new Error('还没填模型名');
    const base = resolveBaseUrl(cfg);
    if (!base) throw new Error('还没填接口地址');

    const headers = buildAuthHeaders(cfg);
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => controller.abort(new Error('请求超时')), cfg.timeoutMs);
    const payload = { model: cfg.model, messages, stream: false };
    if (cfg.temperature != null) payload.temperature = cfg.temperature;
    if (cfg.maxTokens != null) payload.max_tokens = cfg.maxTokens;

    try {
        let response;
        if (cfg.transport === 'proxy') {
            // 酒馆只认 custom_include_headers 的字符串形式，传对象会被静默丢掉
            response = await fetch('/api/backends/chat-completions/generate', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    chat_completion_source: 'custom',
                    custom_url: base,
                    custom_include_headers: toHeaderYaml(headers),
                    ...payload,
                }),
                signal: controller.signal,
            });
        } else {
            response = await fetch(`${base}/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...headers },
                body: JSON.stringify(payload),
                signal: controller.signal,
            });
        }

        const rawText = await response.text();
        let data = null;
        try {
            data = JSON.parse(rawText);
        } catch {
            data = null;
        }

        if (!response.ok) {
            throw new Error(redactSecret(describeFailure(data, rawText, response.status), cfg.apiKey));
        }
        if (!data) {
            throw new Error(redactSecret(`返回不是 JSON：${String(rawText).slice(0, 160)}`, cfg.apiKey));
        }
        const content = extractContent(data);
        if (!content.trim()) {
            throw new Error(redactSecret(`返回里没有正文：${JSON.stringify(data).slice(0, 160)}`, cfg.apiKey));
        }
        return { text: content, usage: data?.usage ?? null };
    } catch (error) {
        if (error?.name === 'AbortError') throw new Error('请求被中断或超时');
        throw new Error(redactSecret(error?.message || String(error), cfg.apiKey));
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

/**
 * 连接测试：发一句固定 prompt，看有没有正常文本回来。
 * @param {object} config
 * @returns {Promise<{ok:true, sample:string}>}
 */
export async function testSummaryApi(config) {
    const result = await requestCompletion(config, [{ role: 'user', content: CONNECTION_TEST_PROMPT }]);
    const sample = String(result.text || '').trim().slice(0, 40);
    if (!sample) throw new Error('连接成功但返回为空');
    return { ok: true, sample };
}

/**
 * 拉取模型列表（GET {base}/models）。直连对方接口，跨域被拒时提示手填。
 * @param {object} config
 * @returns {Promise<string[]>}
 */
export async function listModels(config) {
    const cfg = normalizeSummaryApi(config);
    const base = resolveBaseUrl(cfg);
    if (!base) throw new Error('还没填接口地址');
    let response;
    try {
        response = await fetch(`${base}/models`, { headers: buildAuthHeaders(cfg) });
    } catch (error) {
        throw new Error(redactSecret(`拉取失败（多半是跨域）：${error?.message || error}`, cfg.apiKey));
    }
    if (!response.ok) throw new Error(`拉取模型失败 HTTP ${response.status}`);
    const data = await response.json();
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return list.map((item) => (typeof item === 'string' ? item : item?.id)).filter(Boolean).map(String);
}
