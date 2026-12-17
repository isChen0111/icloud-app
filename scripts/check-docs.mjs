#!/usr/bin/env node
/**
 * 文档一致性校验（零依赖，Node >= 20）：
 *  1. 活文档的相对 Markdown 链接必须指向存在的文件；
 *  2. 核心入口文档遵守行数上限（防再次膨胀）；
 *  3. server/src 中 process.env.* 变量必须出现在配置参考与 .env.example；
 *     配置参考表中的变量必须是代码使用的或安装期变量（防手工表过期）；
 *  4. server/src/routes 声明的每个接口路径必须出现在 API 参考。
 *
 * 归档目录 docs/archive/ 只读历史，不参与检查。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const rel = (p) => path.relative(root, p).split(path.sep).join('/');

function walk(dir, filter, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, filter, out);
    else if (filter(full)) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------- 1. 活动 Markdown 清单
const mdFiles = [
  path.join(root, 'README.md'),
  path.join(root, 'AGENTS.md'),
  ...walk(path.join(root, 'docs'), (p) => {
    const r = rel(p);
    return (
      p.endsWith('.md') &&
      !r.startsWith('docs/archive/') &&
      !r.startsWith('docs/架构/.vitepress/')
    );
  }),
].filter((p) => fs.existsSync(p));

// ---------------------------------------------------------------- 2. 链接校验
for (const file of mdFiles) {
  const text = fs.readFileSync(file, 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of text.matchAll(linkRe)) {
    let target = match[1].trim();
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
    target = target.split(/\s+/)[0];
    if (!target || target.startsWith('#') || target.startsWith('//')) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    target = target.split('#')[0].split('?')[0];
    if (!target) continue;
    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      // 保留原样
    }
    const resolved = path.resolve(path.dirname(file), decoded);
    if (!fs.existsSync(resolved)) {
      errors.push(`${rel(file)}: 相对链接不存在 -> ${target}`);
    }
  }
  // 反引号里的 docs/...md|html 引用也必须是活文件（防止文档归档后留下死引用）
  for (const m of text.matchAll(/`(docs\/[^`\s]+\.(?:md|html))`/g)) {
    const target = m[1];
    if (!fs.existsSync(path.join(root, target))) {
      errors.push(`${rel(file)}: 引用的文档不存在 -> ${target}`);
    }
  }
}

// ---------------------------------------------------------------- 3. 行数上限
const lineLimits = new Map([
  ['README.md', 180],
  ['AGENTS.md', 80],
  ['docs/CONTEXT-项目上下文快照.md', 150],
]);
for (const file of mdFiles) {
  const r = rel(file);
  if (r.startsWith('docs/架构/') && r !== 'docs/架构/.vitepress/config.mts') {
    lineLimits.set(r, 300);
  }
}
for (const [r, limit] of lineLimits) {
  const full = path.join(root, r);
  if (!fs.existsSync(full)) {
    errors.push(`${r}: 文件不存在（行数上限检查）`);
    continue;
  }
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/).length;
  if (lines > limit) errors.push(`${r}: ${lines} 行，超过上限 ${limit} 行`);
}

// ---------------------------------------------------------------- 4. 环境变量一致性
const serverSrc = path.join(root, 'server/src');
const runtimeEnv = new Set();
for (const file of walk(serverSrc, (p) => p.endsWith('.ts') && !p.endsWith('.test.ts'))) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) runtimeEnv.add(m[1]);
  for (const m of text.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) runtimeEnv.add(m[1]);
}
// 启动包装器在 spawn 子进程前读取/注入的环境变量同样属于运行时配置
const runWrapper = path.join(root, 'server/scripts/run.mjs');
if (fs.existsSync(runWrapper)) {
  const text = fs.readFileSync(runWrapper, 'utf8');
  for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) runtimeEnv.add(m[1]);
  for (const m of text.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) runtimeEnv.add(m[1]);
}
runtimeEnv.delete('NODE_TEST_CONTEXT'); // node:test 内部变量，不对外配置

const envDocPath = path.join(root, 'docs/参考/配置与环境变量.md');
const documentedEnv = new Set();
if (fs.existsSync(envDocPath)) {
  for (const line of fs.readFileSync(envDocPath, 'utf8').split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const firstCell = line.split('|')[1] ?? '';
    for (const m of firstCell.matchAll(/`([A-Z][A-Z0-9_]+)`/g)) documentedEnv.add(m[1]);
  }
}
const installTimeEnv = new Set(['FFMPEG_FULL_URL', 'ICLOUDPD_URL']);
for (const name of [...runtimeEnv].sort()) {
  if (!documentedEnv.has(name)) {
    errors.push(`docs/参考/配置与环境变量.md: 缺少代码使用的变量 ${name}`);
  }
}
for (const name of [...documentedEnv].sort()) {
  if (!runtimeEnv.has(name) && !installTimeEnv.has(name)) {
    errors.push(`docs/参考/配置与环境变量.md: 表中的变量 ${name} 在代码中未使用`);
  }
}

const envExamplePath = path.join(root, 'server/.env.example');
const exampleEnv = new Set();
if (fs.existsSync(envExamplePath)) {
  const text = fs.readFileSync(envExamplePath, 'utf8');
  for (const m of text.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)\s*=/gm)) exampleEnv.add(m[1]);
  for (const name of [...runtimeEnv].sort()) {
    if (!exampleEnv.has(name)) errors.push(`server/.env.example: 缺少运行时变量 ${name}`);
  }
} else {
  errors.push('server/.env.example: 文件不存在');
}

// ---------------------------------------------------------------- 5. 路由与 API 参考一致性
const routesDir = path.join(root, 'server/src/routes');
const routeSet = new Set();
const routePaths = new Set();
for (const file of walk(routesDir, (p) => p.endsWith('.ts') && !p.endsWith('.test.ts'))) {
  const text = fs.readFileSync(file, 'utf8');
  const re = /\b(?:app|typed|server)\.(get|post|patch|delete|put)\s*\(\s*['"`]([^'"`]+)['"`]/g;
  for (const m of text.matchAll(re)) {
    routeSet.add(`${m[1].toUpperCase()} ${m[2]}`);
    routePaths.add(m[2]);
  }
}
const apiDocPath = path.join(root, 'docs/参考/API.md');
if (!fs.existsSync(apiDocPath)) {
  errors.push('docs/参考/API.md: 文件不存在');
} else {
  const apiText = fs.readFileSync(apiDocPath, 'utf8');
  for (const route of [...routeSet].sort()) {
    const p = route.split(' ')[1];
    if (!apiText.includes(p)) errors.push(`docs/参考/API.md: 缺少路由 ${route}`);
  }
}
if (routeSet.size === 0) errors.push('server/src/routes: 未解析到任何路由声明');

// ---------------------------------------------------------------- 输出
if (errors.length > 0) {
  console.error(`文档校验失败（${errors.length} 项）：`);
  for (const e of errors) console.error(`- ${e}`);
  process.exit(1);
}
console.log(
  `文档校验通过：活动文档 ${mdFiles.length} 篇、环境变量 ${runtimeEnv.size} 个、路由 ${routeSet.size} 条`,
);