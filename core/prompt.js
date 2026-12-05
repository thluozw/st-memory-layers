/**
 * 提示词构造与结果清洗。纯函数，不 import 宿主模块。
 */

import { DEFAULT_SETTINGS, MAX_NOTES_PER_CHUNK, NOTE_KINDS, PROFILE_SECTIONS } from './constants.js';
import { clampNoteFields, noteCost } from './layers.js';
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
 * 自定义提示词模板（用户可改）的占位符清单。
 *
 * required 是**保存时必须存在**的——缺了提示词就注入不了数据；
 * optional 只是文档性质（面板提示与内置原版快照会用），不强制。
 * @type {{stage: {required: string[], optional: string[]}, dream: {required: string[], optional: string[]}}}
 */
export const PROMPT_PLACEHOLDERS = Object.freeze({
    stage: Object.freeze({ required: Object.freeze(['TRANSCRIPT']), optional: Object.freeze(['MAX_CHARS', 'EXTRA']) }),
    dream: Object.freeze({
        required: Object.freeze(['NOTES', 'EXCERPTS', 'DASHBOARD']),
        optional: Object.freeze(['MAX_CHARS', 'EXTRA']),
    }),
});

/**
 * 用户模板缺哪个必填占位符（返回空数组 = 通过）。
 * dream 模板额外强制两个解析标记：parseDreamOutput 依赖 `## CORRECTIONS` / `## DASHBOARD`
 * 分段，缺了整条 dreaming 链路就瘫——所以保存前拦下，不等人踩坑。
 * @param {'stage'|'dream'} kind
 * @param {string} template
 * @returns {string[]} 缺失项的人话清单
 */
