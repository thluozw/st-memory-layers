/**
 * 常量与默认设置。纯数据，不 import 宿主模块。
 */

/** 扩展标识 = 目录名，同时用作 extension_settings 的命名空间。 */
export const EXT_ID = 'st-memory-layers';

/** setExtensionPrompt 的 key，全局唯一。 */
export const PROMPT_KEY = EXT_ID;

/** 数据版本；结构变更时用它做迁移判断。v2 起条目带衰减参数（s/last/n）。 */
export const SCHEMA_VERSION = 2;

/**
 * 聊天变量（chat_metadata.variables）里的键名。
 * 前缀 mem_ 是给扩展留的命名空间，避免和 MVU / 其他扩展撞名。
 */
export const VAR_KEYS = Object.freeze({
    meta: 'mem_meta',
    stages: 'mem_stages',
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
    /** 常驻注入的最近阶段条数上限（浅层再多也只最多注入这么多） */
    keepStages: 4,
    /** 每新增多少段阶段记录，合并一次核心档案（L3） */
    profileEvery: 4,
    /** 注入位置：距最后一条消息多少楼 */
    depth: 4,
    /** 整块记忆注入的最大字符数（粗略等价 token 预算） */
    maxInjectChars: 1200,
    /** 单条阶段记录的目标长度 */
    maxStageChars: 180,
    /** 核心档案的目标长度 */
    maxProfileChars: 600,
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
