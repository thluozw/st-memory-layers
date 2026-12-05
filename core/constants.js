/**
 * 常量与默认设置。纯数据，不 import 宿主模块。
 */

/** 扩展标识 = 目录名，同时用作 extension_settings 的命名空间。 */
export const EXT_ID = 'st-memory-layers';

/** setExtensionPrompt 的 key，全局唯一。 */
export const PROMPT_KEY = EXT_ID;

/**
 * 数据版本；结构变更时用它做迁移判断。
 * v2 起条目带衰减参数（s/last/n）；v3 是只有 mem_stages 散文的旧结构；
 * v4 起具备 mem_notes 笔记数组；**v5 = 笔记制定稿，mem_stages 废弃不再兼容**。
 */
export const SCHEMA_VERSION = 5;

/**
 * 仍然能读的最低版本。
 * v4 有笔记、可继续读；**v2/v3 一律视为"需要重建"**——它们的记忆只有散文摘要，
 * 读进来也只能当摘要用，等于把新方法的上限按死在旧数据上。
 * 宿主用 isLegacyChat(v) 判断并提示 /mem rebuild。
 */
export const SCHEMA_MIN_READABLE = 4;

/**
 * 笔记类型。只认这五种，别的一律归一成 event —— 弱模型会写出「决定/选择/伏笔」这类中文词，
 * 解析层做别名映射，不在提示词里堆枚举要求。
 */
export const NOTE_KINDS = Object.freeze(['decision', 'event', 'relationship', 'clue', 'rule']);

/**
 * 笔记可信度。新写出来的一律 unconfirmed：写的时候没核对过原文，
 * 等 dreaming 拿 transcript 校对后才置 confirmed（文章里那条把地点记反、导致反复撞墙的例子）。
 */
export const NOTE_CONF = Object.freeze(['confirmed', 'unconfirmed']);

/** 每段最多产出几条笔记。文章实证「小而准」胜过大而全（9 个文件 vs 413 个文件）。 */
export const MAX_NOTES_PER_CHUNK = 5;

/**
 * 全局笔记条数上限。文章那条反例就是"写了 413 个文件反而更差"，
 * 所以总量必须封顶；超出时按 R 从低到高淘汰，imp===5 的永久锚点不动。
 */
export const MAX_NOTES_TOTAL = 150;

/**
 * 笔记的永久锚点重要度：等于它的笔记**永不下沉、永不淘汰**。
 * 与 makeArchiveEntry/chooseNoteEvictions 的既有语义保持一致（5 = 不可磨灭）。
 */
export const NOTE_ANCHOR_IMP = 5;

/**
 * L2 常驻维护的笔记条数上限（软上限，存储侧）。
 *
 * 注意它**不是**注入上限（注入条数由 keepStages 管）：这个数字保证"顶层保持小"
 * 不只靠 R 自然衰减，而是被规模兜住——文章里 413 个文件那条反例就是这么来的。
 * 超出时按 R 升序把最冷的折进 L4，但锚点与 retired 不参与，允许实际条数超出。
 */
export const NOTE_SOFT_CAP = 40;

/**
 * 单条笔记各字段的字数上限。
 *
 * 依据不是文笔标准，而是"一条笔记最少要多长才还能读懂"：
 * - time/place 只当短标（12）：写长了会挤掉 what，而 what 才是主体；
 * - what ≤60 ≈ 一句中文能说清一件事；out ≤40 ≈ 一个结论；
 * - clue ≤30 ≈ 一个伏笔短语；quote ≤40（**冻结项 F3，不可放宽**）；
 * - who ≤4 人、每名 ≤8 字：超过 4 人就是"群众场面"，那是 what 的活，不是名单的活。
 * 这些上限同时用于两处：模型输出入库前（parseNotes）和 dreaming 修复时（applyCorrections），
 * 保证"入库的"和"改出来的"按同一把尺子量。
 */
export const NOTE_FIELD_LIMITS = Object.freeze({
    time: 12,
    place: 12,
    what: 60,
    out: 40,
    clue: 30,
    quote: 40,
    who: 4,
    whoItem: 8,
});

