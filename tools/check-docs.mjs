#!/usr/bin/env node
/**
 * 文档门禁：版本一致 + 不泄露本机信息。
 *
 * 这个仓库要公开到 GitHub，所以文档里不能出现本机绝对路径、用户名、密钥形状。
 * 同时防止「代码升版本、日志忘了记」这种低级不一致。
 *
 * 用法：node tools/check-docs.mjs
 * 退出码：0 全部通过 / 1 有问题（逐条打印）
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const notes = [];

function fail(message) {
    problems.push(message);
}

function readText(relPath) {
    const full = join(root, relPath);
    if (!existsSync(full)) {
        fail(`缺少文件：${relPath}`);
        return null;
    }
    return readFileSync(full, 'utf8');
}

/* ---------------- 1. 版本一致 ---------------- */

const manifest = JSON.parse(readText('manifest.json') ?? '{}');
const pkg = JSON.parse(readText('package.json') ?? '{}');
const version = String(manifest.version ?? '');

if (!version) fail('manifest.json 没有 version');
if (String(pkg.version ?? '') !== version) {
    fail(`版本不一致：manifest ${version} / package ${pkg.version}`);
}

const log = readText(join('doc', '开发日志.md'));
if (log && version) {
    // 日志里必须能找到这个版本号（时间线表格或版本小节标题都算）
    const mentioned = new RegExp(`(^|\\|\\s*)${version.replace(/\./g, '\\.')}(\\s*\\||\\s|$|：)`, 'm').test(log);
    if (!mentioned) fail(`开发日志.md 里找不到当前版本 ${version} 的记录（补一节或加一行时间线）`);
    else notes.push(`开发日志已记录 ${version}`);
}

/* ---------------- 2. 不泄露本机信息 ---------------- */

/**
 * 扫描清单：文档 + 全部会进仓库的文本源码。
 *
 * 为什么连源码一起扫：第一次上传前手查时，发现测试夹具里混进了真实聊天里的角色名。
 * 只扫文档会漏掉这类"数据泄漏在代码里"的情况。
 */
const DOC_FILES = [
    'README.md',
    'manifest.json',
    'package.json',
    'index.js',
    'style.css',
    ...(existsSync(join(root, 'core')) ? readdirSync(join(root, 'core')).filter((n) => n.endsWith('.js')).map((n) => join('core', n)) : []),
    ...(existsSync(join(root, 'ui')) ? readdirSync(join(root, 'ui')).filter((n) => n.endsWith('.js')).map((n) => join('ui', n)) : []),
    ...(existsSync(join(root, 'tools')) ? readdirSync(join(root, 'tools')).filter((n) => n.endsWith('.mjs')).map((n) => join('tools', n)) : []),
    ...(existsSync(join(root, 'doc')) ? readdirSync(join(root, 'doc')).filter((n) => n.endsWith('.md')).map((n) => join('doc', n)) : []),
];

/** 禁止出现的模式（命中即失败）。 */
const PRIVACY_RULES = [
    { name: 'Windows 绝对路径', pattern: /[A-Za-z]:\\[^\s`"'）)]*/g },
    { name: 'UNC 网络路径', pattern: /\\\\[A-Za-z0-9._-]+\\[^\s`"')]*/g },
    { name: 'POSIX 家目录', pattern: /\/(?:Users|home)\/[A-Za-z0-9._-]+/g },
    { name: 'API 密钥形状', pattern: /\bsk-[A-Za-z0-9_-]{12,}/g },
    { name: 'Bearer 令牌', pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}/g },
    { name: 'Webhook 地址', pattern: /(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks)\S*/g },
];

/**
 * 允许出现的「像路径但不是本机信息」的写法。
 * 白名单按整条匹配行判断：命中的行只要也命中白名单，就放过。
 */
const PRIVACY_ALLOWLIST = [
    /<[^>]*(?:路径|path|目录|dir|SillyTavern|skills|repo)[^>]*>/i, // 占位符
    /\$\w+\\(?:public|scripts)/,                                    // PowerShell 变量拼接
    /%[A-Z_]+%\\/,                                                  // cmd 环境变量
];

for (const relPath of DOC_FILES) {
    const text = readText(relPath);
    if (!text) continue;
    const lines = text.split('\n');
    lines.forEach((line, index) => {
        for (const rule of PRIVACY_RULES) {
            rule.pattern.lastIndex = 0;
            const matched = line.match(rule.pattern);
            if (!matched) continue;
            if (PRIVACY_ALLOWLIST.some((allow) => allow.test(line))) continue;
            fail(`${relPath}:${index + 1} 出现${rule.name}：${matched[0]}`);
        }
    });
}

/* ---------------- 3. 许可 ---------------- */

/** 常见 SPDX 标识 → LICENSE 文本里应当出现的特征串。 */
const LICENSE_MARKERS = {
    MIT: 'MIT License',
    'Apache-2.0': 'Apache License',
    'GPL-3.0': 'GNU GENERAL PUBLIC LICENSE',
    'AGPL-3.0': 'GNU AFFERO GENERAL PUBLIC LICENSE',
    'BSD-3-Clause': 'BSD 3-Clause',
    'Unlicense': 'This is free and unencumbered software',
};

const licenseText = readText('LICENSE');
if (licenseText) {
    if (!/Copyright \(c\) \d{4} \S+/i.test(licenseText)) {
        fail('LICENSE 缺少 "Copyright (c) <年份> <署名>" 一行');
    }
    const spdx = String(pkg.license ?? '');
    if (!spdx) fail('package.json 缺少 license 字段（应与 LICENSE 一致）');
    else if (LICENSE_MARKERS[spdx] && !licenseText.includes(LICENSE_MARKERS[spdx])) {
        fail(`package.json 声明 ${spdx}，但 LICENSE 里找不到「${LICENSE_MARKERS[spdx]}」`);
    }
}

/* ---------------- 4. 文档之间互相可达 ---------------- */

const readme = readText('README.md');
if (readme) {
    for (const target of ['doc/开发文档.md', 'doc/开发日志.md']) {
        if (!existsSync(join(root, target))) fail(`README 指向的 ${target} 不存在`);
        else if (!readme.includes(target)) fail(`README 没有链接到 ${target}`);
    }
}

/* ---------------- 输出 ---------------- */

for (const note of notes) console.log(`· ${note}`);

if (problems.length) {
    console.error(`\n✗ 文档门禁未通过（${problems.length} 条）：`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('\n提示：文档里请用占位符描述本机路径，例如 <酒馆目录>、<本仓库目录>、$St、%SILLYTAVERN%。');
    process.exit(1);
}

console.log(`✓ 文档门禁通过（版本 ${version}，检查 ${DOC_FILES.length} 个文档）`);
