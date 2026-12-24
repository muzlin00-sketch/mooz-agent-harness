#!/usr/bin/env node
/**
 * link-agents.mjs —— 把 5 个 agent 工具的「全局提示词入口」维护成指向仓库真源的链接。
 *
 * 模型：`<repo>/AGENTS.md` 是唯一真源；各工具目录里的同名文件只是**指向它的链接**：
 *   ~/.agents/AGENTS.md      通用入口
 *   ~/.codex/AGENTS.md       Codex
 *   ~/.dsh/AGENTS.md         DSH
 *   ~/.zcode/AGENTS.md       ZCode
 *   ~/.claude/CLAUDE.md      Claude Code（文件名不同）
 *
 * 链接形态按平台择优（见 createSymlink）：
 *   - Windows 上文件链接优先**硬链接**，失败再退符号链接。理由：创建符号链接需要开发者模式或管理员权限，
 *     普通用户机器上会直接 EPERM；硬链接无此门槛，且同卷内语义足够（同一份数据）。
 *     目录链接优先 **junction**（无权限门槛，目标容器尚不存在也能建），失败再退 'dir' 符号链接。
 *   - macOS / Linux 用符号链接（无权限门槛，且能跨卷；目录链接用 'dir' 类型）。
 * 两种形态「指向真源」的判据不同：符号链接看 realpath 是否等于真源；硬链接看 inode 是否相同
 * （其 realpath 返回自身路径，永远不等于真源）。plan/status 的判定已分别处理，不要只认一种。
 *
 * 旧架构是 5 个硬链接（同 inode、nlink=5）且**没有同步工具**——编辑器保存会换成新 inode 打断链接组，
 * 「谁是真源」只能靠 inode 相等推断，且没有任何机制发现失效。现在真源路径与容错判定都是显式的。
 *
 * 设计红线（不得偏离）：
 *   1. 只处理入口表里的条目，不扫其它文件。
 *   2. 先备份再删：实体文件（regular）与硬链接组成员（nlink>1）先备份到 `<入口>.bak-<YYYYMMDD>`；
 *      内容与真源逐字节一致时跳过备份（备份没有信息量）。备份已存在则加序号，绝不覆盖。
 *   3. 先删后建：链接在路径已存在时失败，必须先 unlink；只在「已确认是链接」或「实体已备份成功」
 *      之后才 unlink。
 *   4. 绝不删目录：入口是目录 -> exit 1，不做任何动作。
 *   5. 幂等：已是指向真源的正确链接 -> 不动，报告「已就绪」。
 *   6. 入口父目录不存在 -> skipped，不算错误（DSH 可能压根没装在这台机器上）。
 *   7. 真源必须存在、是普通文件、非空，否则 exit 1。
 *   8. 仓库路径：AGENT_ASSET_REPO -> 本机配置 ~/.agents/config/local.json 的 paths.asset-repo -> exit 1。
 *   9. 跨平台：POSIX 用 symlink(target, link)（目录用 'dir'）；Windows 文件用 symlink(target, link, 'file')，
 *      目录用 junction 再退 'dir'，权限不足时给明确处置建议而不是抛栈。
 *
 * 用法：
 *   node scripts/link-agents.mjs status [--json]
 *   node scripts/link-agents.mjs apply  [--dry-run] [--json]
 *   node scripts/link-agents.mjs --help
 *
 * 退出码：0 正常（含 skipped 与「需要 apply」的 status）；1 用法/配置/真源/目录冲突错误；
 *         3 计划已打印但执行中出错。
 */
import {getConfig} from '../tools/lib/config.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {getPath, loadToolPaths, toolPathsFile} from './lib/tool-paths-config.mjs';

const NAME = 'link-agents.mjs';
const WIN = process.platform === 'win32';

const EXIT = {ok: 0, error: 1, applyFailed: 3};

