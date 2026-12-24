#!/usr/bin/env node
/**
 * link-agents.mjs 的回归矩阵。
 *
 * 铁律：所有 fixture 建在 os.tmpdir() 下，通过 AGENT_ASSET_HOME / AGENT_ASSET_REPO
 * 把脚本指过去。**绝不触碰真实 home** 的 5 个提示词入口（那是本机正在使用的全局提示词，
 * 且当前还是 5 个硬链接）。跑完自删。
 *
 * 用法：node scripts/test-link-agents.mjs
 * 退出码：0 全部通过；1 有用例失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, 'link-agents.mjs');
const WIN = process.platform === 'win32';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'link-agents-test-'));
const REAL_HOME = path.resolve(os.homedir());

// 真实 home 里这 5 个入口的「只读指纹」，跑完比对，证明测试没碰过真身。
const REAL_ENTRIES = [
  '.agents/AGENTS.md',
  '.codex/AGENTS.md',
  '.dsh/AGENTS.md',
  '.zcode/AGENTS.md',
  '.claude/CLAUDE.md'
];

function fingerprint(abs) {
  try {
    const st = fs.lstatSync(abs);
    let target = null;
    if (st.isSymbolicLink()) target = fs.readlinkSync(abs);
    return {ino: Number(st.ino), nlink: Number(st.nlink), size: Number(st.size), mtimeMs: st.mtimeMs, target};
  } catch {
    return null;
  }
}
const realBefore = Object.fromEntries(REAL_ENTRIES.map(r => [r, fingerprint(path.join(REAL_HOME, r))]));

const results = [];
function check(name, cond, detail = '', skip = false) {
  if (skip) {
    results.push({name, ok: true, skipped: true, detail});
    process.stdout.write(`SKIP  ${name}（本机不支持创建符号链接，该形态无法构造）\n`);
    return;
  }
  results.push({name, ok: !!cond, detail});
  const mark = cond ? 'PASS' : 'FAIL';
  process.stdout.write(`${mark}  ${name}${cond ? '' : `\n        ${detail}`}\n`);
}

/** 跑脚本。绝不接管道：直接取 spawn 的 status，避免拿到 shell 管道末端的退出码。 */
function run(args, {home, repo, extraEnv} = {}) {
  const env = {...process.env};
  delete env.AGENT_TOOL_PATHS;
  if (home) env.AGENT_ASSET_HOME = home;
  if (repo) env.AGENT_ASSET_REPO = repo;
  else if (repo === null) delete env.AGENT_ASSET_REPO;
  Object.assign(env, extraEnv || {});
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {encoding: 'utf8', env});
  return {code: r.status, out: r.stdout || '', err: r.stderr || ''};
}

function json(r) {
  try {
    return JSON.parse(r.out);
  } catch (e) {
    throw new Error(`stdout 不是合法 JSON：${e.message}\n--- stdout ---\n${r.out}\n--- stderr ---\n${r.err}`);
  }
}

const lstat = p => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};
const isLinkTo = (at, target) => {
  const st = lstat(at);
  if (!st) return false;
  if (st.isSymbolicLink()) {
    try {
      return fs.realpathSync(at) === fs.realpathSync(target);
    } catch {
      return false;
    }
  }
  // 硬链接形态：Windows 无开发者模式下建不了符号链接，入口实际是指向真源的硬链接。
  // 判定依据是「与真源同一 inode」——同 file id + 同卷，等价于同一份数据。
  if (st.isFile()) {
    try {
      const src = fs.lstatSync(target);
      return Number(st.ino) === Number(src.ino) && Number(st.dev) === Number(src.dev);
    } catch {
      return false;
    }
  }
  return false;
};
const bakFiles = dir => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.includes('.bak-')) : []);

/** 本机能否创建符号链接：Windows 未开开发者模式且非管理员时为否。 */
const canSymlink = (() => {
  const probe = fs.mkdtempSync(path.join(tmpRoot, 'probe-'));
  const target = path.join(probe, 't');
  const link = path.join(probe, 'l');
  try {
    fs.writeFileSync(target, 'x');
    fs.symlinkSync(target, link);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probe, {recursive: true, force: true});
  }
})();

/**
 * 造链接的 fixture 辅助。
 * 文件形态在无符号链接权限时退回硬链接；目录形态不依赖 symlink 权限：
 * Windows 用 'junction'（普通用户即可创建），其它平台用 'dir' 符号链接。
 */
function makeLink(target, at, {dir = false} = {}) {
  if (dir) {
    if (WIN) fs.symlinkSync(target, at, 'junction');
    else fs.symlinkSync(target, at, 'dir');
    return 'dirlink';
  }
  if (canSymlink) {
    fs.symlinkSync(target, at);
    return 'symlink';
  }
  fs.linkSync(target, at);
  return 'hardlink';
}

/** 目录链接是否指向 target（不要求 target 已存在，只看链接本身记录的目标）。 */
const isDirLinkTo = (at, target) => {
  const st = lstat(at);
  if (!st || !st.isSymbolicLink()) return false;
  try {
    const got = path.resolve(fs.readlinkSync(at));
    const want = path.resolve(target);
    return WIN ? got.toLowerCase() === want.toLowerCase() : got === want;
  } catch {
    return false;
  }
};