/**
 * 注入三块 + 缓冲的字符预算，合计 1400（= maxInjectChars 默认值）。
 * 索引化之后每条笔记占十几到几十字，500 字能放 10 行左右。
 */
export const INJECT_CAPS = Object.freeze({ index: 500, dashboard: 450, recall: 300, buffer: 150 });

/**
 * 聊天变量（chat_metadata.variables）里的键名。
 * 前缀 mem_ 是给扩展留的命名空间，避免和 MVU / 其他扩展撞名。
 */
export const VAR_KEYS = Object.freeze({
    meta: 'mem_meta',
    /** L2：v3 及更早的散文段落（只读兼容） */
    stages: 'mem_stages',
    /** L2：v4 起的笔记条目数组（结构见 parseNotes） */
    notes: 'mem_notes',
    profile: 'mem_profile',
    archive: 'mem_archive',
    /** 我们自己隐藏过的楼层号（还原时只动这些，不碰用户手动 /hide 的楼） */
    hidden: 'mem_hidden',
});

/** 默认设置。新增字段会「缺什么补什么」，不覆盖用户已有值。 */
export const DEFAULT_SETTINGS = Object.freeze({
    /** 总开关（面板上的启用勾选） */
    enabled: true,
    /** 是否在收到消息后自动整理 */
    autoRun: true,
    /** 每多少楼做一次阶段总结（L2 的核心参数） */
    chunkSize: 20,
    /** 尾部保留原文不总结的楼数，保证最近剧情永远是原文 */
    recentKeep: 8,
    /**
     * 常驻注入的最近笔记条数上限。注入改成索引行后一行约 40–50 字，
     * 500 字预算约放 10 行，8 是留余量的设定（旧值 4 是散文时代的）。
     */
    keepStages: 8,
    /** 每新增多少段阶段记录，合并一次核心档案（L3） */
    profileEvery: 4,
    /** 注入位置：距最后一条消息多少楼 */
    depth: 4,
    /** 整块记忆注入的最大字符数（粗略等价 token 预算；索引化后 1400 够用） */
    maxInjectChars: 1400,
    /** 单段阶段记录的目标长度：2–5 行笔记合计 */
    maxStageChars: 600,
    /**
     * 核心档案（仪表盘）的目标长度。
     * 必须 ≤ INJECT_CAPS.dashboard，否则会"按 600 生成、按 450 整行丢弃"，
     * 最多 150 字静默消失（常常整节没了）。
     */
    maxProfileChars: 450,
    /** 一段对话压进提示词时的字符上限 */
    transcriptChars: 6000,
    /** L4 命中后回捞原文的字符上限 */
    recallChars: 400,
    /** 每次最多回捞几条归档 */
    recallLimit: 2,
    /** 半衰期：多少楼之后可检索度掉一半 */
    halfLife: 40,
    /** 下沉阈值：可检索度低于它就折成索引 */
    coldR: 0.25,
    /** 被提起时的加固系数（越大越难沉） */
    recallGain: 1.2,
    /** 稳定度上限，防止反复提起后无限膨胀 */
    maxStability: 2000,
    /** 彻底遗忘阈值：归档条目可检索度低于它就整个删掉（0 = 不遗忘） */
    forgetR: 0.02,
    /** 一次整理失败后自动重试几次（0 = 不重试） */
    retryCount: 2,
    /** 两次重试之间的间隔毫秒 */
    retryDelayMs: 3000,
    /** 追平模式： backlog 还有就接着跑下一轮，直到追上当前楼层 */
    catchUp: true,
    /** 追平模式两轮之间的间隔毫秒（给上游留口气） */
    catchUpGapMs: 2000,
    /** 是否把已总结的楼层标成隐藏（is_system），让它们不再进提示词 */
    hideSummarized: false,
    /** 追加给模型的额外要求（可留空） */
    extraInstruction: '',
    /**
     * 自定义「笔记提炼」提示词模板（空 = 用内置原版）。
     * 必含占位符 {TRANSCRIPT}；可选 {MAX_CHARS} / {EXTRA}。
     * 校验见 core/prompt.js 的 missingPromptPlaceholders。
     */
    stagePromptTemplate: '',
    /**
     * 自定义「离线整理」提示词模板（空 = 用内置原版）。
     * 必含 {NOTES} / {EXCERPTS} / {DASHBOARD} 与 `## CORRECTIONS`、`## DASHBOARD` 两个分段标记
     * （后者是 parseDreamOutput 的解析依据，缺了 dreaming 会瘫）。
     */
    dreamPromptTemplate: '',
});