/** 默认入口表（相对 home）。只处理这些条目，不扫其它文件。 */
const DEFAULT_ENTRIES = [
  {rel: '.agents/AGENTS.md', tool: 'agents', required: true},
  {rel: '.codex/AGENTS.md', tool: 'codex', required: true},
  {rel: '.dsh/AGENTS.md', tool: 'dsh', required: true},
  {rel: '.zcode/AGENTS.md', tool: 'zcode', required: true},
  {rel: '.claude/CLAUDE.md', tool: 'claude', required: true},
  // opencode 读 ~/.config/opencode/AGENTS.md。它只在装了 opencode 的机器上存在，
  // 所以是可选入口：文件不在（父目录或文件本身缺失）就 skip，不算错误；
  // 在就把这条硬链接组拉进来，否则它脱离共享组、内容静默漂移（macOS 上没有，实测 B 上有）。
  {rel: '.config/opencode/AGENTS.md', tool: 'opencode', required: false},
  // ~/.agents/skills 必须整目录链到容器（默认 ~/.codex/skills）。
  // check-links 认这个布局，但以前没有任何代码负责创建它——新机器上缺了这条，
  // 所有 agent 的技能入口就断一处，而 apply 跑完还报「无需变更」。
  // ~/.agents/skills 是**总库本身**（实体目录，由 bootstrap-skills 逐技能建链），
  // 不是指向别处的链接——所以不在这里管。
  // 其他工具的技能目录整目录链到总库。父目录不存在（没装该工具）就跳过，
  // 装了却不建链会让那个工具读不到任何技能。
  {rel: '.claude/skills', tool: 'claude', required: false, dirLink: true},
  {rel: '.zcode/skills', tool: 'zcode', required: false, dirLink: true}
];

const USAGE = `用法：
  node scripts/link-agents.mjs status [--json]   只读报告：每个入口的形态、目标、inode、nlink、计划
  node scripts/link-agents.mjs apply  [--dry-run] [--json]
                                                 先打印计划再执行，最后报告实际动作数
    --dry-run  只打印计划，不修改文件系统
    --json     输出合法 JSON 到 stdout
  node scripts/link-agents.mjs --help

入口表（默认，目录不存在则 skipped）：
  ~/.agents/AGENTS.md   通用入口
  ~/.codex/AGENTS.md    Codex
  ~/.dsh/AGENTS.md      DSH
  ~/.zcode/AGENTS.md    ZCode
  ~/.claude/CLAUDE.md   Claude Code（文件名不同）
  ~/.config/opencode/AGENTS.md  opencode（可选：文件不存在就跳过，不算错误）

真源：<repo>/AGENTS.md（必须存在、是普通文件、非空）

仓库路径解析顺序：
  1) 环境变量 AGENT_ASSET_REPO
  2) 本机配置 ~/.agents/config/local.json 的 paths.asset-repo
  3) 都没有 -> 报错退出（exit 1）

可选项（同一份 local.json）：
  paths.agents-md-entries  覆盖入口表：[{"rel": ".codex/AGENTS.md", "tool": "codex", "required": true}, ...]
                           rel 相对 home，也允许绝对路径；Windows 平台变体（如 .codex/AGENTS.windows.md）走这里
  paths.agents-md-source   覆盖真源相对仓库的路径（默认 AGENTS.md）

退出码：0 正常；1 用法/配置/真源/目录冲突；3 计划已打印但执行中出错。`;

// ---------------------------------------------------------------- 基础工具

const key = p => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p));