/** Windows 重解析点 tag：0xa0000003 = junction（mount point），读不到返回 null。 */
function reparseTag(p) {
  if (!WIN) return null;
  const r = spawnSync('fsutil', ['reparsepoint', 'query', p], {encoding: 'utf8'});
  const m = r.status === 0 ? /0x[0-9a-f]{8}/i.exec(r.stdout || '') : null;
  return m ? m[0].toLowerCase() : null;
}

/**
 * 造一个隔离环境。
 * entries: {'.agents/AGENTS.md': 'regular'|'hardlink'|'symlink-source'|'symlink-other'|'missing'|'directory', ...}
 *
 * 符号链接类 case 需要本机具备创建符号链接的权限；无权限时用硬链接代指「已指向真源」，
 * 使 case 仍可执行，但依赖 symlink 语义的断言会标记为 SKIP。
 */
function makeEnv(spec = {}) {
  const root = fs.mkdtempSync(path.join(tmpRoot, 'case-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const source = path.join(repo, 'AGENTS.md');
  fs.mkdirSync(repo, {recursive: true});
  if (spec.source !== 'missing' && spec.source !== 'empty') {
    fs.writeFileSync(source, spec.sourceText || '# 共享规则\n\n真源正文。\n');
  } else if (spec.source === 'empty') {
    fs.writeFileSync(source, '');
  }
  const otherTarget = path.join(root, 'other.md');
  fs.writeFileSync(otherTarget, '旧真源副本\n');

  const entries = spec.entries || {};
  for (const [rel, kind] of Object.entries(entries)) {
    const p = path.join(home, rel);
    fs.mkdirSync(path.dirname(p), {recursive: true});
    if (kind === 'regular') fs.writeFileSync(p, `实体入口内容 ${rel}\n`);
    else if (kind === 'regular-same') fs.copyFileSync(source, p);
    else if (kind === 'hardlink') fs.copyFileSync(source, p);
    else if (kind === 'symlink-source') makeLink(source, p);
    else if (kind === 'symlink-other') makeLink(otherTarget, p);
    else if (kind === 'symlink-dangling') {
      // 悬空链接无法用硬链接等价表达（硬链接必须有目标），无权限时跳过该条目。
      if (canSymlink) fs.symlinkSync(path.join(root, 'gone.md'), p);
    }
    else if (kind === 'directory') fs.mkdirSync(p, {recursive: true});
    else if (kind === 'missing-dir') {
      /* 父目录都不建 */
    }
  }
  // ~/.agents/skills 是目录链接条目（指向容器）。默认预置成已就绪，
  // 让各用例只关心自己真正要测的 AGENTS.md 入口，不被这条恒定动作干扰。
  // 需要测这条本身的用例传 spec.skillsLink = 'missing' | 'wrong' 自行覆盖。
  if (spec.skillsLink === 'ready' || spec.skillsLink === 'wrong') {
    const container = path.join(home, '.codex', 'skills');
    const linkAt = path.join(home, '.agents', 'skills');
    fs.mkdirSync(container, {recursive: true});
    fs.mkdirSync(path.dirname(linkAt), {recursive: true});
    if (spec.skillsLink === 'wrong') {
      const other = path.join(root, 'other-skills');
      fs.mkdirSync(other, {recursive: true});
      makeLink(other, linkAt, {dir: true});
    } else {
      makeLink(container, linkAt, {dir: true});
    }
  }

  return {root, home, repo, source};
}

/** 让硬链接组真的存在（不同 home 目录下的多个入口指向同一 inode）。 */
function makeHardlinkGroup(env, spec) {
  const anchor = path.join(env.home, Object.keys(spec)[0]);
  fs.mkdirSync(path.dirname(anchor), {recursive: true});
  fs.writeFileSync(anchor, '硬链接组共享内容\n');
  for (const rel of Object.keys(spec).slice(1)) {
    const p = path.join(env.home, rel);
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.linkSync(anchor, p);
  }
}

// ================================================================ 用例

// 0) --help / 参数错误
{
  const r = run(['--help']);
  check('C00 --help 退出码 0 且打印用法', r.code === 0 && r.out.includes('用法：'), `code=${r.code}`);
  const bad = run(['status', '--nope']);
  check('C01 未知参数 exit 1 且给出提示', bad.code === 1 && /未知参数/.test(bad.err), `code=${bad.code} err=${bad.err}`);
  const badFlagJson = run(['status', '--nope', '--json']);
  check('C02 未知参数 + --json 仍输出合法 JSON', badFlagJson.code === 1 && json(badFlagJson).ok === false, badFlagJson.out);
}

// 1) 真源缺失 / 为空 -> exit 1
{
  const env = makeEnv({source: 'missing', entries: {'.agents/AGENTS.md': 'regular'}});
  const r = run(['status'], {home: env.home, repo: env.repo});
  check('C10 真源缺失 -> exit 1', r.code === 1 && /真源不存在/.test(r.err), `code=${r.code} err=${r.err.slice(0, 200)}`);
}
{
  const env = makeEnv({source: 'empty', entries: {'.agents/AGENTS.md': 'regular'}});
  const r = run(['apply'], {home: env.home, repo: env.repo});
  check('C11 真源为空文件 -> exit 1（apply 不执行）', r.code === 1 && /空文件/.test(r.err), `code=${r.code} err=${r.err.slice(0, 200)}`);
  const st = lstat(path.join(env.home, '.agents/AGENTS.md'));
  check('C12 真源为空时 apply 未改动入口', st && st.isFile() && st.nlink === 1, JSON.stringify(st && {nlink: st.nlink}));
}

// 2) 仓库路径解析
{
  const env = makeEnv({entries: {}});
  const r = run(['status'], {home: env.home, repo: null});
  check('C20 无 AGENT_ASSET_REPO 且无配置 -> exit 1 且提示两种配置方式', r.code === 1 && /AGENT_ASSET_REPO/.test(r.err) && /local\.json/.test(r.err), `code=${r.code} err=${r.err.slice(0, 200)}`);
}
{
  const env = makeEnv({entries: {}});
  fs.mkdirSync(path.join(env.home, '.agents', 'config'), {recursive: true});
  fs.writeFileSync(path.join(env.home, '.agents', 'config', 'local.json'), JSON.stringify({paths: {'asset-repo': env.repo}}));
  const r = run(['status'], {home: env.home, repo: null});
  const d = json(run(['status', '--json'], {home: env.home, repo: null}));
  check('C21 配置 paths.asset-repo 可解析仓库且标来源 config', r.code === 0 && d.repo === env.repo && d.repoSource === 'config', `code=${r.code} repo=${d.repo} src=${d.repoSource}`);
}

// 3) 实体文件 -> 替换为符号链接并备份
{
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'regular'}, skillsLink: 'ready'});
  const r = run(['apply'], {home: env.home, repo: env.repo});
  const entry = path.join(env.home, '.agents/AGENTS.md');
  const baks = bakFiles(path.join(env.home, '.agents'));
  check('C30 实体文件被替换为指向真源的符号链接', r.code === 0 && isLinkTo(entry, env.source), `code=${r.code} stderr=${r.err.slice(0, 200)}`);
  check('C31 实体文件被备份为 <入口>.bak-YYYYMMDD', baks.length === 1 && /^AGENTS\.md\.bak-\d{8}$/.test(baks[0]), `baks=${baks.join(',')}`);
  check('C32 备份内容 == 原实体内容', baks.length === 1 && fs.readFileSync(path.join(env.home, '.agents', baks[0]), 'utf8').includes('实体入口内容'), '备份内容不符');
  check('C33 报告说明动作数 2（本用例的 .agents 替换 + .codex 新建）', /实际动作数：2，失败：0/.test(r.out), r.out.slice(-200));
}