export function missingPromptPlaceholders(kind, template) {
    const text = String(template ?? '');
    const missing = PROMPT_PLACEHOLDERS[kind].required.filter((name) => !text.includes(`{${name}}`));
    if (kind === 'dream') {
        if (!/^\s*#{1,3}\s*CORRECTIONS\s*$/im.test(text)) missing.push('## CORRECTIONS（分段标记）');
        if (!/^\s*#{1,3}\s*DASHBOARD\s*$/im.test(text)) missing.push('## DASHBOARD（分段标记）');
    }
    return missing;
}

/**
 * 按模板填占位符。模板为空 = 用内置原版（builtin 函数自己拼）。
 * 占位符只做**字面替换**，不解析花括号表达式；值里的 `{` 不回填、不转义——
 * 模板是给模型读的中文说明，值是聊天原文，互相污染的代价远小于转义出错。
 * @param {string} template 用户模板（空串/纯空白 = 未自定义）
 * @param {Record<string,string>} values 占位符 → 值
 * @returns {string|null} null = 模板未自定义，调用方走 builtin
 */
export function applyPromptTemplate(template, values) {
    const text = String(template ?? '');
    if (!text.trim()) return null;
    let out = text;
    for (const [name, value] of Object.entries(values)) {
        out = out.split(`{${name}}`).join(String(value ?? ''));
    }
    return out;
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
 * 阶段笔记（L2）的提示词。
 *
 * 依据 Anthropic《The components of agent memory》：L2 应该是 memory notes（显著观察），
 * 而不是 compaction（压缩叙述）。所以这里讲清"这段记忆用来干什么"，
 * 而不是堆"只写 / 不写 / 不许换行"这类硬规则——文章实测硬规则会伤强模型。
 * @param {{transcript:string, maxChars:number, extra?:string, template?:string}} input
 *   `template` 是用户自定义模板（空 = 用内置原版）；占位符见 PROMPT_PLACEHOLDERS.stage
 * @returns {string}
 */
export function buildStagePrompt({ transcript, maxChars, extra = '', template = '' }) {
    const limit = Math.max(80, Math.trunc(Number(maxChars) || 600));
    const extraLine = String(extra || '').trim();
    if (String(template || '').trim()) {
        const filled = applyPromptTemplate(template, {
            TRANSCRIPT: String(transcript || ''),
            MAX_CHARS: String(limit),
            EXTRA: extraLine,
        });
        if (filled !== null) return filled;
    }
    return [
        '【这段记忆用来做什么】',
        '几十楼之后接着往下写时，靠它想起「当时定过什么、答应过谁、什么还没解决」。',
        '所以写的是给未来的自己看的提醒，不是给读者看的故事梗概。',
        '',
        '【记什么】',
        '只记之后从聊天记录里读不回来的：做过的决定与承诺、关系的变化、验证过的规则（世界怎么运作）、',
        '未解的线索与伏笔、得失的关键物品。',
        '场景、外貌、天气、位置、已经说过的对话，原文随时能查到——记下来只是噪音。',
        '',
        '【怎么写】',
        `一条一行，2–5 行，合计不超过 ${limit} 字。每行六个位置用 " | " 分隔，没有内容的留空：`,
        '- [kind] 时间 | 地点 | 人物 | 发生了什么 | 结果或决定 | 伏笔',
        'kind 取 decision / event / relationship / clue / rule 之一。',
        '一行样例：',
        '- [decision] 12-14 清晨 | 清风苑三楼 | 王威、秋穗 | 王威替她扎辫子后说下午去银行 | 答应陪她办卡 | 柜台上那封没拆的信',
        '',
        '【第一行】只写 `IMPORTANCE:数字`（1-5），表示这一段对后续剧情的分量：',
        '1 = 可忽略的琐事；2 = 小事；3 = 正常推进；4 = 重要转折；5 = 不可磨灭（死亡、背叛、誓言、重大真相）。',
        '数字之后再另起一行写上面的笔记行。',
        extraLine ? `【额外要求】${extraLine}` : '',
        '【对话原文】',
        transcript,
    ].filter((line) => line !== '').join('\n');
}

/**
 * 内置原版的"模板快照"——「查看默认」按钮填进输入框、能直接通过校验的版本。
 *
 * 0.18.0 的真 bug：面板曾自己切掉 dream 的数据段，导致"查看默认 → 直接保存"
 * 被校验拦下（缺 {NOTES}/{EXCERPTS}/{DASHBOARD}）。下沉到这里保证面板与 smoke 用同一份逻辑。
 *
 * 做法：空数据跑一遍 builtin，把三个数据段标题换成裸占位符；
 * stage 的 {TRANSCRIPT} 直接当 transcript 传入，{EXTRA} 当 extra 传入。
 * @returns {{stage:string, dream:string}}
 */
export function builtinPromptTemplates() {
    const stage = buildStagePrompt({
        transcript: '{TRANSCRIPT}',
        maxChars: DEFAULT_SETTINGS.maxStageChars,
        extra: '{EXTRA}',
    });
    const dream = buildDreamPrompt({
        maxChars: DEFAULT_SETTINGS.maxProfileChars,
        extra: '{EXTRA}',
    })
        .replace('【现有当前状态】\n（空）', '{DASHBOARD}')
        .replace('【现有笔记】\n（空）', '{NOTES}')
        .replace('【聊天原文片段】\n（无）', '{EXCERPTS}');
    return { stage, dream };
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
 * 笔记类型别名。弱模型常写中文或近义词，统一映射到 NOTE_KINDS 里的五个值。
 * @param {unknown} raw
 * @returns {'decision'|'event'|'relationship'|'clue'|'rule'}
 */
export function normalizeNoteKind(raw) {
    const text = String(raw ?? '').trim().toLowerCase();
    const alias = {
        decision: 'decision', decide: 'decision', 决定: 'decision', 抉择: 'decision', 选择: 'decision', 承诺: 'decision',
        event: 'event', 事件: 'event', 剧情: 'event', 发生: 'event', 行动: 'event',
        relationship: 'relationship', 关系: 'relationship', 感情: 'relationship', 态度: 'relationship',
        clue: 'clue', 线索: 'clue', 伏笔: 'clue', 悬念: 'clue', 未解: 'clue',
        rule: 'rule', 规则: 'rule', 设定: 'rule', 约定: 'rule', 机制: 'rule',
    };
    const hit = alias[text];
    return NOTE_KINDS.includes(hit) ? /** @type {any} */ (hit) : 'event';
}

/**
 * 把「人物」字段拆成数组。中英文顿号、逗号、斜杠、加号都当分隔符。
 * @param {unknown} raw
 * @returns {string[]}
 */
export function parseNoteWho(raw) {
    return String(raw ?? '')
        .split(/[、,，/／+＋]/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
}

/**
 * 解析模型写出的笔记行。
 *
 * 行格式（字段可缺省，最多 6 段）：`- [kind] 时间 | 地点 | 人物 | 发生了什么 | 结果或决定 | 伏笔`
 *
 * 为什么不强求 JSON：弱模型写 JSON 必坏，而坏掉的 JSON 只能整段丢掉。
 * 行格式坏了还能退化成一条 event 笔记，**内容永远不丢** —— 这是本函数的硬约束。
 *
 * 字段数不足 4 时的位置映射（从右往左认 what，左边的依次填 time/place）：
 *   1 段 → what；2 段 → time, what；3 段 → time, place, what；4–6 段 → 按固定顺序。
 * @param {unknown} raw
 * @param {{from?:number, to?:number, seq?:number, at?:number, maxNotes?:number, maxChars?:number}} [position] 归属的楼层区间与序号；at 是创建楼层下标（与 mem_stages/归档一致，不是日期串）
 * @returns {Array<object>} 笔记数组（可能为空：输入为空时）
 */
export function parseNotes(raw, {
    from = 0,
    to = 0,
    seq = 0,
    at,
    maxNotes = MAX_NOTES_PER_CHUNK,
    maxChars = DEFAULT_SETTINGS.maxStageChars,
} = {}) {
    const start = Math.max(0, Math.trunc(Number(from) || 0));
    const end = Math.max(start, Math.trunc(Number(to) || start));
    const stageSeq = Math.max(0, Math.trunc(Number(seq) || 0));
    const atFloor = Number.isFinite(Number(at)) ? Math.max(0, Math.trunc(Number(at))) : start;
    // maxNotes 只能收紧不能放宽：否则悄悄传个 20 就绕过了 F1 的每段 5 条上限
    const cap = clampInt(maxNotes, 1, MAX_NOTES_PER_CHUNK, MAX_NOTES_PER_CHUNK);
    const budget = clampInt(maxChars, 60, 4000, DEFAULT_SETTINGS.maxStageChars);

    const source = String(raw ?? '')
        .replace(/```[a-z]*\n?/gi, '')
        .replace(/```/g, '');
    if (!source.trim()) return [];

    const lines = source.split(/\r?\n/).map((line) => line.trim());
    /** @type {Array<object>} */
    const notes = [];

    for (const line of lines) {
        if (!line) continue;
        // 重要度标记不是笔记内容（由 parseStageSummary 单独消费）
        if (/^[【\[]?\s*(?:IMPORTANCE|重要度|重要程度)\s*[】\]]?\s*[:：]?\s*[1-5]\s*$/i.test(line)) continue;

        const body = line.replace(/^\s*(?:[-*·•]|\d+[.)、])\s*/, '').trim();
        if (!body) continue;

        let kindRaw = '';
        let rest = body;
        const kindMatch = body.match(/^[\[【]\s*([^\]】]{1,12})\s*[\]】]\s*(.*)$/);
        if (kindMatch) {
            kindRaw = kindMatch[1];
            rest = kindMatch[2].trim();
        }

        const fields = rest.split('|').map((item) => item.trim());
        // 超过 6 段时把多余的并进最后一段，避免丢内容
        const capped = fields.length > 6
            ? [...fields.slice(0, 5), fields.slice(5).join(' | ')]
            : fields;

        let time = '';
        let place = '';
        let whoRaw = '';
        let what = '';
        let out = '';
        let clue = '';

        if (capped.length >= 6) {
            [time, place, whoRaw, what, out, clue] = capped;
        } else if (capped.length === 5) {
            [time, place, whoRaw, what, out] = capped;
        } else if (capped.length === 4) {
            [time, place, whoRaw, what] = capped;
        } else if (capped.length === 3) {
            [time, place, what] = capped;
        } else if (capped.length === 2) {
            [time, what] = capped;
        } else {
            [what] = capped;
        }

        // 认不出结构时整行进 what —— 宁可结构丑，也不许丢内容
        if (!String(what || '').trim()) what = body;

        notes.push(clampNoteFields({
            id: `n${stageSeq}-${notes.length}`,
            seq: stageSeq,
            from: start,
            to: end,
            at: atFloor,
            kind: normalizeNoteKind(kindRaw),
            time: String(time || '').trim(),
            place: String(place || '').trim(),
            who: parseNoteWho(whoRaw),
            what: String(what || '').trim(),
            out: String(out || '').trim(),
            quote: '',
            clue: String(clue || '').trim(),
            imp: 3,
            conf: 'unconfirmed',
            s: 0,
            last: start,
            n: 0,
        }));
    }

    // 条数与字数是硬封顶：提示词里写的"2–5 行 / 600 字"只是请求，模型可以不听。
    // 字段先按 NOTE_FIELD_LIMITS 夹紧（否则一条 2000 字的 out 就能撑破整段预算），
    // 再按整段预算装：装不下就逐级裁（what → out → clue），裁无可裁才丢这一条。
    /** @type {Array<object>} */
    const capped = [];
    let used = 0;
    for (const note of notes) {
        if (capped.length >= cap) break;
        const cost = noteCost(note);
        if (used + cost <= budget) {
            capped.push(note);
            used += cost;
            continue;
        }
        const trimmed = shrinkNoteToBudget(note, budget - used);
        if (trimmed) {
            capped.push(trimmed);
            used += noteCost(trimmed);
        }
        break;
    }
    return capped;
}

/**
 * 把一条笔记裁到给定预算内。裁剪顺序是冻结的：what → out → clue，
 * 一路裁到放不下为止就返回 null（表示这条该丢）。
 *
 * 为什么先裁 what：what 是主体，标题/时间/地点加起来只有几十字，
 * 真正撑爆预算的一定是正文；先动正文能在保住元信息的前提下腾出最多空间。
 * @param {object} note
 * @param {number} budget
 * @returns {object|null}
 */
function shrinkNoteToBudget(note, budget) {
    const cur = { ...note };
    if (noteCost(cur) <= budget) return cur;

    for (const field of ['what', 'out', 'clue']) {
        const original = String(cur[field] || '');
        const spare = budget - noteCost(cur);
        if (spare >= 0) return cur;
        const target = original.length + spare;
        // 裁到 4 字以下就没有信息量了，直接清空，交给下一个字段继续让位
        cur[field] = target >= 4 ? clipText(original, target - 1) : '';
    }

    return noteCost(cur) <= budget ? cur : null;
}

/**
 * 把笔记压回「带字段名」的一行，专供 dreaming 的输入。
 *
 * 为什么不直接用 formatNoteLine：那个会省掉空字段，模型就会按位置误读——
 * note 缺 place 时写成 4 段，模型按 time|place|who|what 读，回头发出
 * "把人物写进 place" 的污染性修正。字段名写死，位置歧义就没有了。
 * @param {object} note
 * @returns {string}
 */
export function formatNoteForDream(note) {
    const item = note && typeof note === 'object' ? /** @type {Record<string, any>} */ (note) : {};
    const who = Array.isArray(item.who) ? item.who.join('、') : String(item.who || '').trim();
    return [
        `id=${String(item.id || '').trim() || '（无id）'}`,
        `kind=${normalizeNoteKind(item.kind)}`,
        `time=${String(item.time || '').trim()}`,
        `place=${String(item.place || '').trim()}`,
        `who=${who}`,
        `what=${String(item.what || '').trim()}`,
        `out=${String(item.out || '').trim()}`,
        `clue=${String(item.clue || '').trim()}`,
    ].join(' | ');
}

/**
 * 把一条笔记还原成行文本（dreaming 的输入、以及人工核对时用）。
 * 空字段不输出，但顺序不变。
 * @param {object} note
 * @returns {string}
 */
export function formatNoteLine(note) {
    const item = note && typeof note === 'object' ? /** @type {Record<string, any>} */ (note) : {};
    const fields = [
        String(item.time || '').trim(),
        String(item.place || '').trim(),
        Array.isArray(item.who) ? item.who.join('、') : String(item.who || '').trim(),
        String(item.what || '').trim(),
        String(item.out || '').trim(),
        String(item.clue || '').trim(),
    ];
    // 空字段整段去掉（内部对象仍保留位置信息，这里只影响人读的行文本）
    const kept = fields.filter(Boolean);
    return `- [${normalizeNoteKind(item.kind)}] ${kept.join(' | ')}`.trim();
}

/**
 * 离线整理（dreaming）的提示词。
 *
 * 文章的核心机制：拿 transcript 当 ground truth 去校对自己的笔记。
 * 那个"把宝可梦中心记在东边、结果反复撞墙"的例子就是这一步救回来的，
 * 所以我们不是再压一遍摘要，而是**纠正 + 上提**。
 * @param {{notes?:Array<object>, transcriptExcerpts?:Array<{from:number,to:number,text:string}>, dashboard?:string|string[], maxChars?:number, extra?:string}} input
 * @returns {string}
 */
export function buildDreamPrompt({
    notes = [],
    transcriptExcerpts = [],
    dashboard = '',
    maxChars = 600,
    extra = '',
    template = '',
} = {}) {
    const limit = Math.max(120, Math.trunc(Number(maxChars) || 600));
    const extraLine = String(extra || '').trim();
    const noteLines = (Array.isArray(notes) ? notes : [])
        .map((note) => formatNoteForDream(note))
        .join('\n');
    const excerptLines = (Array.isArray(transcriptExcerpts) ? transcriptExcerpts : [])
        .filter((item) => item && String(item.text || '').trim())
        .map((item) => `【第${Math.trunc(Number(item.from) || 0) + 1}-${Math.trunc(Number(item.to) || 0) + 1}楼】${String(item.text).trim()}`)
        .join('\n');
    const dashText = Array.isArray(dashboard) ? dashboard.join('\n') : String(dashboard || '');

    if (String(template || '').trim()) {
        const filled = applyPromptTemplate(template, {
            NOTES: noteLines || '（空）',
            EXCERPTS: excerptLines || '（无）',
            DASHBOARD: dashText.trim() || '（空）',
            MAX_CHARS: String(limit),
            EXTRA: extraLine,
        });
        if (filled !== null) return filled;
    }

    return [
        '【这次要做什么】',
        '你要对着聊天原文校对自己写的记忆笔记，然后把该长期记住的东西整理成一份「当前状态」。',
        '记忆是给之后续写用的提醒，不是给读者看的总结。',
        '',
        '【怎么校对】',
        '逐条看下面的笔记，和原文对照：',
        '· 记错了（地点、人物、因果、状态）→ 改成原文写的样子；',
        '· 两三条说的是同一件事 → 合成一条；',
        '· 原文里根本没有、或已经被后面剧情作废的 → 删掉；',
        '· 原文里明确出现过、笔记却漏了的（决定、承诺、未解线索）→ 用 fix 把最相关的那条补全（不新增条目）；',
        '拿不准的不要改：保持原样比改错好。',
        '',
        '【输出第一块：CORRECTIONS】',
        '一行一条，没有要改的就留空。只有三种写法：',
        '  fix <id> | <字段> | <新值>     字段可取 kind/time/place/who/what/out/quote/clue/imp',
        '  drop <id>',
        '  merge <id1>+<id2>             把第二条并进第一条',
        '  confirm <id> [<id2> …]        核对过、不用改的笔记（不写这一行它就一直是未校对状态）',
        '  过时 <id>: <原因>              被后面剧情取代了的旧结论（例：过时 n12: 已被 n15 取代）',
        '样例：',
        '  fix n12-0 | place | 清风苑二楼',
        '  drop n12-2',
        '  confirm n12-1 n12-3',
        '  过时 n12-4: 那封信已经拆开了',
        '',
        '【输出第二块：DASHBOARD】',
        `把「当前状态」整份重写（不是追加），合计不超过 ${limit} 字，只写现在这一刻：`,
        '当前在做什么、下一步打算、已经验证过的规则（世界怎么运作 / 这家人怎么相处）、还没解决的事。',
        '过期或已经解决的内容直接不要写。',
        '',
        '【严格按这两个标记分段，各自单独一行】',
        '## CORRECTIONS',
        '（这里写 corrections 行，没有就空着）',
        '## DASHBOARD',
        '（这里写重写后的当前状态）',
        extraLine ? `【额外要求】${extraLine}` : '',
        '【现有当前状态】',
        dashText.trim() || '（空）',
        '【现有笔记】',
        noteLines || '（空）',
        '【聊天原文片段】',
        excerptLines || '（无）',
    ].filter((line) => line !== '').join('\n');
}

/**
 * 解析 dreaming 的输出。两块**互相独立**：一块写坏了不影响另一块落库。
 *
 * 标记容错：# CORRECTIONS / ## CORRECTIONS / 【CORRECTIONS】 / CORRECTIONS: 都认。
 * corrections 行认不出就跳过（记进 skipped 由上层决定要不要提醒），绝不猜测。
 * @param {unknown} raw
 * @returns {{corrections:Array<object>, dashboard:string, stale:string[]}}
 */
export function parseDreamOutput(raw) {
    const source = String(raw ?? '')
        .replace(/```[a-z]*\n?/gi, '')
        .replace(/```/g, '');
    if (!source.trim()) return { corrections: [], dashboard: '', stale: [] };

    const marker = /^[ \t]*(?:#{1,3}\s*|[【\[]\s*)?(CORRECTIONS|DASHBOARD)(?:\s*[】\]]|\s*[:：])?[ \t]*$/gim;
    /** @type {{name:string, start:number}[]} */
    const marks = [];
    let match;
    while ((match = marker.exec(source))) {
        marks.push({ name: match[1].toUpperCase(), start: match.index + match[0].length });
    }

    const sliceBlock = (name) => {
        const index = marks.findIndex((item) => item.name === name);
        if (index < 0) return '';
        const from = marks[index].start;
        const nextMark = marks.slice(index + 1).find((item) => item.name !== name);
        const to = nextMark
            ? Math.max(from, source.lastIndexOf('\n', nextMark.start))
            : source.length;
        return source.slice(from, to).trim();
    };

    const correctionsBody = sliceBlock('CORRECTIONS');
    const dashboard = sliceBlock('DASHBOARD');

    /** @type {Array<object>} */
    const corrections = [];
    /** @type {string[]} */
    const stale = [];
    for (const line of correctionsBody.split(/\r?\n/)) {
        const text = line.trim().replace(/^[-*·•]\s*/, '');
        if (!text) continue;
        if (/^(?:过时|stale)/i.test(text)) {
            // 过时不是字段修改，单独收：宿主拿去走"过时下沉"判据
            const body = text.replace(/^(?:过时|stale)\s*/i, '');
            const id = body.split(/[:：|]/)[0].trim().split(/\s+/)[0];
            if (id) stale.push(id);
        } else if (/^fix\b/i.test(text)) {
            const body = text.replace(/^fix\b\s*/i, '');
            const parts = body.split('|').map((item) => item.trim());
            if (parts.length < 3 || !parts[0]) continue;
            corrections.push({ op: 'fix', id: parts[0], field: parts[1].toLowerCase(), value: parts.slice(2).join(' | ') });
        } else if (/^drop\b/i.test(text)) {
            const id = text.replace(/^drop\b\s*/i, '').split('|')[0].trim();
            if (id) corrections.push({ op: 'drop', id });
        } else if (/^confirm\b/i.test(text)) {
            // 一句话确认一批：没改动的笔记也要能被标成"核对过"，否则永远 unconfirmed，
            // 既不会被 promoteAndPrune 下推，又会在超限时被优先淘汰。
            const ids = text.replace(/^confirm\b\s*/i, '')
                .split('|')[0]
                .split(/[\s,，、/／]+/)
                .map((item) => item.trim())
                .filter(Boolean);
            if (ids.length) corrections.push({ op: 'confirm', ids });
        } else if (/^merge\b/i.test(text)) {
            const ids = text.replace(/^merge\b\s*/i, '').split('|')[0].split('+').map((item) => item.trim()).filter(Boolean);
            if (ids.length >= 2) corrections.push({ op: 'merge', ids: ids.slice(0, 2) });
        }
    }

    return { corrections, dashboard, stale };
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