function today() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** 不跟随链接的 lstat；不存在返回 null。ENOTDIR 等也按「不存在」处理。 */
function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function statOrNull(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function realOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** 读文件前先确认是普通文件：FIFO/设备文件会挂死，目录会 EISDIR。 */
function readIfRegular(p) {
  const st = statOrNull(p);
  if (!st || !st.isFile()) return null;
  return fs.readFileSync(p);
}

function sameBytes(a, b) {
  return a.length === b.length && a.equals(b);
}

/** 在 dir 里找第一个没被占用的 `<base>`、`<base>-2`、`<base>-3` …（绝不覆盖已有文件）。 */
function freePath(dir, base) {
  let candidate = path.join(dir, base);
  if (lstatOrNull(candidate) === null) return candidate;
  for (let i = 2; i < 1000; i++) {
    candidate = path.join(dir, `${base}-${i}`);
    if (lstatOrNull(candidate) === null) return candidate;
  }
  throw new Error(`备份名空间耗尽：${path.join(dir, base)}-2 .. -999 都被占用`);
}

/** 入口当前形态。只读。 */
/**
 * 目录链接条目：~/.agents/skills 应是指向容器目录的符号链接。
 * 与文件入口的区别：目标是目录，判断「已就绪」看 linkTarget 是否等于容器路径。
 */
function inspectDirLink(abs, containerTarget, entry) {
  const parentDir = path.dirname(abs);
  const row = {
    tool: entry.tool || null,
    rel: entry.rel,
    path: abs,
    required: entry.required !== false,
    dirLink: true,
    parentExists: (statOrNull(parentDir) || {isDirectory: () => false}).isDirectory(),
    form: 'missing',
    linkTarget: null,
    sourceOverride: containerTarget,
    inode: null, nlink: null, size: null,
    pointsToSource: false, sameContent: false,
    action: 'skip', reason: null
  };
  const lst = lstatOrNull(abs);
  if (!lst) {
    row.form = 'missing';
    if (!row.parentExists) { row.action = 'skip'; row.reason = '目录不存在'; }
    else { row.action = 'create'; row.reason = '目录链接不存在，将新建'; }
    return row;
  }
  row.inode = Number(lst.ino); row.nlink = Number(lst.nlink); row.size = Number(lst.size);
  if (lst.isSymbolicLink()) {
    let tgt = '';
    try { tgt = fs.readlinkSync(abs); } catch {}
    row.form = 'symlink';
    row.linkTarget = tgt;
    let resolved = tgt;
    try { resolved = fs.realpathSync(abs); } catch {}
    row.resolved = resolved;
    let want = containerTarget;
    try { want = fs.realpathSync(containerTarget); } catch {}
    if (resolved === want) {
      row.action = 'none';
      row.pointsToSource = true;
      row.reason = '已指向容器';
    } else {
      row.action = 'replace';
      row.reason = `指向 ${tgt}，应为 ${containerTarget}`;
    }
    return row;
  }
  row.form = lst.isDirectory() ? 'directory' : 'regular';
  row.action = 'error';
  row.reason = '目录链接位置被实体占用，需先移走（不会自动删除）';
  return row;
}

function inspectEntry(home, entry, source) {
  const abs = path.isAbsolute(entry.rel) ? path.normalize(entry.rel) : path.resolve(home, entry.rel);
  // dirLink 条目（如 ~/.agents/skills）指向一个目录而不是 AGENTS.md 文件。
  // 目标从本机配置 paths.skills-container 取，与 bootstrap-skills 用的容器保持一致。
  if (entry.dirLink) {
    // 工具的技能入口一律指向**总库**（~/.agents/skills），不是另一个工具的目录。
    const container = getConfig('paths.skills-container', {fallback: path.join(home, '.agents', 'skills')})
      || path.join(home, '.agents', 'skills');
    return inspectDirLink(abs, container, entry);
  }
  const parentDir = path.dirname(abs);
  const row = {
    tool: entry.tool || null,
    rel: entry.rel,
    path: abs,
    required: entry.required !== false,
    parentExists: (statOrNull(parentDir) || {isDirectory: () => false}).isDirectory(),
    form: 'missing',
    linkTarget: null,
    resolved: null,
    dangling: false,
    inode: null,
    nlink: null,
    size: null,
    pointsToSource: false,
    sameContent: false,
    action: 'skip',
    createParent: false,
    reason: null
  };

  const lst = lstatOrNull(abs);
  if (!lst) {
    row.form = 'missing';
    // 必选入口缺失 = 新机器还没建立入口，应当创建——否则新机器跑完 apply
    // 一个 AGENTS.md 都没有，agent 读不到任何全局准则，等于没接入。
    // 可选入口缺失 = 这台机器没装该工具，跳过。
    if (!row.parentExists) {
      // 核心入口 ~/.agents/AGENTS.md 特殊：全新 home 连 ~/.agents 都还没建时也要能一次装上，
      // 否则要等第二轮 link-agents 才轮到它。只授权 apply 按需创建 home/.agents 这一个父目录；
      // .codex/.dsh/.zcode/.claude/.config/opencode 没装就继续跳过，绝不代建。
      // 仅当父路径确实「不存在」时才放行；被文件/悬空链接占着时保持原样跳过，绝不覆盖。
      const coreAbs = path.join(home, '.agents', 'AGENTS.md');
      if (row.required && key(abs) === key(coreAbs) && lstatOrNull(parentDir) === null) {
        row.action = 'create';
        row.createParent = true;
        row.reason = '入口不存在，将新建（父目录 .agents 缺失，按需创建）';
      } else {
        row.action = 'skip';
        row.reason = '目录不存在';
      }
    } else if (row.required) {
      row.action = 'create';
      row.reason = '入口不存在，将新建';
    } else {
      row.action = 'skip';
      row.reason = '入口不存在（可选入口，跳过）';
    }
    return row;
  }
  row.inode = Number(lst.ino);
  row.nlink = Number(lst.nlink);
  row.size = Number(lst.size);

  if (lst.isDirectory()) {
    row.form = 'directory';
    row.action = 'error';
    row.reason = '入口是目录（绝不删目录）';
    return row;
  }

  if (lst.isSymbolicLink()) {
    row.form = 'symlink';
    try {
      row.linkTarget = fs.readlinkSync(abs);
    } catch {
      row.linkTarget = null;
    }
    const resolved = realOrNull(abs);
    row.resolved = resolved;
    row.dangling = resolved === null;
    row.pointsToSource = resolved !== null && key(resolved) === key(source);
    row.action = row.pointsToSource ? 'none' : 'replace';
    row.reason = row.pointsToSource ? '已就绪' : row.dangling ? '悬空符号链接' : '符号链接指向别处';
    return row;
  }

  if (lst.isFile()) {
    row.form = row.nlink > 1 ? 'hardlink' : 'regular';
    const resolved = realOrNull(abs);
    row.resolved = resolved;
    row.pointsToSource = resolved !== null && key(resolved) === key(source);
    const mine = readIfRegular(abs);
    const src = readIfRegular(source);
    row.sameContent = mine !== null && src !== null && sameBytes(mine, src);
    // Windows 上硬链接是合法形态：realpath 对硬链接返回自身路径，永远不等于真源，
    // 所以不能靠 pointsToSource 判断。硬链接组 + 内容与真源一致，就视为已就绪。
    const hardlinkReady = WIN && row.form === 'hardlink' && row.sameContent;
    row.action = hardlinkReady ? 'none' : row.pointsToSource ? 'error' : 'replace';
    row.reason = hardlinkReady
      ? '已就绪（Windows 硬链接，内容与真源一致）'
      : row.pointsToSource
        ? `真源与入口是同一文件（硬链接或同路径）：须先断开链接，否则会把入口变成指向自身的符号链接`
        : row.form === 'hardlink'
          ? `硬链接组（nlink=${row.nlink}），内容与真源不同`
          : '实体文件';
    return row;
  }

  row.form = 'other';
  row.action = 'error';
  row.reason = '入口既不是普通文件也不是符号链接（FIFO/设备/套接字）';
  return row;
}

// ---------------------------------------------------------------- 配置与真源

/** 入口表：paths.agents-md-entries 覆盖默认值；校验不过就报错，不猜。 */
function resolveEntries(home, cfg) {
  const custom = getPath(cfg, 'paths.agents-md-entries');
  if (custom === undefined || custom === null) {
    return {entries: DEFAULT_ENTRIES.map(e => ({...e})), source: 'default'};
  }
  if (!Array.isArray(custom) || custom.length === 0) {
    throw new Error('paths.agents-md-entries 必须是非空数组');
  }
  const entries = custom.map((e, i) => {
    if (!e || typeof e !== 'object') throw new Error(`paths.agents-md-entries[${i}] 不是对象`);
    const rel = typeof e.rel === 'string' ? e.rel : typeof e.path === 'string' ? e.path : null;
    if (!rel) throw new Error(`paths.agents-md-entries[${i}] 缺少 rel 字段`);
    const abs = path.isAbsolute(rel) ? path.normalize(rel) : path.resolve(home, rel);
    if (key(abs) === key(home)) throw new Error(`paths.agents-md-entries[${i}] 指向家目录本身`);
    if (key(path.dirname(abs)) === key(abs)) throw new Error(`paths.agents-md-entries[${i}] 指向文件系统根`);
    return {rel, tool: typeof e.tool === 'string' ? e.tool : null, required: e.required !== false, dirLink: e.dirLink === true};
  });
  return {entries, source: 'config'};
}

/** 真源：必须存在、普通文件、非空，否则抛错。返回 {file, bytes}。 */
function loadSource(repo, cfg) {
  const rel = typeof getPath(cfg, 'paths.agents-md-source') === 'string'
    ? getPath(cfg, 'paths.agents-md-source')
    : 'AGENTS.md';
  const file = path.resolve(repo, rel);
  const lst = lstatOrNull(file);
  if (!lst) throw new Error(`真源不存在：${file}`);
  if (!lst.isFile()) throw new Error(`真源不是普通文件：${file}`);
  const st = statOrNull(file);
  if (!st || st.size === 0) throw new Error(`真源是空文件：${file}`);
  const bytes = fs.readFileSync(file);
  if (bytes.length === 0) throw new Error(`真源是空文件：${file}`);
  return {file: realOrNull(file) || file, bytes};
}

/** 仓库路径：环境变量 -> 配置文件 -> 报错。 */
function resolveRepo(home, cfg) {
  const steps = [];
  const envRepo = process.env.AGENT_ASSET_REPO;
  if (envRepo) {
    const abs = path.resolve(envRepo);
    if ((statOrNull(abs) || {isDirectory: () => false}).isDirectory()) return {repo: abs, source: 'env'};
    steps.push(`AGENT_ASSET_REPO=${envRepo}（不是目录）`);
  } else steps.push('AGENT_ASSET_REPO 未设置');

  const cfgRepo = getPath(cfg, 'paths.asset-repo');
  if (typeof cfgRepo === 'string' && cfgRepo.trim()) {
    const abs = path.resolve(cfgRepo);
    if ((statOrNull(abs) || {isDirectory: () => false}).isDirectory()) return {repo: abs, source: 'config'};
    steps.push(`paths.asset-repo=${cfgRepo}（不是目录）`);
  } else steps.push('paths.asset-repo 未配置');
  return {repo: null, source: null, steps};
}

/** 把一次 status/apply 的完整探测结果算出来（不写盘）。 */
function buildPlan(home, cfg) {
  const repoInfo = resolveRepo(home, cfg);
  if (!repoInfo.repo) {
    const msg = [
      '无法定位技能资产仓库。已尝试：',
      ...repoInfo.steps.map(s => `  - ${s}`),
      '',
      '请用以下任意一种方式配置：',
      '  1) 环境变量：export AGENT_ASSET_REPO=/path/to/agent-skills-hub',
      '  2) 配置文件：在 ~/.agents/config/local.json 写入 {"paths": {"asset-repo": "/path/to/agent-skills-hub"}}'
    ].join('\n');
    return {ok: false, error: 'repo-not-found', message: msg, steps: repoInfo.steps};
  }
  const repo = repoInfo.repo;

  let source;
  try {
    source = loadSource(repo, cfg);
  } catch (e) {
    return {ok: false, error: 'source-invalid', message: `真源校验失败：${e.message}`, repo};
  }

  let entryInfo;
  try {
    entryInfo = resolveEntries(home, cfg);
  } catch (e) {
    return {ok: false, error: 'entries-invalid', message: `入口表校验失败：${e.message}`, repo, source: source.file};
  }

  const entries = entryInfo.entries.map(e => {
    const row = inspectEntry(home, e, source.file);
    // 备份计划：实体文件必须备份（内容一致时跳过），符号链接不需要备份（原目标已知）。
    if (row.action === 'replace' && (row.form === 'regular' || row.form === 'hardlink')) {
      row.backup = row.sameContent ? {needed: false, reason: '内容与真源一致，直接替换'} : {needed: true, path: null};
    } else {
      row.backup = null;
    }
    return row;
  });

  const errors = entries.filter(r => r.action === 'error');
  return {
    ok: errors.length === 0,
    command: null,
    home,
    repo,
    repoSource: repoInfo.source,
    source: source.file,
    sourceBytes: source.bytes.length,
    entriesSource: entryInfo.source,
    entries,
    errors: errors.map(r => ({path: r.path, reason: r.reason})),
    toCreate: entries.filter(r => r.action === 'create' || (r.action === 'replace' && r.form === 'missing')).length,
    toReplace: entries.filter(r => r.action === 'replace' && r.form !== 'missing').length,
    ready: entries.filter(r => r.action === 'none').length,
    skipped: entries.filter(r => r.action === 'skip').length,
    backupCount: entries.filter(r => r.backup && r.backup.needed).length
  };
}

// ---------------------------------------------------------------- 报告

const FORM_ZH = {symlink: '符号链接', hardlink: '硬链接', regular: '实体文件', missing: '缺失', directory: '目录', other: '其它'};

function renderPlan(plan, {command}) {
  const L = [];
  L.push(`${NAME} ${command}${plan.home ? `  home=${plan.home}` : ''}`);
  if (plan.repo) L.push(`仓库：${plan.repo}（来源：${plan.repoSource === 'env' ? 'AGENT_ASSET_REPO' : 'local.json'}）`);
  if (plan.source) L.push(`真源：${plan.source}（${plan.sourceBytes} 字节；入口表来源：${plan.entriesSource === 'config' ? 'local.json' : '默认'}）`);
  if (plan.error) {
    L.push('');
    L.push(plan.message);
    return L.join('\n') + '\n';
  }
  L.push('');
  for (const r of plan.entries) {
    const bits = [`${r.path}`, `  形态=${r.form}(${FORM_ZH[r.form] || r.form}) inode=${r.inode ?? '-'} nlink=${r.nlink ?? '-'} size=${r.size ?? '-'}`];
    if (r.linkTarget) bits.push(`      -> ${r.linkTarget}${r.dangling ? '（悬空）' : ''}`);
    if (r.resolved && r.form !== 'symlink') bits.push(`      realpath=${r.resolved}`);
    const verdict =
      r.action === 'none' ? '已就绪'
      : r.action === 'error' ? `错误：${r.reason}`
      : r.action === 'create' || r.action === 'replace' ? `将${r.form === 'missing' ? '新建' : '替换'}为${r.dirLink ? '目录链接' : '符号链接'}（${r.reason}${r.backup ? (r.backup.needed ? '，先备份' : `，${r.backup.reason}`) : ''}）`
      : `跳过：${r.reason}`;
    bits.push(`      ${verdict}`);
    L.push(bits.join('\n'));
  }
  L.push('');
  L.push(`汇总：已就绪 ${plan.ready} / 将替换 ${plan.toReplace} / 将新建 ${plan.toCreate} / 跳过 ${plan.skipped} / 需备份 ${plan.backupCount} / 错误 ${plan.errors.length}`);
  if (plan.errors.length) {
    L.push('错误明细（未做任何修改）：');
    for (const e of plan.errors) L.push(`  - ${e.path}：${e.reason}`);
  }
  return L.join('\n') + '\n';
}

// ---------------------------------------------------------------- apply

function createSymlink(target, link, {dir = false} = {}) {
  if (WIN) {
    if (dir === true) {
      // 目录链接在 Windows 上优先用 junction：不需要开发者模式/管理员权限，
      // 且目标容器目录尚不存在时也能先建（首次 hub-maintenance 先跑 link-agents 再跑 bootstrap-skills）。
      try {
        fs.symlinkSync(target, link, 'junction');
      } catch (eJunction) {
        try {
          fs.symlinkSync(target, link, 'dir');
        } catch (eDir) {
          throw new Error(
            `Windows 建目录链接失败（junction ${eJunction.code}，目录符号链接 ${eDir.code}）。` +
              `目标：${target}`
          );
        }
      }
      return;
    }
    // Windows 上符号链接需要开发者模式或管理员权限，而硬链接两个都不需要。
    // 真源文件与入口文件通常在同一个卷上（都在用户目录下），优先硬链接；
    // 跨卷（EPERM/EXDEV）或目标在别的盘时才退回符号链接。
    try {
      fs.linkSync(target, link);
    } catch (e) {
      try {
        fs.symlinkSync(target, link, 'file');
      } catch (e2) {
        throw new Error(
          `Windows 建链接失败（硬链接 ${e.code}，符号链接 ${e2.code}）。` +
            `若是跨卷，可改开开发者模式或换到同卷目录。目标：${target}`
        );
      }
    }
  } else {
    if (dir === true) fs.symlinkSync(target, link, 'dir');
    else fs.symlinkSync(target, link);
  }
}

/**
 * 删除被替换的旧入口。目录链接（Windows junction / POSIX 目录符号链接）只删链接本身，绝不递归删除：
 * 先 unlinkSync；遇到老版本 Node / 文件系统对 junction 报 EPERM/EISDIR 时确认仍是链接，再退 rmdirSync。
 */
function removeEntry(r) {
  if (WIN && r.dirLink === true) {
    try {
      fs.unlinkSync(r.path);
      return;
    } catch (e) {
      const lst = lstatOrNull(r.path);
      if ((e.code !== 'EPERM' && e.code !== 'EISDIR') || !lst || !lst.isSymbolicLink()) throw e;
      fs.rmdirSync(r.path); // 非递归：只移除 junction 自身，不会删除目标目录里的内容
      return;
    }
  }
  fs.unlinkSync(r.path);
}

/** 执行计划。返回 {actions, failures}。任何一步失败都只影响该条目，其余继续。 */
function applyPlan(plan, {dryRun}) {
  const actions = [];
  const failures = [];
  for (const r of plan.entries) {
    if (r.action === 'none' || r.action === 'skip' || r.action === 'error') continue;
    const dir = path.dirname(r.path);
    try {
      if (!(statOrNull(dir) || {isDirectory: () => false}).isDirectory()) {
        // 只有规划阶段标记了 createParent 的核心入口才能按需建父目录（仅 home/.agents）；
        // dry-run 只报告动作、绝不创建目录。父路径被非目录占用时 mkdir 会失败，记为该条失败。
        if (!r.createParent) throw new Error(`入口父目录不存在：${dir}`);
        if (!dryRun) fs.mkdirSync(dir, {recursive: true});
      }
      let backupPath = null;
      if (r.backup && r.backup.needed) {
        backupPath = freePath(dir, `${path.basename(r.path)}.bak-${today()}`);
        if (!dryRun) fs.copyFileSync(r.path, backupPath, fs.constants.COPYFILE_EXCL);
      }
      let unlinked = null;
      if (r.form === 'missing') {
        // 什么都不用删
      } else if (r.form === 'symlink') {
        unlinked = `符号链接 -> ${r.linkTarget}`;
      } else if (r.form === 'regular' || r.form === 'hardlink') {
        if (r.backup.needed && !backupPath) throw new Error('内部错误：实体未备份就准备删除');
        if (!dryRun && !backupPath && !r.sameContent) throw new Error('内部错误：实体内容与真源不一致且没有备份');
        unlinked = `${FORM_ZH[r.form]}（inode=${r.inode} nlink=${r.nlink}${backupPath ? `，已备份` : '，内容与真源一致' }）`;
      } else {
        throw new Error(`拒绝处理形态 ${r.form}：${r.reason}`);
      }
      if (dryRun) {
        actions.push({path: r.path, op: r.form === 'missing' ? 'create' : 'replace', backup: backupPath, wouldUnlink: unlinked});
        continue;
      }
      if (r.form !== 'missing') removeEntry(r);
      createSymlink(r.sourceOverride || plan.source, r.path, {dir: r.dirLink === true});
      actions.push({path: r.path, op: r.form === 'missing' ? 'create' : 'replace', backup: backupPath, unlinked});
    } catch (e) {
      failures.push({path: r.path, error: e.message});
    }
  }
  return {actions, failures};
}

function renderApply(plan, result, {dryRun}) {
  const L = [];
  L.push('');
  if (result.actions.length) {
    L.push(dryRun ? '计划（--dry-run，未修改文件系统）：' : '已完成：');
    for (const a of result.actions) {
      const tag = a.op === 'create' ? '新建' : '替换';
      const bk = a.backup ? `；${dryRun ? '将' : '已'}备份 -> ${a.backup}` : '';
      L.push(`  - ${tag} ${a.path}${bk}`);
    }
  } else {
    L.push('无需变更（全部入口已就绪，或都已跳过）。');
  }
  if (result.failures.length) {
    L.push('');
    L.push('失败：');
    for (const f of result.failures) L.push(`  - ${f.path}：${f.error}`);
  }
  L.push('');
  L.push(`实际动作数：${result.actions.length}，失败：${result.failures.length}`);
  return L.join('\n') + '\n';
}

// ---------------------------------------------------------------- 参数

const KNOWN_FLAGS = new Set(['--json', '--dry-run', '--help', '-h']);

function parseArgs(argv) {
  const flags = new Set();
  const positional = [];
  for (const a of argv) {
    if (a.startsWith('-')) {
      if (!KNOWN_FLAGS.has(a)) return {error: `未知参数：${a}（用 --help 查看用法）`};
      flags.add(a);
    } else positional.push(a);
  }
  if (positional.length > 1) return {error: `多余的参数：${positional.slice(1).join(' ')}`};
  return {command: positional[0] || null, flags};
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const flags = parsed.flags || new Set();
  const wantJson = flags.has('--json') || process.argv.slice(2).includes('--json');

  if (wantJson && parsed.error) {
    process.stdout.write(JSON.stringify({ok: false, command: null, error: parsed.error}) + '\n');
    return EXIT.error;
  }
  if (flags.has('--help') || flags.has('-h') || parsed.command === 'help' || (parsed.command === null && !parsed.error)) {
    process.stdout.write(USAGE + '\n');
    return EXIT.ok;
  }
  if (parsed.error) {
    process.stderr.write(`${NAME}: ${parsed.error}\n\n${USAGE}\n`);
    return EXIT.error;
  }
  const command = parsed.command;
  if (command !== 'status' && command !== 'apply') {
    process.stderr.write(`${NAME}: 未知子命令「${command}」\n\n${USAGE}\n`);
    return EXIT.error;
  }
  const dryRun = flags.has('--dry-run');
  if (command === 'status' && dryRun) {
    process.stderr.write(`${NAME}: status 不支持 --dry-run（它本身就是只读的）\n`);
    return EXIT.error;
  }

  const home = process.env.AGENT_ASSET_HOME ? path.resolve(process.env.AGENT_ASSET_HOME) : path.resolve(os.homedir());
  // --json 只让「机器可读对象」上 stdout；人类可读文本一律走 stderr，管道里拿到的才是合法 JSON。
  const out = s => process.stdout.write(s);
  const err = s => process.stderr.write(s);
  const json = obj => process.stdout.write(JSON.stringify(obj) + '\n');

  let cfg = {};
  let cfgFile = null;
  try {
    const loaded = loadToolPaths(home);
    cfg = loaded.data;
    cfgFile = loaded.file;
  } catch (e) {
    const msg = `配置读取失败：${e.message}`;
    if (wantJson) json({ok: false, command, error: msg});
    else err(`${NAME}: ${msg}\n`);
    return EXIT.error;
  }

  const plan = buildPlan(home, cfg);
  plan.configFile = cfgFile;

  if (plan.error) {
    if (wantJson) json({...plan, ok: false, command});
    else err(`${NAME}: ${plan.message}\n`);
    return EXIT.error;
  }
  if (plan.errors.length) {
    if (wantJson) json({...plan, ok: false, command});
    else {
      out(renderPlan(plan, {command}));
      err(`${NAME}: 有 ${plan.errors.length} 个入口形态不可处理，未做任何修改\n`);
    }
    return EXIT.error;
  }

  if (command === 'status') {
    if (wantJson) json({...plan, ok: true, command});
    else out(renderPlan(plan, {command}));
    return EXIT.ok;
  }

  // apply：先打印计划再执行，最后报告实际动作数。
  if (!wantJson) out(renderPlan(plan, {command: 'apply 计划'}));
  const result = applyPlan(plan, {dryRun});
  if (wantJson) {
    json({
      ...plan,
      ok: result.failures.length === 0,
      command: 'apply',
      dryRun,
      actions: result.actions,
      actualActions: result.actions.length,
      failures: result.failures
    });
  } else {
    out(renderApply(plan, result, {dryRun}));
  }
  return result.failures.length ? EXIT.applyFailed : EXIT.ok;
}

process.exitCode = main();