// 4) 实体内容与真源一致 -> 跳过备份，只报告「内容一致直接替换」
{
  const env = makeEnv({entries: {'.codex/AGENTS.md': 'regular-same'}});
  const r = run(['apply'], {home: env.home, repo: env.repo});
  const baks = bakFiles(path.join(env.home, '.codex'));
  check('C40 内容与真源一致时不做备份', r.code === 0 && baks.length === 0, `baks=${baks.join(',')}`);
  check('C41 报告注明「内容与真源一致，直接替换」', /内容与真源一致，直接替换/.test(r.out), r.out.slice(0, 400));
  check('C42 该入口已变成指向真源的符号链接', isLinkTo(path.join(env.home, '.codex/AGENTS.md'), env.source), '');
}

// 5) 硬链接组（nlink>1）-> 替换并断开组
{
  const spec = {'.dsh/AGENTS.md': 'hardlink', '.claude/CLAUDE.md': 'hardlink'};
  const env = makeEnv({entries: {}});
  makeHardlinkGroup(env, spec);
  const a = path.join(env.home, '.dsh/AGENTS.md');
  const b = path.join(env.home, '.claude/CLAUDE.md');
  const before = lstat(a);
  const d = json(run(['status', '--json'], {home: env.home, repo: env.repo}));
  const rows = Object.fromEntries(d.entries.filter(e => e.tool !== 'agents' && e.tool !== 'codex' && e.tool !== 'zcode').map(e => [e.rel, e]));
  check('C50 status 把 nlink>1 的实体识别为 hardlink', rows['.dsh/AGENTS.md'] && rows['.dsh/AGENTS.md'].form === 'hardlink' && rows['.dsh/AGENTS.md'].nlink === 2, JSON.stringify(rows['.dsh/AGENTS.md']));
  check('C51 硬链接组两成员 inode 相同', before && lstat(b) && lstat(b).ino === before.ino, `a=${before && before.ino} b=${lstat(b) && lstat(b).ino}`);
  const r = run(['apply'], {home: env.home, repo: env.repo});
  check('C52 硬链接组被替换为指向真源的链接', r.code === 0 && isLinkTo(a, env.source) && isLinkTo(b, env.source), `code=${r.code} ${r.err.slice(0, 200)}`);
  const after = lstat(a);
  // 替换后的形态随平台而定：Windows 用硬链接（与真源共 inode、nlink 随入口数增长），
  // Unix 用符号链接（nlink 为 1）。两种形态的共同要求只有两条：
  // ① 与原硬链接组断开（不再与组内旧 inode 相同）；② 指向真源。
  //
  // ② 必须复用 isLinkTo：符号链接的 inode 永远不等于真源，只比 inode 会把 Unix 上
  // 「已经正确指向真源」判成失败（本机 macOS 2026-11-30 实测如此）。C52 用的就是 isLinkTo。
  const leftGroup = after && Number(after.ino) !== Number(before && before.ino);
  const toSource = isLinkTo(a, env.source);
  // 失败时把两种形态都摊开：符号链接看 realpath，硬链接看 inode，别只打一边害得下次排错又猜
  const srcStat = fs.statSync(env.source);
  check('C53 替换后与原硬链接组断开并指向真源', !!leftGroup && !!toSource,
    JSON.stringify({nlink: after && after.nlink, symlink: after && after.isSymbolicLink(), ino: after && Number(after.ino), oldIno: before && Number(before.ino), srcIno: Number(srcStat.ino), resolved: after && fs.realpathSync(a)}));
  // 硬链接组的真实情形（本机就是 5 个入口同 inode）：第一个成员被替换后，
  // 其余成员仍是 nlink>1 的实体；它们的内容此时是「组」的遗存内容，不会自动等于真源。
  // 所以「内容一致不备份」只在内容确实与真源逐字节相同时成立——下面用 regular-same 用例验证（C40/C41）。
  check('C54 硬链接组逐成员处理：每个被替换的实体都留下备份', bakFiles(path.join(env.home, '.dsh')).length === 1, `baks=${bakFiles(path.join(env.home, '.dsh')).join(',')}`);
}

