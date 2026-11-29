/**
 * 静默生成（quiet prompt）封装。
 *
 * generateQuietPrompt 来自 /script.js 第 3025 行（SillyTavern 1.18.0 实测签名）：
 *   generateQuietPrompt({ quietPrompt, quietToLoud, skipWIAN, ... })
 * 它不会往聊天里留消息，也不会推动楼层。
 *
 * 但它**没有超时**：真机实测上游卡住时它会一直挂着，把扩展的 running 标记锁死
 * （界面永远停在「正在整理记忆…」，之后所有整理都被「正在整理中」挡掉）。
 * 所以这里加一层 Promise.race 超时，超时就抛错，让上层按失败处理并释放锁。
 */

import { generateQuietPrompt } from '/script.js';

import { abortError } from './util.js';

/** 宿主通道的默认超时：给大模型留足时间，但不允许无限挂起。 */
export const HOST_TIMEOUT_MS = 180000;

/**
 * 跑一次静默生成，返回纯文本。
 *
 * 注意：`generateQuietPrompt` 是酒馆内部调用，**没有取消接口**，
 * 所以这里的中止只是"我们不等了"——底层请求可能仍在酒馆里跑完，
 * 但它留下的结果我们直接丢弃，不会写进记忆。
 * @param {string} prompt
 * @param {{timeoutMs?:number, signal?:AbortSignal}} [options]
 * @returns {Promise<string>}
 */
export async function runQuietPrompt(prompt, { timeoutMs = HOST_TIMEOUT_MS, signal = null } = {}) {
    const pending = generateQuietPrompt({ quietPrompt: String(prompt || '') });
    const limit = Math.max(5000, Math.trunc(Number(timeoutMs) || HOST_TIMEOUT_MS));

    /** @type {any} */
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`静默生成超时（${Math.round(limit / 1000)} 秒没有返回）`));
        }, limit);
    });

    /** @type {any} */
    let onAbort = null;
    const aborted = signal
        ? new Promise((_, reject) => {
            if (signal.aborted) {
                reject(abortError());
                return;
            }
            onAbort = () => reject(abortError());
            signal.addEventListener('abort', onAbort, { once: true });
        })
        : new Promise(() => { /* 没有 signal 就永远不 resolve */ });

    try {
        const text = await Promise.race([pending, timeout, aborted]);
        return String(text ?? '');
    } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
    }
}
