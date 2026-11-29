/**
 * 宿主接入点。
 *
 * 1.18.0 的 /script.js 并**不**导出 getContext——它 import 自 ./scripts/st-context.js，
 * 然后挂到全局对象上给外部用（public/script.js:292）：
 *
 *     globalThis.SillyTavern = { libs, getContext };
 *
 * 所以这里读全局，且必须是**惰性**调用：模块求值那一刻宿主可能还没准备好。
 * 除此之外的宿主能力（setExtensionPrompt / generateQuietPrompt / getRequestHeaders /
 * extension_prompt_types）都是 /script.js 的正常命名导出，直接在各自文件里 import。
 */

/**
 * @returns {ReturnType<typeof globalThis.SillyTavern.getContext>}
 */
export function getContext() {
    const api = globalThis.SillyTavern;
    if (!api || typeof api.getContext !== 'function') {
        throw new Error('宿主没有暴露 SillyTavern.getContext()，扩展无法访问聊天上下文');
    }
    return api.getContext();
}