// 6) 硬链接组内容与真源不一致 -> 必须备份
{
  const spec = {'.dsh/AGENTS.md': 'hardlink', '.zcode/AGENTS.md': 'hardlink'};
  const env = makeEnv({entries: {}});
  makeHardlinkGroup(env, spec);
  const r = run(['apply'], {home: env.home, repo: env.repo});
  const baks = bakFiles(path.join(env.home, '.dsh'));
  check('C60 硬链接组内容与真源不一致时先备份', r.code === 0 && baks.length === 1, `code=${r.code} baks=${baks.join(',')}`);
  check('C61 备份保留了硬链接组原内容', baks.length === 1 && fs.readFileSync(path.join(env.home, '.dsh', baks[0]), 'utf8').includes('硬链接组共享内容'), '');
}

// 7) 幂等
{
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'regular', '.codex/AGENTS.md': 'regular'}, skillsLink: 'ready'});
  const first = run(['apply'], {home: env.home, repo: env.repo});
  const snap = ['.agents/AGENTS.md', '.codex/AGENTS.md'].map(r => fs.lstatSync(path.join(env.home, r)).ino);
  const second = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d2 = json(second);
  const snap2 = ['.agents/AGENTS.md', '.codex/AGENTS.md'].map(r => fs.lstatSync(path.join(env.home, r)).ino);
  check('C70 第二次 apply 动作数为 0（幂等）', first.code === 0 && second.code === 0 && d2.actualActions === 0, `first=${first.code} second=${second.code} actual=${d2.actualActions}`);
  check('C71 第二次 apply 不重建 inode（未改动文件系统）', JSON.stringify(snap) === JSON.stringify(snap2), `${snap} vs ${snap2}`);
  const d3 = json(run(['status', '--json'], {home: env.home, repo: env.repo}));
  check('C72 status 报告全部已就绪', d3.ok === true && d3.ready === 2 && d3.toReplace === 0, `ready=${d3.ready} toReplace=${d3.toReplace}`);
}

// 8) 已是正确符号链接 -> 已就绪、不动
{
  // .agents 入口一并预置为正确链接：本用例验证「已正确的不重建」，空出来的核心入口
  // 会在首次 apply 时按需创建 .agents 父目录（那是另一个用例 C180+ 的事）。
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'symlink-source', '.codex/AGENTS.md': 'symlink-source'}});
  const before = fs.lstatSync(path.join(env.home, '.codex/AGENTS.md')).ino;
  const r = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d = json(r);
  const after = fs.lstatSync(path.join(env.home, '.codex/AGENTS.md')).ino;
  check('C80 已正确的符号链接判为已就绪、不重建', r.code === 0 && d.ready === 2 && d.actualActions === 0 && before === after, `ready=${d.ready} actions=${d.actualActions} ino ${before}->${after}`, !canSymlink);
}

// 9) 符号链接指向别处 / 悬空 -> 替换，不需要备份
{
  const env = makeEnv({entries: {'.codex/AGENTS.md': 'symlink-other', '.zcode/AGENTS.md': 'symlink-dangling', '.agents/AGENTS.md': 'symlink-dangling'}});
  const r = run(['apply'], {home: env.home, repo: env.repo});
  check('C90 指向别处 / 悬空的符号链接被替换为指向真源', r.code === 0 && isLinkTo(path.join(env.home, '.codex/AGENTS.md'), env.source) && isLinkTo(path.join(env.home, '.zcode/AGENTS.md'), env.source), `code=${r.code} ${r.err.slice(0, 200)}`, !canSymlink);
  check('C91 符号链接替换不做备份（原目标已知）', bakFiles(path.join(env.home, '.codex')).length === 0 && bakFiles(path.join(env.home, '.zcode')).length === 0, '', !canSymlink);
  const d = json(run(['status', '--json'], {home: env.home, repo: env.repo}));
  const row = d.entries.find(e => e.rel === '.codex/AGENTS.md');
  // 替换后的形态随平台与权限而定：Windows 上 link-agents 优先生成硬链接（避免符号链接权限门槛），
  // Unix 上生成符号链接。两种形态「指向真源」的表达不同——符号链接看 pointsToSource，
  // 硬链接看 sameContent（同 inode 即同内容，此时 realpath 返回自身路径，pointsToSource 恒为 false）。
  const pointsToSourceForm = row.form === 'symlink'
    ? row.pointsToSource === true
    : row.form === 'hardlink' && row.sameContent === true;
  check('C92 status 报告链接真实目标与「已指向真源」标记', pointsToSourceForm && !!row.resolved, JSON.stringify(row), !canSymlink);
}

