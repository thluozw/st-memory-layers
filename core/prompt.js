/**
 * 提示词构造与结果清洗。纯函数，不 import 宿主模块。
 */

import { PROFILE_SECTIONS } from './constants.js';
import { clampInt, clipText, flattenText } from './util.js';

/**
 * 是不是「界面提示类」的系统消息（应跳过），而不是「用 is_system 承载正文」的消息。
 *
 * 真机踩到的坑：有的导入卡/扩展把**每一楼**都标成 is_system，如果照旧一律跳过，
 * 整段聊天会被判成空内容——游标推进了、记忆里一个字都没有。
 * 所以只在确认是系统提示时才跳过：extra.type 有值（ST 自己发的提示都带），或 extra.isSmallSys。
 * @param {{is_system?:boolean, extra?:object}} message
 * @returns {boolean}
 */
export function isUiNotice(message) {
    if (!message?.is_system) return false;
    const extra = message.extra;
    if (!extra || typeof extra !== 'object') return false;
    if (extra.isSmallSys === true) return true;
    return typeof extra.type === 'string' && extra.type.length > 0;
}

/**
 * 从聊天数组里取一段，压成「名字: 内容」的纯文本。
 * 每楼按比例截断，保证整段都被覆盖到（而不是只看到开头几条）。
 * @param {Array<{name?:string, is_user?:boolean, is_system?:boolean, mes?:string, extra?:object}>} chat
 * @param {number} from
 * @param {number} to
 * @param {number} maxChars
 * @returns {string}
 */
export function buildTranscript(chat, from, to, maxChars) {
    const list = Array.isArray(chat) ? chat : [];
    const start = Math.max(0, Math.trunc(Number(from) || 0));
    const end = Math.min(list.length - 1, Math.trunc(Number(to) || 0));
    if (end < start) return '';

    /** @type {Array<{name:string, text:string}>} */
    const items = [];
    for (let i = start; i <= end; i += 1) {
        const message = list[i];
        if (!message || isUiNotice(message)) continue;
        const text = flattenText(message.mes);
        if (!text) continue;
        const name = String(message.name || (message.is_user ? 'User' : 'Char')).trim() || 'Char';
        items.push({ name, text });
    }
    if (!items.length) return '';

    const budget = Math.max(400, Math.trunc(Number(maxChars) || 6000));
    const perMessage = Math.max(120, Math.min(1200, Math.floor(budget / items.length)));
    return items.map((item) => `${item.name}: ${clipText(item.text, perMessage)}`).join('\n');
}

/**
 * 阶段总结（L2）的提示词。
 * @param {{transcript:string, maxChars:number, extra?:string}} input
 * @returns {string}
 */
export function buildStagePrompt({ transcript, maxChars, extra = '' }) {
    const limit = Math.max(60, Math.trunc(Number(maxChars) || 180));
    const extraLine = String(extra || '').trim();
    return [
        '【任务】把下面这段角色扮演对话压缩成一条“阶段记录”，供之后续写剧情时回忆用；同时判断这一段的重要程度。',
        '【只写】场景与时间推进；关键事件及其结果；人物关系与情绪变化；新出现的人物、设定、道具、线索；尚未解决的事。',
        '【不写】评论、续写、原文复述、文笔评价、任何标记符号。',
        '【第一行】只写 `IMPORTANCE:数字`，数字取值 1-5：',
        '  1 = 可忽略的琐事（过分日常、随口一提，之后想不起来也无所谓）',
        '  2 = 小事（有信息量但不影响走向）',
        '  3 = 正常推进（剧情在往前走）',
        '  4 = 重要转折（关系变化、重大决定、得失关键之物）',
        '  5 = 不可磨灭（死亡、背叛、誓言、重大真相、无法挽回的后果）',
        `【第二行起】写正文，一段纯文本，不分点、不换行，不超过 ${limit} 字。`,
        extraLine ? `【额外要求】${extraLine}` : '',
        '【对话原文】',
        transcript,
    ].filter(Boolean).join('\n');
}

/**
 * 拆出阶段总结的「重要度」和正文。模型没按格式写时按普通推进（3）兜底。
 * @param {unknown} raw
 * @param {{maxChars:number, defaultImportance?:number}} options
 * @returns {{text:string, importance:number}}
 */