/** 各整数项的合法区间，UI 与读取时都会夹紧。 */
export const LIMITS = Object.freeze({
    chunkSize: [4, 200],
    recentKeep: [0, 100],
    keepStages: [1, 20],
    profileEvery: [2, 50],
    depth: [0, 100],
    maxInjectChars: [200, 8000],
    maxStageChars: [60, 800],
    maxProfileChars: [200, 3000],
    transcriptChars: [800, 24000],
    recallChars: [60, 2000],
    recallLimit: [0, 5],
    halfLife: [5, 2000],
    maxStability: [50, 100000],
    retryCount: [0, 10],
    retryDelayMs: [0, 60000],
    catchUpGapMs: [0, 60000],
});

/** 浮点项单独一套区间（整数夹紧会把 0.25 压成 0）。 */
export const FLOAT_LIMITS = Object.freeze({
    coldR: [0.05, 0.9],
    recallGain: [0, 5],
    forgetR: [0, 0.5],
});

/**
 * 把界面上输入的原始值夹进该参数自己的合法区间。
 *
 * 为什么要单独一个函数：改设置时必须**从输入框取值**再夹紧写回。
 * 早先的实现写成 "先 num(key) 读设置、再写回设置"，读到的永远是旧值，
 * 于是改什么都弹回原样（0.15.0 修的 bug）。
 * @param {string} key
 * @param {unknown} raw 输入框里的原始值（字符串）
 * @returns {number}
 */
export function clampParamValue(key, raw) {
    const floatRange = FLOAT_LIMITS[key];
    const intRange = LIMITS[key];
    const fallback = DEFAULT_SETTINGS[key];

    const n = Number(raw);
    const usable = Number.isFinite(n) ? n : Number(fallback) || 0;

    if (floatRange) {
        const clamped = Math.min(floatRange[1], Math.max(floatRange[0], usable));
        return Math.round(clamped * 1000) / 1000;
    }
    if (intRange) {
        return Math.min(intRange[1], Math.max(intRange[0], Math.round(usable)));
    }
    return usable;
}
/** 浅层阈值固定 0.5：R ≥ 0.5 视为“还记得”，默认注入。 */
export const HOT_R = 0.5;

/** 一次触发最多连做几段摘要，避免长聊天一口气跑几十次请求。 */
export const MAX_CHUNKS_PER_TICK = 2;

/** 失败后的冷却时间，防止持续报错刷请求。 */
export const FAILURE_COOLDOWN_MS = 60_000;

/** 连续失败多少次后彻底停手（用户重新点「立即总结」会复位）。 */
export const MAX_CONSECUTIVE_FAILURES = 3;

/** 归档条数上限，防止聊天变量无限膨胀。 */
export const MAX_ARCHIVE_ENTRIES = 200;

/** 判定「外部生成卡死」的超时：超过这个时长就当作生成已结束。 */
export const GENERATION_STALE_MS = 15 * 60_000;

/** 检索命中的最低分（中文二字窗口是 1 分，长英文词是 3 分）。 */
export const RECALL_MIN_SCORE = 2;

/** 档案的固定小节名，模型按这些标记输出，解析不到就退化成单块档案。 */
export const PROFILE_SECTIONS = Object.freeze([
    '人物与关系',
    '主线与目标',
    '世界设定与规则',
    '玩家偏好与边界',
    '未解线索',
]);