// 10) 目录存在性差异 -> skipped，不算错误
{
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'regular', '.codex/AGENTS.md': 'regular'}, skillsLink: 'ready'});
  const r = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d = json(r);
  const skipped = d.entries.filter(e => e.action === 'skip');
  // 默认入口表 6 条：本用例只造了 .agents/.codex 两条，其余 4 条父目录都不存在 -> 全部 skip。
  // 计数硬编码会随入口表增删失效（曾因加入 opencode 可选入口从 3 变 4 而误报），这里改为按表算。
  // 减 2：这个用例里可处理的是 .agents/AGENTS.md 与 .codex/AGENTS.md，
  // 其余入口父目录都不存在，跳过。（.agents/skills 不再由本脚本管，它是总库本身）
  const expectedSkip = d.entries.length - 2;
  check('C100 父目录不存在的入口被 skipped 且不算错误', r.code === 0 && d.ok === true && skipped.length === expectedSkip, `code=${r.code} ok=${d.ok} skipped=${skipped.length} expected=${expectedSkip}`);
  check('C101 skipped 原因注明「目录不存在」', skipped.every(e => e.reason === '目录不存在'), JSON.stringify(skipped.map(s => s.reason)));
  const st = run(['status'], {home: env.home, repo: env.repo});
  check('C102 skipped 不影响 status 退出码（0）', st.code === 0, `code=${st.code}`);
}

// 11) 入口是目录 -> exit 1 且绝不删除 / 绝不改动其它入口
{
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'directory', '.codex/AGENTS.md': 'regular'}});
  const dir = path.join(env.home, '.agents/AGENTS.md');
  fs.writeFileSync(path.join(dir, 'inner.txt'), 'keep me\n');
  const r = run(['apply'], {home: env.home, repo: env.repo});
  const st = lstat(dir);
  const codexEntry = lstat(path.join(env.home, '.codex/AGENTS.md'));
  check('C110 入口是目录 -> exit 1', r.code === 1, `code=${r.code}`);
  check('C111 目录未被删除（仍是目录且内容完好）', st && st.isDirectory() && fs.readFileSync(path.join(dir, 'inner.txt'), 'utf8') === 'keep me\n', JSON.stringify(st && {dir: st.isDirectory()}));
  check('C112 有错误时其它入口也不被改动（不做半途修改）', codexEntry && codexEntry.isFile() && codexEntry.nlink === 1, JSON.stringify(codexEntry && {nlink: codexEntry.nlink}));
  const j = json(run(['status', '--json'], {home: env.home, repo: env.repo}));
  check('C113 status --json 对目录入口给出 ok=false 与 errors', j.ok === false && j.errors.length === 1 && /目录/.test(j.errors[0].reason), JSON.stringify(j.errors));
}

// 12) 备份重名加序号，绝不覆盖
{
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'regular'}, skillsLink: 'ready'});
  const dir = path.join(env.home, '.agents');
  const today = new Date();
  const p = n => String(n).padStart(2, '0');
  const stamp = `${today.getFullYear()}${p(today.getMonth() + 1)}${p(today.getDate())}`;
  const preExisting = path.join(dir, `AGENTS.md.bak-${stamp}`);
  fs.writeFileSync(preExisting, '已有的备份，不许覆盖\n');
  const r = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d = json(r);
  const baks = bakFiles(dir).sort();
  check('C120 备份重名时加序号而不是覆盖', baks.length === 2 && baks.includes(`AGENTS.md.bak-${stamp}`) && baks.includes(`AGENTS.md.bak-${stamp}-2`), `baks=${baks.join(',')}`);
  check('C121 已有备份内容原封不动', fs.readFileSync(preExisting, 'utf8') === '已有的备份，不许覆盖\n', '');
  check('C122 新备份内容 == 入口原内容', fs.readFileSync(path.join(dir, `AGENTS.md.bak-${stamp}-2`), 'utf8').includes('实体入口内容'), '');
  check('C123 JSON 报告里带出实际备份路径', d.actions.length >= 1 && /bak-\d{8}-2$/.test(d.actions[0].backup || ''), JSON.stringify(d.actions[0] && d.actions[0].backup));
}

// 13) --dry-run 不写盘
{
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'regular'}, skillsLink: 'ready'});
  const entry = path.join(env.home, '.agents/AGENTS.md');
  const ino = fs.lstatSync(entry).ino;
  const r = run(['apply', '--dry-run'], {home: env.home, repo: env.repo});
  const st = lstat(entry);
  check('C130 --dry-run 报告了将执行的动作', r.code === 0 && /dry-run/.test(r.out) && /实际动作数：[1-9]/.test(r.out), `code=${r.code}`);
  check('C131 --dry-run 未修改文件系统（inode 与形态不变、无备份）', st.isFile() && st.ino === ino && bakFiles(path.join(env.home, '.agents')).length === 0, JSON.stringify({ino: st.ino, prev: ino}));
}