export function parseStageSummary(raw, { maxChars, defaultImportance = 3 }) {
    const source = String(raw || '');
    const lines = source.split(/\r?\n/);
    const marker = /^[【\[]?\s*(?:IMPORTANCE|重要度|重要程度)\s*[】\]]?\s*[:：]?\s*([1-5])/i;

    let importance = null;
    let markerLine = -1;
    // 只在开头几行里找标记，避免把正文里偶然出现的词当成重要度
    const scanTo = Math.min(lines.length, 5);
    for (let i = 0; i < scanTo; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        const match = line.match(marker);
        if (match) {
            importance = Number(match[1]);
            markerLine = i;
        }
        break;
    }

    const body = lines.filter((_, index) => index !== markerLine).join('\n');
    const text = cleanSummary(body, maxChars);
    const fallback = Math.min(5, Math.max(1, Math.trunc(Number(defaultImportance) || 3)));
    return { text, importance: importance ?? fallback };
}

/**
 * 核心档案合并（L3）的提示词。
 * 要求模型按固定小节标记输出，方便把小节拆成独立记忆条目分别衰减。
 * @param {{profileText:string, stageTexts:string[], maxChars:number, extra?:string}} input
 * @returns {string}
 */
export function buildProfilePrompt({ profileText, stageTexts, maxChars, extra = '' }) {
    const limit = Math.max(200, Math.trunc(Number(maxChars) || 600));
    const extraLine = String(extra || '').trim();
    const stages = (Array.isArray(stageTexts) ? stageTexts : [])
        .map((text) => `- ${String(text || '').trim()}`)
        .filter((line) => line.length > 2)
        .join('\n');

    return [
        '【任务】把“现有核心档案”和“新增阶段记录”合并成一份新的核心档案，供之后续写剧情时长期记忆。',
        '【要求】只保留后续续写真正需要的信息；已经解决的事压成一句话或删掉；不要复述过程；不要加任何解释。',
        '【状态变化】某件事的状态变了（结盟→背叛、活着→死亡、持有→丢失、亲厚→决裂），只写现在的状态，'
            + '不要保留已经作废的旧状态，也不要把两个状态并列写。',
        `【总长】不超过 ${limit} 字（各小节合计）。`,
        '【输出格式】严格用下面五个标记分段，每个标记单独一行、后面紧跟该小节内容；没有内容的小节写「无」。',
        ...PROFILE_SECTIONS.map((name) => `【${name}】`),
        extraLine ? `【额外要求】${extraLine}` : '',
        '【现有核心档案】',
        String(profileText || '').trim() || '（空）',
        '【新增阶段记录】',
        stages || '（空）',
    ].filter(Boolean).join('\n');
}

/**
 * 把模型输出的档案拆成小节条目。认不出标记就整块当成一条，避免丢内容。
 *
 * 三层容错（真机踩到第二、三层）：
 *   1. 【小节名】标记（提示词要求的写法）
 *   2. 已知小节名单独成行，可带 ## / ** / 冒号修饰（模型常见变体）
 *   3. 什么都不认，整块兜底成一条
 * @param {unknown} raw
 * @returns {Array<{name:string, text:string}>}
 */
export function parseProfileSections(raw) {
    const source = String(raw || '').trim();
    if (!source) return [];

    /** @type {Array<{name:string, start:number}>} */
    const marks = [];
    const marker = /【([^】]{1,20})】/g;
    let match;
    while ((match = marker.exec(source))) {
        marks.push({ name: match[1].trim(), start: match.index + match[0].length });
    }

    /** @type {Array<{name:string, text:string}>} */
    const collected = [];
    if (marks.length) {
        for (let i = 0; i < marks.length; i += 1) {
            const from = marks[i].start;
            const to = i + 1 < marks.length ? source.lastIndexOf('【', marks[i + 1].start) : source.length;
            const body = source.slice(from, to).trim();
            if (!body || /^(无|暂无|（空）|\(空\))$/.test(body)) continue;
            collected.push({ name: marks[i].name, text: body });
        }
    }

    // 【】没分出来（或只兜出一大块）时，按已知小节名再试一次
    if (collected.length < 2) {
        const known = PROFILE_SECTIONS.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        // 名字后面必须是行尾、顿号空格或冒号，避免把「人物与关系很好」这类正文误判成小节
        const heading = new RegExp(`^[\\s#>*-]*(${known.join('|')})(?:[\\s】*]+|[:：]\\s*|$)`, 'gm');
        /** @type {{name:string, start:number}[]} */
        const hits = [];
        let hit;
        while ((hit = heading.exec(source))) {
            hits.push({ name: hit[1], start: hit.index + hit[0].length });
        }
        if (hits.length >= 2) {
            collected.length = 0;
            for (let i = 0; i < hits.length; i += 1) {
                const from = hits[i].start;
                const to = i + 1 < hits.length ? source.lastIndexOf(hits[i + 1].name, hits[i + 1].start) : source.length;
                const body = source.slice(from, Math.max(from, to)).trim();
                if (!body || /^(无|暂无|（空）|\(空\))$/.test(body)) continue;
                collected.push({ name: hits[i].name, text: body });
            }
        }
    }

    if (collected.length) return collected;

    const single = source.replace(/^(核心档案|档案|摘要)\s*[:：]\s*/, '').trim();
    return single ? [{ name: '核心档案', text: single }] : [];
}

