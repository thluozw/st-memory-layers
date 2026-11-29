/**
 * 「总结模型」设置面板。
 *
 * 只管 DOM 与状态回写：网络请求、持久化、URL 计算都由 index.js 通过回调注入，
 * 所以这个文件不 import 宿主，也不直接拿酒馆上下文。
 *
 * 布局参考小白（LittleWhiteBox）的 text-api 预设面板：
 * 来源（跟随酒馆 / 自定义）、传输方式、地址、Key、模型（可拉取）、前缀、温度、上限、超时、额外请求头。
 */

function escapeAttr(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * @param {{
 *   state: object,
 *   onChange: () => void,
 *   onTest: () => Promise<string>,
 *   onPullModels: () => Promise<string[]>,
 *   onDescribeEndpoint: () => string,
 *   mountTo?: HTMLElement|null,
 * }} options
 * @returns {HTMLElement|null}
 */
export function createSummaryApiPanel({ state, onChange, onTest, onPullModels, onDescribeEndpoint, mountTo = null }) {
    // 给了 mountTo 就嵌进主面板，用 <details> 折叠：酒馆的 inline-drawer 是
    // 按 .inline-drawer-toggle 冒泡切换的，两个抽屉嵌套会互相把对方点开点关。
    const nested = Boolean(mountTo);
    const container = mountTo || document.getElementById('extensions_settings');
    if (!container) {
        console.warn('[st-memory-layers] 找不到挂载点，跳过总结模型面板');
        return null;
    }
    if (document.getElementById('stmem-api-drawer')) return document.getElementById('stmem-api-drawer');

    const head = nested
        ? `<summary class="stmem-subsection-title">
                <b>总结模型</b>
                <span class="stmem-subsection-hint">点开配置 · 不选「跟随酒馆」就不占用对话通道</span>
           </summary>
           <div class="stmem-subsection-body">`
        : `<div class="inline-drawer-toggle inline-drawer-header">
                <b>记忆分层 · 总结模型</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
           </div>
           <div class="inline-drawer-content">`;

    const wrapper = document.createElement(nested ? 'details' : 'div');
    wrapper.className = nested ? 'stmem-subsection' : 'inline-drawer';
    wrapper.id = 'stmem-api-drawer';
    wrapper.innerHTML = `${head}
            <label class="stmem-field">
                <span>总结用哪个模型</span>
                <select id="stmem-api-mode" class="text_pole">
                    <option value="host">跟随酒馆当前模型（会和你的对话排队）</option>
                    <option value="custom">另配一个接口（总结不占用对话通道）</option>
                </select>
            </label>
            <div id="stmem-api-custom">
                <label class="stmem-field">
                    <span>请求从哪里发出</span>
                    <select id="stmem-api-transport" class="text_pole">
                        <option value="proxy">经酒馆后端转发（免跨域，推荐）</option>
                        <option value="direct">浏览器直连（对方要允许跨域）</option>
                    </select>
                </label>
                <label class="stmem-field">
                    <span>接口地址</span>
                    <input id="stmem-api-base" class="text_pole" placeholder="https://api.deepseek.com">
                </label>
                <label class="stmem-field">
                    <span>API Key</span>
                    <input id="stmem-api-key" type="password" class="text_pole" autocomplete="off" placeholder="留空表示不需要">
                </label>
                <label class="stmem-field">
                    <span>模型</span>
                    <div class="stmem-inline">
                        <input id="stmem-api-model" class="text_pole" list="stmem-api-models" placeholder="deepseek-chat">
                        <div id="stmem-api-pull" class="menu_button">拉取</div>
                    </div>
                    <datalist id="stmem-api-models"></datalist>
                </label>
                <div class="stmem-grid">
                    <label class="stmem-field">
                        <span>路径前缀</span>
                        <select id="stmem-api-prefix" class="text_pole">
                            <option value="auto">自动补 /v1</option>
                            <option value="custom">自定义</option>
                        </select>
                    </label>
                    <label class="stmem-field">
                        <span>自定义前缀</span>
                        <input id="stmem-api-prefix-custom" class="text_pole" placeholder="/v1">
                    </label>
                    <label class="stmem-field">
                        <span>温度（留空不发送）</span>
                        <input id="stmem-api-temp" type="number" step="0.1" class="text_pole" placeholder="留空">
                    </label>
                    <label class="stmem-field">
                        <span>最大 tokens（留空不发送）</span>
                        <input id="stmem-api-maxtokens" type="number" class="text_pole" placeholder="留空">
                    </label>
                    <label class="stmem-field">
                        <span>超时（毫秒）</span>
                        <input id="stmem-api-timeout" type="number" class="text_pole">
                    </label>
                </div>
                <label class="stmem-field stmem-wide">
                    <span>额外请求头（每行 key: value，可选）</span>
                    <textarea id="stmem-api-headers" class="text_pole" rows="2" placeholder="x-title: memory-layers"></textarea>
                </label>
                <div class="stmem-row stmem-actions">
                    <div id="stmem-api-test" class="menu_button">测试连接</div>
                    <div id="stmem-api-url" class="menu_button">看实际地址</div>
                </div>
            </div>
            <div id="stmem-api-status" class="stmem-status"></div>
            <small class="stmem-hint">
                自定义接口只用于「阶段总结 / 核心档案合并」，不参与正文生成。<br>
                只要不选「跟随酒馆」，总结就不占用你的对话通道，你可以边聊它边在后台追平。<br>
                经酒馆后端转发时请求由酒馆进程发出，不受浏览器跨域限制；浏览器直连则要求对方允许跨域。<br>
                密钥写在设置里（会存进酒馆的 settings.json），错误信息里会自动打码。
            </small>
        </div>`;
    container.append(wrapper);

    const pick = (id) => wrapper.querySelector(`#${id}`);
    const customBlock = pick('stmem-api-custom');
    const statusNode = pick('stmem-api-status');
    const modelList = pick('stmem-api-models');

    const setStatus = (text) => {
        if (statusNode) statusNode.textContent = text;
    };

    const syncVisibility = () => {
        if (customBlock) customBlock.style.display = state.mode === 'custom' ? '' : 'none';
        const isAuto = state.prefixMode !== 'custom';
        const customPrefix = pick('stmem-api-prefix-custom');
        if (customPrefix) customPrefix.disabled = isAuto;
    };

    const bindText = (id, key) => {
        const el = pick(id);
        if (!el) return;
        el.value = state[key] == null ? '' : String(state[key]);
        el.addEventListener('change', () => {
            state[key] = el.value;
            onChange();
            syncVisibility();
        });
    };

    const bindNumber = (id, key) => {
        const el = pick(id);
        if (!el) return;
        el.value = state[key] == null ? '' : String(state[key]);
        el.addEventListener('change', () => {
            const raw = el.value.trim();
            state[key] = raw === '' ? null : Number(raw);
            onChange();
            el.value = state[key] == null ? '' : String(state[key]);
        });
    };

    const bindSelect = (id, key) => {
        const el = pick(id);
        if (!el) return;
        el.value = String(state[key] ?? '');
        el.addEventListener('change', () => {
            state[key] = el.value;
            onChange();
            syncVisibility();
        });
    };

    bindSelect('stmem-api-mode', 'mode');
    bindSelect('stmem-api-transport', 'transport');
    bindSelect('stmem-api-prefix', 'prefixMode');
    bindText('stmem-api-base', 'baseUrl');
    bindText('stmem-api-key', 'apiKey');
    bindText('stmem-api-model', 'model');
    bindText('stmem-api-prefix-custom', 'customPrefix');
    bindText('stmem-api-headers', 'headers');
    bindNumber('stmem-api-temp', 'temperature');
    bindNumber('stmem-api-maxtokens', 'maxTokens');
    bindNumber('stmem-api-timeout', 'timeoutMs');
    syncVisibility();

    const testButton = pick('stmem-api-test');
    if (testButton) {
        testButton.addEventListener('click', async () => {
            setStatus('正在测试连接…');
            testButton.classList.add('disabled');
            try {
                setStatus(`✅ ${await onTest()}`);
            } catch (error) {
                setStatus(`❌ ${error?.message || error}`);
            } finally {
                testButton.classList.remove('disabled');
            }
        });
    }

    const pullButton = pick('stmem-api-pull');
    if (pullButton) {
        pullButton.addEventListener('click', async () => {
            setStatus('正在拉取模型列表…');
            pullButton.classList.add('disabled');
            try {
                const list = await onPullModels();
                if (!list.length) {
                    setStatus('对方没有返回模型列表，手动填模型名即可');
                } else {
                    modelList.innerHTML = list
                        .map((id) => `<option value="${escapeAttr(id)}"></option>`)
                        .join('');
                    setStatus(`拉到 ${list.length} 个模型，点输入框可下拉选择`);
                }
            } catch (error) {
                setStatus(`❌ ${error?.message || error}`);
            } finally {
                pullButton.classList.remove('disabled');
            }
        });
    }

    const urlButton = pick('stmem-api-url');
    if (urlButton) {
        urlButton.addEventListener('click', () => {
            const endpoint = onDescribeEndpoint();
            setStatus(endpoint ? `实际请求：${endpoint}` : '还没填接口地址');
        });
    }

    return wrapper;
}