// 14) 入口表配置覆盖（含 Windows 平台变体）
{
  const env = makeEnv({entries: {'.codex/AGENTS.md': 'regular', '.codex/AGENTS.windows.md': 'regular'}});
  fs.mkdirSync(path.join(env.home, '.agents', 'config'), {recursive: true});
  fs.writeFileSync(
    path.join(env.home, '.agents', 'config', 'local.json'),
    JSON.stringify({
      paths: {
        'asset-repo': env.repo,
        'agents-md-entries': [
          {rel: '.codex/AGENTS.md', tool: 'codex'},
          {rel: '.codex/AGENTS.windows.md', tool: 'codex-windows', required: false}
        ]
      }
    })
  );
  const d = json(run(['status', '--json'], {home: env.home, repo: null}));
  check('C140 paths.agents-md-entries 覆盖默认入口表', d.entries.length === 2 && d.entriesSource === 'config', `n=${d.entries.length} src=${d.entriesSource}`);
  check('C141 配置的 Windows 平台变体入口被纳入处理', d.entries.some(e => e.rel === '.codex/AGENTS.windows.md'), JSON.stringify(d.entries.map(e => e.rel)));
  const r = run(['apply'], {home: env.home, repo: null});
  check('C142 两个入口都被建成指向真源的符号链接', r.code === 0 && isLinkTo(path.join(env.home, '.codex/AGENTS.md'), env.source) && isLinkTo(path.join(env.home, '.codex/AGENTS.windows.md'), env.source), `code=${r.code} ${r.err.slice(0, 300)}`);
  const badCfg = makeEnv({entries: {}});
  fs.mkdirSync(path.join(badCfg.home, '.agents', 'config'), {recursive: true});
  fs.writeFileSync(path.join(badCfg.home, '.agents', 'config', 'local.json'), JSON.stringify({paths: {'asset-repo': badCfg.repo, 'agents-md-entries': []}}));
  const bad = run(['status'], {home: badCfg.home, repo: null});
  check('C143 空入口表配置 -> exit 1 而不是静默无操作', bad.code === 1 && /非空数组/.test(bad.err), `code=${bad.code} err=${bad.err.slice(0, 200)}`);
}

// 14b) 可选入口：文件存在就纳入，文件不存在则跳过且不算错误
{
  // 不存在：可选入口所在父目录在、文件不在 -> 跳过，ok 仍为 true
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'regular', '.codex/AGENTS.md': 'regular'}});
  fs.mkdirSync(path.join(env.home, '.config', 'opencode'), {recursive: true});
  const d = json(run(['status', '--json'], {home: env.home, repo: env.repo}));
  const row = d.entries.find(e => e.rel === '.config/opencode/AGENTS.md');
  check('C150 可选入口文件不存在时被跳过且不算错误', !!row && row.action === 'skip' && /可选入口/.test(row.reason) && d.ok === true, JSON.stringify(row));

  // 存在：可选入口被建链，硬链接组不再孤立
  const env2 = makeEnv({entries: {'.agents/AGENTS.md': 'regular'}});
  const oc = path.join(env2.home, '.config', 'opencode');
  fs.mkdirSync(oc, {recursive: true});
  fs.writeFileSync(path.join(oc, 'AGENTS.md'), fs.readFileSync(env2.source));
  const r = run(['apply', '--json'], {home: env2.home, repo: env2.repo});
  const d2 = json(r);
  const row2 = d2.entries.find(e => e.rel === '.config/opencode/AGENTS.md');
  check('C151 存在的可选入口被建成指向真源的符号链接', r.code === 0 && isLinkTo(path.join(oc, 'AGENTS.md'), env2.source), `code=${r.code} row=${JSON.stringify(row2)}`);
}

// 15) 只处理入口表：home 里的其它文件不受影响
{
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'regular'}});
  fs.writeFileSync(path.join(env.home, '.agents', 'AGENTS.local'), 'local marker\n');
  const untracked = path.join(env.home, '.codex', 'unrelated.md');
  fs.mkdirSync(path.dirname(untracked), {recursive: true});
  fs.writeFileSync(untracked, 'not mine\n');
  const r = run(['apply'], {home: env.home, repo: env.repo});
  check('C150 入口表外的文件不被扫描/改动', r.code === 0 && fs.existsSync(path.join(env.home, '.agents', 'AGENTS.local')) && fs.readFileSync(untracked, 'utf8') === 'not mine\n', '');
}

// 16) status 只读：跑完整个 fixture 的 mtime/内容快照不变
{
  const env = makeEnv({entries: {'.agents/AGENTS.md': 'regular', '.codex/AGENTS.md': 'hardlink', '.claude/CLAUDE.md': 'hardlink'}});
  const snapshot = () =>
    JSON.stringify(
      fs.readdirSync(env.home).sort().map(top => {
        const dir = path.join(env.home, top);
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [top, null];
        return [top, fs.readdirSync(dir).sort().map(n => {
          const st = fs.lstatSync(path.join(dir, n));
          return [n, st.ino, st.nlink, st.isSymbolicLink() ? fs.readlinkSync(path.join(dir, n)) : st.size];
        })];
      })
    );
  const before = snapshot();
  const r = run(['status', '--json'], {home: env.home, repo: env.repo});
  check('C160 status 是只读的（fixture 快照不变）', r.code === 0 && snapshot() === before, '');
  const d = json(r);
  check('C161 status --json 报告 inode 与 nlink（用于识别硬链接组）', d.entries.every(e => e.inode === null || typeof e.inode === 'number') && d.entries.filter(e => e.form === 'hardlink').every(e => e.nlink > 1), JSON.stringify(d.entries.map(e => [e.rel, e.form, e.inode, e.nlink])));
}