/**
 * 把解析出来的小节按总预算收紧：每节都过一遍清洗（去标签、去前缀），并按节数均分总预算。
 *
 * 真机踩到的坑：模型没按【】分节时，parseProfileSections 会整块兜底成一条，
 * 结果 3390 字原样入库（上限是 600），还带着 `<dream_plot>` 标签。
 * @param {Array<{name:string, text:string}>} sections
 * @param {number} maxChars 全部小节合计的预算
 * @returns {Array<{name:string, text:string}>}
 */
export function fitProfileSections(sections, maxChars) {
    const list = Array.isArray(sections) ? sections.filter((item) => item && item.text) : [];
    if (!list.length) return [];
    const budget = clampInt(maxChars, 100, 4000, 600);
    // clipText 截断时会补一个省略号，所以每节预留 1 个字符，保证合计不超预算
    const each = Math.max(40, Math.floor(budget / list.length) - 1);
    return list.map(({ name, text }) => ({ name, text: cleanSummary(text, each) })).filter((item) => item.text);
}

/**
 * 清洗模型返回的摘要：去代码围栏、去自报家门式前缀、去引号、去标签、压空白、截断。
 *
 * 去标签是真机加的：有的卡用 `<dream_plot>` 这类包裹标签写正文，模型会把标签照抄进摘要，
 * 白白吃掉 180 字预算（实测两条摘要都以 `<dream_plot> <dream_scene> <date>` 开头）。
 * @param {unknown} raw
 * @param {number} maxChars
 * @returns {string}
 */
export function cleanSummary(raw, maxChars) {
    let text = String(raw ?? '');
    if (!text) return '';

    text = text.replace(/```[a-z]*\n?/gi, '').replace(/```/g, '');
    text = text.replace(/^\s*(阶段记录|核心档案|摘要|总结)\s*[:：]\s*/i, '');
    // 去掉 <dream_plot>、</dream_scene>、<tag attr="x"> 这类包裹标签，保留正常中文文本
    text = text.replace(/<\/?[a-z][\w.-]*(?:\s[^<>]*)?\/?>/gi, '');
    text = text.replace(/^\s*[-*·]\s*/gm, '');
    text = text.replace(/^["“”'‘’「」]+|["“”'‘’「」]+$/g, '');
    text = text.replace(/\s*\n+\s*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();

    return clipText(text, Math.max(60, Math.trunc(Number(maxChars) || 180)));
}

/**
 * 取最近几条消息作为检索查询词（用户刚说的话最重要）。
 * @param {Array<{is_system?:boolean, mes?:string}>} chat
 * @param {number} [count]
 * @param {number} [maxChars]
 * @returns {string}
 */
export function pickQueryText(chat, count = 2, maxChars = 400) {
    const list = Array.isArray(chat) ? chat : [];
    /** @type {string[]} */
    const parts = [];
    for (let i = list.length - 1; i >= 0 && parts.length < Math.max(1, Math.trunc(Number(count) || 2)); i -= 1) {
        const message = list[i];
        // 用 isUiNotice 而不是 is_system：有些卡/导入把每一楼都标成 is_system（那是在承载正文），
        // 也有些楼被 /hide 或本扩展的「不进提示词」开关标成隐藏。
        // 按 is_system 过滤会让查询词直接变空 → 自动打捞永远不触发（真机踩到）。
        if (!message || isUiNotice(message)) continue;
        const text = flattenText(message.mes);
        if (text) parts.unshift(text);
    }
    return clipText(parts.join(' '), Math.max(40, Math.trunc(Number(maxChars) || 400)));
}