// 17) 全新空 home：核心 ~/.agents/AGENTS.md 首轮即建，只按需创建 .agents 父目录
{
  const env = makeEnv({entries: {}});
  const coreDir = path.join(env.home, '.agents');
  const coreEntry = path.join(coreDir, 'AGENTS.md');
  check('C179 fixture 是真正空 home（连 home 目录都不存在）', !fs.existsSync(env.home), env.home);

  const dry = run(['apply', '--dry-run', '--json'], {home: env.home, repo: env.repo});
  const dd = json(dry);
  const dryRow = dd.entries.find(e => e.rel === '.agents/AGENTS.md');
  check('C180 --dry-run 规划新建核心入口，但不创建 .agents 目录与入口', dry.code === 0 && dryRow && dryRow.action === 'create' && dryRow.createParent === true && dd.actualActions >= 1 && !fs.existsSync(coreDir) && !fs.existsSync(coreEntry), `code=${dry.code} row=${JSON.stringify(dryRow)} exists=${fs.existsSync(coreDir)}`);
  const st = run(['status', '--json'], {home: env.home, repo: env.repo});
  check('C181 status 只读：不创建 .agents 目录', st.code === 0 && !fs.existsSync(coreDir), `code=${st.code}`);

  const r = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d = json(r);
  const row = d.entries.find(e => e.rel === '.agents/AGENTS.md');
  check('C182 空 home 首次 apply 即创建 .agents/AGENTS.md 并指向真源', r.code === 0 && row && row.action === 'create' && fs.existsSync(coreEntry) && isLinkTo(coreEntry, env.source), `code=${r.code} row=${JSON.stringify(row)}`);
  check('C183 只创建了 .agents 父目录，里面只有核心入口', fs.existsSync(coreDir) && fs.statSync(coreDir).isDirectory() && fs.readdirSync(coreDir).join(',') === 'AGENTS.md', fs.existsSync(coreDir) ? fs.readdirSync(coreDir).join(',') : 'missing');
  const otherDirs = ['.codex', '.dsh', '.zcode', '.claude', '.config'];
  const otherRows = d.entries.filter(e => e.rel !== '.agents/AGENTS.md');
  check('C184 其它工具父目录缺失时跳过且绝不代建目录', otherDirs.every(x => !fs.existsSync(path.join(env.home, x))) && otherRows.every(e => e.action === 'skip' && !e.createParent), `dirs=${otherDirs.filter(x => fs.existsSync(path.join(env.home, x))).join(',')} rows=${JSON.stringify(otherRows.map(e => [e.rel, e.action, e.createParent]))}`);
  const r2 = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d2 = json(r2);
  check('C185 同一 home 第二次 apply 为 0 动作（幂等）', r2.code === 0 && d2.actualActions === 0 && d2.failures.length === 0, `code=${r2.code} actual=${d2.actualActions}`);
}

// 18) 目录链接：容器尚不存在时创建（首次 apply / 幂等 / 就绪）
{
  const env = makeEnv({entries: {}});
  for (const rel of ['.claude', '.zcode']) fs.mkdirSync(path.join(env.home, rel), {recursive: true});
  const container = path.join(env.home, '.agents', 'skills');
  const links = [path.join(env.home, '.claude', 'skills'), path.join(env.home, '.zcode', 'skills')];
  check('C190 fixture：.claude/.zcode 父目录存在而容器缺失', !fs.existsSync(container) && links.every(l => fs.statSync(path.dirname(l)).isDirectory()), `containerExists=${fs.existsSync(container)}`);

  const r = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d = json(r);
  const rows = Object.fromEntries(d.entries.filter(e => e.rel === '.claude/skills' || e.rel === '.zcode/skills').map(e => [e.rel, e]));
  check('C191 容器缺失时 apply 退出码 0，.claude/skills 与 .zcode/skills 均被创建为指向容器的目录链接',
    r.code === 0 && d.failures.length === 0 && rows['.claude/skills'] && rows['.zcode/skills'] && rows['.claude/skills'].action === 'create' && rows['.zcode/skills'].action === 'create' && rows['.claude/skills'].dirLink === true && rows['.zcode/skills'].dirLink === true && links.every(l => isDirLinkTo(l, container)),
    `code=${r.code} failures=${JSON.stringify(d.failures)} rows=${JSON.stringify(rows)}`);
  check('C192 目标容器目录尚不存在时也成功建目录链接（不被预检阻断）', !fs.existsSync(container) && links.every(l => lstat(l) && lstat(l).isSymbolicLink()), `containerExists=${fs.existsSync(container)} links=${JSON.stringify(links.map(l => lstat(l) && {symlink: lstat(l).isSymbolicLink()}))}`);
  if (WIN) {
    check('C193 Windows 上创建的目录链接是 junction（重解析点 0xa0000003）', links.every(l => reparseTag(l) === '0xa0000003'), links.map(l => `${path.basename(path.dirname(l))}/skills=${reparseTag(l)}`).join(' '));
  } else {
    check('C193 非 Windows 上创建的目录链接是指向容器的目录符号链接', links.every(l => isDirLinkTo(l, container)), '');
  }

  const r2 = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d2 = json(r2);
  check('C194 第二次 apply 动作数为 0（目录链接幂等）', r2.code === 0 && d2.actualActions === 0 && d2.failures.length === 0 && links.every(l => isDirLinkTo(l, container)), `code=${r2.code} actual=${d2.actualActions} failures=${JSON.stringify(d2.failures)}`);

  const st = json(run(['status', '--json'], {home: env.home, repo: env.repo}));
  const sRows = st.entries.filter(e => e.rel === '.claude/skills' || e.rel === '.zcode/skills');
  check('C195 status 将两条目录链接判为已就绪（action=none、pointsToSource=true）',
    st.ok === true && sRows.length === 2 && sRows.every(e => e.action === 'none' && e.pointsToSource === true && e.dirLink === true && e.form === 'symlink'), JSON.stringify(sRows));
}

// 19) 目录链接：已存在但指向错误目标 -> 替换为指向配置的 paths.skills-container
{
  const env = makeEnv({entries: {}});
  const container = path.join(env.root, 'skills-container');
  const wrong = path.join(env.root, 'other-skills');
  fs.mkdirSync(wrong, {recursive: true});
  fs.writeFileSync(path.join(wrong, 'keep.txt'), '旧目标里的实体文件不能丢\n');
  fs.mkdirSync(path.join(env.home, '.agents', 'config'), {recursive: true});
  fs.writeFileSync(path.join(env.home, '.agents', 'config', 'local.json'), JSON.stringify({paths: {'skills-container': container}}));
  const links = [path.join(env.home, '.claude', 'skills'), path.join(env.home, '.zcode', 'skills')];
  for (const l of links) fs.mkdirSync(path.dirname(l), {recursive: true});
  for (const l of links) makeLink(wrong, l, {dir: true});

  const pre = json(run(['status', '--json'], {home: env.home, repo: env.repo}));
  const preRows = pre.entries.filter(e => e.rel === '.claude/skills' || e.rel === '.zcode/skills');
  check('C196 fixture：两条目录链接均指向错误目标，status 规划为 replace', pre.ok === true && preRows.length === 2 && preRows.every(e => e.action === 'replace' && e.dirLink === true && e.form === 'symlink'), JSON.stringify(preRows));

  const r = run(['apply', '--json'], {home: env.home, repo: env.repo});
  const d = json(r);
  const targets = links.map(l => { try { return fs.readlinkSync(l); } catch (e) { return e.code; } });
  check('C197 指向错误目标的目录链接被替换为 paths.skills-container 且退出码 0',
    r.code === 0 && d.failures.length === 0 && links.every(l => isDirLinkTo(l, container)),
    `code=${r.code} failures=${JSON.stringify(d.failures)} targets=${JSON.stringify(targets)} want=${container}`);
  check('C198 替换只移除旧链接本身：旧目标里的实体文件与容器均原样保留',
    fs.existsSync(wrong) && fs.readFileSync(path.join(wrong, 'keep.txt'), 'utf8') === '旧目标里的实体文件不能丢\n' && !fs.existsSync(container),
    `wrongExists=${fs.existsSync(wrong)} containerExists=${fs.existsSync(container)}`);
  const st = json(run(['status', '--json'], {home: env.home, repo: env.repo}));
  const sRows = st.entries.filter(e => e.rel === '.claude/skills' || e.rel === '.zcode/skills');
  check('C199 替换后 status 将两条目录链接判为已就绪',
    st.ok === true && st.toCreate === 0 && st.toReplace === 0 && sRows.length === 2 && sRows.every(e => e.action === 'none' && e.pointsToSource === true && e.dirLink === true && e.form === 'symlink'), JSON.stringify(sRows));
}

// ================================================================ 收尾

// 真实 home 未被触碰：逐个比对指纹
const realAfter = Object.fromEntries(REAL_ENTRIES.map(r => [r, fingerprint(path.join(REAL_HOME, r))]));
const realSame = REAL_ENTRIES.every(r => JSON.stringify(realBefore[r]) === JSON.stringify(realAfter[r]));
check('C170 真实 home 的 5 个提示词入口未被触碰（inode/nlink/size/mtime 全等）', realSame, REAL_ENTRIES.filter(r => JSON.stringify(realBefore[r]) !== JSON.stringify(realAfter[r])).join(',') || '');

fs.rmSync(tmpRoot, {recursive: true, force: true});
const remaining = fs.existsSync(tmpRoot) ? 1 : 0;
check('C171 临时目录已清理（remaining=0）', remaining === 0, `remaining=${remaining}`);

const passed = results.filter(r => r.ok).length;
const failed = results.length - passed;
process.stdout.write(`\n共 ${results.length} 条用例：通过 ${passed}，失败 ${failed}\n`);
if (failed) process.stdout.write(`失败用例：${results.filter(r => !r.ok).map(r => r.name).join(' / ')}\n`);
process.exitCode = failed ? 1 : 0;
