#!/usr/bin/env node
/**
 * test-hub-doctor.mjs —— hub-doctor.mjs 的隔离回归。
 *
 * 所有 fixture（home、仓库桩、状态文件、临时 git 仓库）都建在 os.tmpdir() 下，跑完清理；
 * 不写真实 home、真实仓库、profile 或系统计划任务。runDoctor 的检查用 fake runner 注入
 * fixture JSON；CLI 冒烟只在临时复制的最小仓库里运行（子脚本均为桩），不调用真实
 * link-agents apply / bootstrap apply / auto-sync sync/install，也不运行真实 verify。
 *
 * 用法：node scripts/test-hub-doctor.mjs
 * 退出码：0 全部通过；1 有用例失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_REPO = path.resolve(HERE, '..');
const DOCTOR = path.join(REAL_REPO, 'scripts', 'hub-doctor.mjs');
const {runDoctor, renderHuman, parseArgs, main, sanitizeReason} = await import(pathToFileURL(DOCTOR).href);

// 优选用 native realpath 展开 Windows 8.3 短名（Node 22 CI 的 runneradmin 临时目录），与后续 realOrNull 同口径。
function preferredRealpath(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return fs.realpathSync(p);
  }
}
const tmpRoot = preferredRealpath(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-doctor-test-')));
const REQUIRED_HOOKS = ['pre-push', 'post-merge', 'post-checkout', 'post-rewrite'];
const STUB_SCRIPTS = [
  'scripts/link-agents.mjs',
  'scripts/bootstrap-skills.mjs',
  'scripts/check-links.mjs',
  'scripts/hub-auto-sync.mjs',
  'tools/skill-governance.mjs',
];
const HEAD = '3dcfd1b' + '0'.repeat(33);
const OTHER_HEAD = 'abcdef1' + '2'.repeat(33);
const FIXED_NOW = new Date('2026-12-25T00:30:00.000+08:00');
const NOW_ISO = FIXED_NOW.toISOString();
const STATE_REL = path.join('.agents', 'local', 'hub-doctor.state.json');
const EMPTY_GITCONFIG = path.join(tmpRoot, 'empty.gitconfig');
fs.writeFileSync(EMPTY_GITCONFIG, '');
const GIT_ENV_OVERRIDE_KEYS = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_SUPER_PREFIX',
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SCOPE',
]);
const GIT_ENV_OVERRIDE_PREFIXES = ['GIT_CONFIG_KEY_', 'GIT_CONFIG_VALUE_'];

function deleteEnvKeys(env, names) {
  const upper = new Set(names.map((n) => n.toUpperCase()));
  for (const key of Object.keys(env)) {
    if (upper.has(key.toUpperCase())) delete env[key];
  }
}

/** 清除所有会重定向 git 仓库/索引/对象/配置的环境覆盖（含 GIT_CONFIG*）。 */
function cleanGitEnv(env) {
  const out = {...env};
  for (const key of Object.keys(out)) {
    const upper = key.toUpperCase();
    if (GIT_ENV_OVERRIDE_KEYS.has(upper) || GIT_ENV_OVERRIDE_PREFIXES.some((p) => upper.startsWith(p))) delete out[key];
  }
  return out;
}

/** 临时 git 子进程/CLI 冒烟统一环境：先清覆盖，再固定到空全局/系统 git 配置与隔离 HOME。 */
function isolatedEnv(home, extra = {}) {
  const env = cleanGitEnv(process.env);
  deleteEnvKeys(env, [
    'AGENT_ASSET_REPO', 'AGENT_SKILLS_CONTAINER', 'AGENT_TOOL_PATHS', 'AGENT_LOCAL_CONFIG',
    'AGENT_HOME', 'AGENT_CONFIG_REPO_ROOT', 'HUB_AUTOSYNC_TEST_KEEP', 'XDG_CONFIG_HOME',
  ]);
  env.HOME = home;
  env.USERPROFILE = home;
  env.AGENT_ASSET_HOME = home;
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = EMPTY_GITCONFIG;
  env.GIT_CONFIG_SYSTEM = EMPTY_GITCONFIG;
  env.XDG_CONFIG_HOME = path.join(tmpRoot, 'xdg-empty');
  return {...env, ...extra};
}

function isWithinPath(parent, child) {
  const key = (p) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(key(parent), key(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realOrNull(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return null;
  }
}

let passed = 0;
let failed = 0;

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    process.stdout.write(`PASS  ${name}\n`);
  } else {
    failed++;
    process.stdout.write(`FAIL  ${name}${detail ? `\n        ${detail}` : ''}\n`);
  }
}

function test(id, name, fn) {
  try {
    fn();
  } catch (e) {
    check(`${id} ${name}`, false, e?.stack || String(e));
  }
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function hasExactKeys(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const actual = Object.keys(obj).sort();
  const want = [...keys].sort();
  return actual.length === want.length && actual.every((k, i) => k === want[i]);
}

function keysWithin(obj, keys) {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => keys.includes(k));
}

function checksById(report) {
  return Object.fromEntries(report.checks.map((c) => [c.id, c]));
}

function deepEq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function checkPayload(report) {
  return JSON.stringify(report);
}

// ---------------------------------------------------------------- fixture 构造

let fixtureSeq = 0;
function makeFixture(opts = {}) {
  const dir = path.join(tmpRoot, `fx-${++fixtureSeq}`);
  const root = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  fs.mkdirSync(root, {recursive: true});
  fs.mkdirSync(home, {recursive: true});
  const hooks = opts.hooks === undefined ? REQUIRED_HOOKS : opts.hooks;
  if (hooks.length) {
    fs.mkdirSync(path.join(root, '.githooks'), {recursive: true});
    for (const name of hooks) write(path.join(root, '.githooks', name), '#!/bin/sh\n');
  }
  const scripts = opts.scripts === undefined ? STUB_SCRIPTS : opts.scripts;
  for (const rel of scripts) write(path.join(root, rel), '// stub\n');
  return {dir, root, home, stateFile: path.join(home, STATE_REL)};
}

function linkJson(overrides = {}) {
  const entries = overrides.entries || [
    {
      tool: 'agents', rel: '.agents/AGENTS.md', path: 'C:\\Users\\secret\\RAW-PATH\\AGENTS.md',
      resolved: 'C:\\Users\\secret\\RAW-RESOLVED', required: true, form: 'hardlink',
      action: 'none', reason: '已就绪（Windows 硬链接，内容与真源一致）', inode: 103019841476325490,
      nlink: 6, size: 7003, sameContent: true, pointsToSource: false, linkTarget: null,
    },
    {
      tool: 'opencode', rel: '.config/opencode/AGENTS.md', path: 'C:\\Users\\secret\\RAW-OPENCODE',
      required: false, form: 'missing', action: 'skip', reason: '入口不存在（可选入口，跳过）',
    },
  ];
  const {entries: _e, ...rest} = overrides;
  return {
    ok: true, command: 'status', home: 'C:\\Users\\secret\\RAW-HOME', repo: 'C:\\Users\\secret\\RAW-REPO',
    entries, errors: [], toCreate: 0, toReplace: 0, ready: 1, skipped: 1, backupCount: 0,
    ...rest,
  };
}

function skillsJson({counts: countOverrides = {}, ok = true, ...rest} = {}) {
  const counts = {
    repoSkills: 47, linked: 47, pending: 0, pendingActive: 0, skippedRequires: 0, skippedScope: 0,
    outOfScopeLinked: 0, dangling: 0, nonManaged: 999, conflicts: 0, wrongLinks: 0, ...countOverrides,
  };
  return {
    ok, command: 'status', home: 'C:\\Users\\secret\\RAW-HOME', container: 'C:\\Users\\secret\\RAW-CONTAINER',
    repoSkills: 47, profile: 'personal', profileScopes: ['personal', 'work', 'universal'], counts,
    requiresSkipped: [], skippedSkills: [], scopeSkipped: [], outOfScopeLinked: [], dangling: [],
    conflicts: [], wrongLinks: [],
    nonManaged: Array.from({length: 500}, (_, i) => ({name: `RAW-NONMANAGED-${i}`, path: `C:\\secret\\RAW-${i}`})),
    unreadable: null,
    skills: Array.from({length: 500}, (_, i) => ({name: `RAW-SKILL-${i}`, state: 'linked', detail: 'RAW-DETAIL'})),
    ...rest,
  };
}

function linksJson({ok = true, problems = [], warnings = [], ...rest} = {}) {
  return {
    ok, home: 'C:\\Users\\secret\\RAW-HOME', repoSkills: 'C:\\secret\\RAW-SKILLS', layout: 'container',
    skills: 47, nonManaged: ['RAW-LINK-NONMANAGED'], warnings, problems, repoLinks: 0, begun: false,
    failedByWarnings: false, raw: 'RAW-LINKS-FIELD', ...rest,
  };
}

function autoSyncJson({installed = true, recent = {time: NOW_ISO, result: 'up-to-date', reason: ''}, ...rest} = {}) {
  return {
    installed, service: 'AgentSkillsHubAutoSync',
    path: '"C:\\WINDOWS\\System32\\conhost.exe" --headless RAW-TASK-COMMAND-PATH',
    recent, logPath: 'C:\\Users\\secret\\RAW-LOG-PATH', ...rest,
  };
}

/**
 * fake runner：按 runDoctor 实际使用的只读子命令返回 fixture；配置项可覆盖为固定返回或函数。
 * 返回 {runCommand, calls}；未知命令返回退出码 99，让误加的命令显式露出来。
 */
function makeRunner(fx, config = {}) {
  const cfg = {
    gitInside: {status: 0, stdout: 'true\n', stderr: ''},
    head: HEAD,
    branch: 'main',
    dirtyLines: [],
    upstream: 'origin/main',
    countsOut: '0\t0\n',
    hooksPath: '.githooks',
    link: {status: 0, stdout: JSON.stringify(linkJson()), stderr: ''},
    skills: {status: 0, stdout: JSON.stringify(skillsJson()), stderr: ''},
    links: {status: 0, stdout: JSON.stringify(linksJson()), stderr: ''},
    autoSync: {status: 0, stdout: JSON.stringify(autoSyncJson()), stderr: ''},
    verify: {status: 0, stdout: '终验通过：6 项全部为绿\n', stderr: ''},
    ...config,
  };
  const calls = [];

  function respond(spec, call) {
    const value = typeof spec === 'function' ? spec(call) : spec;
    if (value instanceof Error) {
      return {status: null, stdout: '', stderr: '', error: {code: value.code || null, message: value.message}};
    }
    if (typeof value === 'string') return {status: 0, stdout: value, stderr: ''};
    if (!value || typeof value !== 'object') {
      return {status: null, stdout: '', stderr: '', error: {message: 'fake runner: 空返回'}};
    }
    const out = {status: value.status === undefined ? 0 : value.status, stdout: value.stdout ?? '', stderr: value.stderr ?? ''};
    if (value.error !== undefined) out.error = value.error;
    if (value.timedOut !== undefined) out.timedOut = value.timedOut;
    return out;
  }

  function runCommand(command, args, opts = {}) {
    const call = {command, args, opts};
    calls.push(call);
    if (command === 'git') {
      const rest = args.slice(2).filter((a) => a !== '--no-optional-locks');
      if (rest[0] === 'rev-parse' && rest[1] === '--is-inside-work-tree') return respond(cfg.gitInside, call);
      if (rest[0] === 'rev-parse' && rest[1] === '--verify' && rest[2] === 'HEAD') {
        const spec = cfg.headSpec !== undefined
          ? cfg.headSpec
          : cfg.head ? {status: 0, stdout: `${cfg.head}\n`, stderr: ''} : {status: 128, stdout: '', stderr: 'fatal: Needed a single revision'};
        return respond(spec, call);
      }
      if (rest[0] === 'symbolic-ref') {
        const spec = cfg.branchSpec !== undefined
          ? cfg.branchSpec
          : cfg.branch ? {status: 0, stdout: `${cfg.branch}\n`, stderr: ''} : {status: 1, stdout: '', stderr: ''};
        return respond(spec, call);
      }
      if (rest[0] === 'status') {
        const spec = cfg.statusSpec !== undefined
          ? cfg.statusSpec
          : {status: 0, stdout: (cfg.dirtyLines || []).map((l) => `${l}\n`).join(''), stderr: ''};
        return respond(spec, call);
      }
      if (rest[0] === 'config' && rest.includes('core.hooksPath')) {
        const spec = cfg.hooksPathSpec !== undefined
          ? cfg.hooksPathSpec
          : cfg.hooksPath === null || cfg.hooksPath === undefined
            ? {status: 1, stdout: '', stderr: ''}
            : {status: 0, stdout: `${cfg.hooksPath}\n`, stderr: ''};
        return respond(spec, call);
      }
      if (rest[0] === 'rev-parse' && rest.includes('@{u}')) {
        const spec = cfg.upstreamSpec !== undefined
          ? cfg.upstreamSpec
          : cfg.upstream
            ? {status: 0, stdout: `${cfg.upstream}\n`, stderr: ''}
            : {status: 128, stdout: '', stderr: 'fatal: no upstream configured for branch'};
        return respond(spec, call);
      }
      if (rest[0] === 'rev-list') {
        const spec = cfg.countsSpec !== undefined ? cfg.countsSpec : {status: 0, stdout: cfg.countsOut, stderr: ''};
        return respond(spec, call);
      }
      return {status: 99, stdout: '', stderr: `unexpected git call: ${rest.join(' ')}`};
    }
    if (command === process.execPath) {
      const base = path.basename(args[0] || '');
      const map = {
        'link-agents.mjs': cfg.link,
        'bootstrap-skills.mjs': cfg.skills,
        'check-links.mjs': cfg.links,
        'hub-auto-sync.mjs': cfg.autoSync,
        'skill-governance.mjs': cfg.verify,
      };
      if (!(base in map)) return {status: 99, stdout: '', stderr: `unexpected script: ${args.slice(0, 2).join(' ')}`};
      return respond(map[base], call);
    }
    return {status: 99, stdout: '', stderr: `unexpected command: ${command}`};
  }

  return {runCommand, calls};
}

function doctor(fx, runner, opts = {}) {
  return runDoctor({root: fx.root, home: fx.home, now: FIXED_NOW, runCommand: runner.runCommand, ...opts});
}

function stateOf(fx) {
  return readJson(fx.stateFile);
}

function writePriorState(fx, lastVerify) {
  write(fx.stateFile, JSON.stringify({script: 'hub-doctor', version: 1, lastVerify}, null, 2) + '\n');
}

function minutesAgo(mins) {
  return new Date(FIXED_NOW.getTime() - mins * 60000).toISOString();
}

function readOnlyCallsOk(fx, calls) {
  const bad = [];
  for (const c of calls) {
    if (c.command === 'git') {
      const rest = c.args.slice(2).filter((a) => a !== '--no-optional-locks');
      const sub = rest[0];
      const allowed = (sub === 'rev-parse' || sub === 'symbolic-ref' || sub === 'status' || sub === 'rev-list' || (sub === 'config' && rest[1] === '--get'));
      const forbidden = ['fetch', 'merge', 'rebase', 'pull', 'push', 'commit', 'add', 'reset', 'clean', 'checkout', 'switch', 'restore', 'submodule'];
      if (!allowed || forbidden.includes(sub) || rest.includes('--local')) bad.push(`git ${rest.join(' ')}`);
      if (rest.some((a) => /@\{u\}/.test(a) && sub === 'config')) bad.push(`git ${rest.join(' ')}`);
    } else if (c.command === process.execPath) {
      const base = path.basename(c.args[0] || '');
      const rest = c.args.slice(1);
      const expected = {
        'link-agents.mjs': ['status', '--json'],
        'bootstrap-skills.mjs': ['status', '--json'],
        'check-links.mjs': ['--json'],
        'hub-auto-sync.mjs': ['status', '--json', '--home', fx.home, '--repo', fx.root],
        'skill-governance.mjs': ['verify'],
      }[base];
      if (!expected || !deepEq(rest, expected)) bad.push(`${base} ${rest.join(' ')}`);
    } else {
      bad.push(`${c.command} ${c.args.join(' ')}`);
    }
  }
  return bad;
}

// ---------------------------------------------------------------- 开始测试

try {
  test('01', '参数解析、帮助与用法错误', () => {
    const base = parseArgs([]);
    check('01.1 默认关闭全部开关', deepEq(base, {json: false, verify: false, strict: false, noState: false, help: false}));
    check('01.2 全部开关可同时开启', deepEq(
      parseArgs(['--json', '--verify', '--strict', '--no-state']),
      {json: true, verify: true, strict: true, noState: true, help: false}
    ));
    check('01.3 -h / --help 识别', parseArgs(['-h']).help === true && parseArgs(['--help']).help === true);

    const throws = (fn, re) => {
      try { fn(); return false; } catch (e) { return re.test(e.message); }
    };
    check('01.4 未知参数被拒绝', throws(() => parseArgs(['--bogus']), /未知参数/));
    check('01.5 位置参数被拒绝', throws(() => parseArgs(['status']), /位置参数/));
    check('01.6 重复开关被拒绝', throws(() => parseArgs(['--verify', '--verify']), /重复/));

    const capture = (argv) => {
      const out = [];
      const err = [];
      const code = main(argv, {stdout: {write: (s) => out.push(String(s))}, stderr: {write: (s) => err.push(String(s))}});
      return {code, out: out.join(''), err: err.join('')};
    };
    const help = capture(['--help']);
    check('01.7 --help 退出 0', help.code === 0 && help.err === '');
    check('01.8 帮助列出全部选项', ['--json', '--verify', '--strict', '--no-state', '--help'].every((f) => help.out.includes(f)));
    check('01.9 帮助说明退出码', help.out.includes('退出码：0') && help.out.includes('1 有 fail'));
    check('01.10 帮助说明只读/不自动修复边界', help.out.includes('只读') && help.out.includes('不自动修复') && help.out.includes('不 fetch'));
    check('01.11 帮助说明 --verify 成本与 lastVerify', help.out.includes('耗时明显更长') && help.out.includes('lastVerify') && help.out.includes('verify'));
    check('01.12 帮助说明状态文件位置与写入语义', help.out.includes('hub-doctor.state.json') && help.out.includes('原子写入') && help.out.includes('--no-state'));
    const usageErr = capture(['--bogus']);
    check('01.13 用法错误退出 1 且提示用法', usageErr.code === 1 && usageErr.out === '' && usageErr.err.includes('未知参数') && usageErr.err.includes('--help'));
    check('01.14 重复开关在 main 中退出 1', capture(['--json', '--json']).code === 1);
  });

  test('02', '健康状态：JSON 摘要、allowlist、只读命令与人类输出', () => {
    const fx = makeFixture();
    const runner = makeRunner(fx);
    const report = doctor(fx, runner);
    const byId = checksById(report);

    check('02.1 检查项固定为 7 项且顺序稳定', deepEq(report.checks.map((c) => c.id), ['git', 'hooks', 'promptEntries', 'skills', 'links', 'autoSync', 'verify']));
    check('02.2 健康状态只有 verify 为 warn（未传 --verify）', deepEq(report.checks.map((c) => c.status), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'warn']));
    check('02.3 无 fail 即 ok=true，非 strict 退出码 0', report.ok === true && report.strict === false && report.exitCode === 0 && report.status === 'warn');
    check('02.4 counts 汇总准确', deepEq(report.counts, {total: 7, ok: 6, warn: 1, fail: 0, unknown: 0}));
    check('02.5 顶层字段为 allowlist', hasExactKeys(report, ['script', 'version', 'at', 'ok', 'strict', 'exitCode', 'status', 'counts', 'checks', 'lastVerify', 'state']));
    check('02.6 at 来自注入的 now', report.at === NOW_ISO && report.version === 1 && report.script === 'hub-doctor');
    check('02.7 各检查字段严格为 allowlist', Object.entries({
      git: ['id', 'status', 'summary', 'branch', 'head', 'dirty', 'ahead', 'behind'],
      hooks: ['id', 'status', 'summary', 'hooksPath', 'missing'],
      promptEntries: ['id', 'status', 'summary', 'total', 'ready', 'pending', 'skipped', 'errors'],
      skills: ['id', 'status', 'summary', 'counts'],
      links: ['id', 'status', 'summary', 'problems', 'warnings'],
      autoSync: ['id', 'status', 'summary', 'installed', 'recent', 'ageMinutes', 'stale'],
      verify: ['id', 'status', 'summary', 'verified', 'head', 'at'],
    }).every(([id, keys]) => hasExactKeys(byId[id], keys)));
    check('02.8 仓库摘要字段正确', deepEq(
      {branch: byId.git.branch, head: byId.git.head, dirty: byId.git.dirty, ahead: byId.git.ahead, behind: byId.git.behind},
      {branch: 'main', head: '3dcfd1b', dirty: 0, ahead: 0, behind: 0}
    ));
    check('02.9 hooks 摘要字段正确', byId.hooks.hooksPath === '.githooks' && deepEq(byId.hooks.missing, []));
    check('02.10 提示词入口计数正确（skip 视为可选跳过）', deepEq(
      {total: byId.promptEntries.total, ready: byId.promptEntries.ready, pending: byId.promptEntries.pending, skipped: byId.promptEntries.skipped, errors: byId.promptEntries.errors},
      {total: 2, ready: 1, pending: 0, skipped: 1, errors: 0}
    ));
    check('02.11 技能装配只保留 counts 摘要', deepEq(byId.skills.counts, {repoSkills: 47, linked: 47, pending: 0, pendingActive: 0, dangling: 0, conflicts: 0, wrongLinks: 0}) && byId.skills.status === 'ok');
    check('02.12 链接守卫摘要正确', byId.links.status === 'ok' && byId.links.problems === 0 && byId.links.warnings === 0);
    check('02.13 自动同步摘要正确（新鲜 up-to-date 为 ok）', byId.autoSync.status === 'ok' && byId.autoSync.installed === true && deepEq(byId.autoSync.recent, {time: NOW_ISO, result: 'up-to-date'}) && byId.autoSync.ageMinutes === 0 && byId.autoSync.stale === false);
    check('02.14 未 verify 时 lastVerify 为 null 且 verify 为 warn', report.lastVerify === null && byId.verify.verified === false && byId.verify.head === '3dcfd1b' && byId.verify.summary.includes('尚未完整校验'));

    check('02.15 默认写入状态文件', report.state.written === true && report.state.skipped === false && fs.existsSync(fx.stateFile));
    const saved = stateOf(fx);
    check('02.16 状态文件仅保存本次报告摘要（与报告一致）', deepEq(saved, report));
    check('02.17 状态文件顶层字段为 allowlist', hasExactKeys(saved, ['script', 'version', 'at', 'ok', 'strict', 'exitCode', 'status', 'counts', 'checks', 'lastVerify', 'state']));

    const json = checkPayload(report);
    const stateText = fs.readFileSync(fx.stateFile, 'utf8');
    const rawMarkers = [
      'RAW-PATH', 'RAW-RESOLVED', 'RAW-OPENCODE', 'RAW-HOME', 'RAW-REPO', 'RAW-CONTAINER', 'RAW-TASK-COMMAND-PATH',
      'RAW-LOG-PATH', 'RAW-LINK-NONMANAGED', 'RAW-LINKS-FIELD', 'RAW-NONMANAGED-0', 'RAW-SKILL-0', 'RAW-DETAIL',
      'conhost.exe', 'nonManaged"', 'logPath', 'linkTarget', 'resolved"', 'inode', tmpRoot, fx.home, fx.root,
    ];
    check('02.18 stdout 摘要不含原始数组/路径/任务命令行', rawMarkers.every((m) => !json.includes(m)), rawMarkers.filter((m) => json.includes(m)).join(', '));
    check('02.19 状态文件不含原始内容/绝对路径', rawMarkers.every((m) => !stateText.includes(m)));
    check('02.20 JSON 体积有界（500 条原始条目未泄入）', json.length < 20000, `len=${json.length}`);
    check('02.21 sanitizeReason 对凭据/路径整段脱敏（不残留 TEST_ONLY 或路径片段）', (() => {
      const sample = sanitizeReason('Authorization: Bearer TEST_ONLY C:/Program Files/probe', 160);
      const url = sanitizeReason('https://user:supersecret@example.invalid/x.git', 160);
      const token = sanitizeReason('token=abc123 password=xyz', 160);
      const winPath = sanitizeReason('C:\\Users\\me\\repo\\secret', 160);
      const posix = sanitizeReason('/home/me/private/file', 160);
      const plain = sanitizeReason('普通说明 hello', 160);
      return sample === '<已脱敏>' && url === '<已脱敏>' && token === '<已脱敏>' && winPath === '<已脱敏>' &&
        posix === '<已脱敏>' && plain === '普通说明 hello' &&
        !sample.includes('TEST_ONLY') && !sample.includes('Program') && !sample.includes('probe') &&
        !token.includes('abc123') && !url.includes('supersecret') && !winPath.includes('Users');
    })());

    const badCalls = readOnlyCallsOk(fx, runner.calls);
    check('02.22 只调用只读子命令（status/--json/--get/verify 已注入）', badCalls.length === 0, badCalls.join(' | '));
    check('02.23 未调用真实 verify（仅缺省读取 lastVerify）', !runner.calls.some((c) => c.command === process.execPath && path.basename(c.args[0]) === 'skill-governance.mjs'));
    check('02.24 传递给子进程的 home/repo 环境已隔离', runner.calls.filter((c) => c.command === process.execPath).every((c) => c.opts.env.AGENT_ASSET_HOME === fx.home && c.opts.env.AGENT_ASSET_REPO === fx.root));
    check('02.25 自动同步 status 带 --home/--repo', runner.calls.filter((c) => c.command === process.execPath && path.basename(c.args[0]) === 'hub-auto-sync.mjs').every((c) => c.args.includes('--home') && c.args.includes(fx.home) && c.args.includes('--repo') && c.args.includes(fx.root)));

    const human = renderHuman(report);
    check('02.26 人类输出含中文标签与逐项状态', human.includes('[ok] 仓库：') && human.includes('[warn] 完整校验：') && human.includes('提示词入口'));
    check('02.27 人类输出含汇总与退出码', human.includes('汇总：ok 6 / warn 1 / fail 0 / unknown 0') && human.includes('退出码 0'));
    check('02.28 人类输出说明状态文件已写入且不含本机绝对路径', human.includes('状态文件：已原子写入 ~/.agents/local/hub-doctor.state.json') && !human.includes(tmpRoot) && !human.includes(fx.home) && !human.includes(fx.root));
    check('02.29 人类输出简洁有界', human.split('\n').filter((l) => l.trim()).length <= 14, human);
  });

  test('03', '仓库状态：脏、领先、落后、无上游、非 Git 与异常输出', () => {
    const dirtyFx = makeFixture();
    const dirty = doctor(dirtyFx, makeRunner(dirtyFx, {dirtyLines: [' M scripts/a.mjs', '?? notes.txt', 'A  new.txt']}), {noState: true});
    const dirtyGit = checksById(dirty).git;
    check('03.1 脏文件计数为 3 且 git 为 warn', dirtyGit.status === 'warn' && dirtyGit.dirty === 3 && dirtyGit.summary.includes('3 项未提交改动'), JSON.stringify(dirtyGit));
    check('03.2 仅脏工作区不产生 fail（非 strict 退出 0，strict 退出 1）', dirty.exitCode === 0 && dirty.ok === true &&
      doctor(dirtyFx, makeRunner(dirtyFx, {dirtyLines: ['?? x']}), {noState: true, strict: true}).exitCode === 1);

    const abFx = makeFixture();
    // rev-list --left-right --count @{u}...HEAD 输出「落后\t领先」，不能颠倒。
    const ab = doctor(abFx, makeRunner(abFx, {countsOut: '1\t2\n'}), {noState: true});
    const abGit = checksById(ab).git;
    check('03.3 ahead/behind 方向正确（输出 1\\t2 → 落后 1、领先 2）', abGit.ahead === 2 && abGit.behind === 1 && abGit.status === 'warn', JSON.stringify(abGit));
    check('03.4 领先/落后写入摘要', abGit.summary.includes('领先 2、落后 1'), abGit.summary);
    const behindOnly = checksById(doctor(abFx, makeRunner(abFx, {countsOut: '3\t0\n'}), {noState: true})).git;
    check('03.5 仅落后：behind=3、ahead=0、warn', behindOnly.behind === 3 && behindOnly.ahead === 0 && behindOnly.status === 'warn');
    const aheadOnly = checksById(doctor(abFx, makeRunner(abFx, {countsOut: '0\t4\n'}), {noState: true})).git;
    check('03.6 仅领先：ahead=4、behind=0、warn', aheadOnly.ahead === 4 && aheadOnly.behind === 0 && aheadOnly.status === 'warn');
    const synced = checksById(doctor(abFx, makeRunner(abFx, {countsOut: '0\t0\n'}), {noState: true})).git;
    check('03.7 0/0 为 ok 且摘要说明与上游一致', synced.status === 'ok' && synced.summary.includes('与上游一致'));

    const noUpRunner = makeRunner(abFx, {upstream: null});
    const noUp = doctor(abFx, noUpRunner, {noState: true});
    const noUpGit = checksById(noUp).git;
    check('03.8 无 upstream：git warn、ahead/behind 为 null、无异常', noUpGit.status === 'warn' && noUpGit.ahead === null && noUpGit.behind === null && noUpGit.summary.includes('未配置上游'));
    check('03.9 无 upstream 时不调用 rev-list', !noUpRunner.calls.some((c) => c.args.includes('rev-list')));

    const nonGitFx = makeFixture();
    const nonGit = doctor(nonGitFx, makeRunner(nonGitFx, {gitInside: {status: 128, stdout: '', stderr: 'fatal: not a git repository'}}), {noState: true});
    const nonGitCheck = checksById(nonGit).git;
    check('03.10 非 Git 目录：unknown + warn 语义、不抛栈', nonGitCheck.status === 'unknown' && nonGitCheck.branch === null && nonGitCheck.head === null && nonGitCheck.dirty === null && nonGitCheck.summary.includes('仓库状态未知'));
    check('03.11 非 Git 时其余检查仍执行', nonGit.checks.length === 7 && checksById(nonGit).hooks.status === 'ok');
    const nonGitErr = doctor(nonGitFx, makeRunner(nonGitFx, {gitInside: {status: null, stdout: '', stderr: '', error: {code: 'ENOENT', message: 'spawnSync git ENOENT'}}}), {noState: true});
    check('03.12 git 无法执行时安全降级为 unknown', checksById(nonGitErr).git.status === 'unknown' && nonGitErr.checks.length === 7);

    const unbornFx = makeFixture();
    const unborn = checksById(doctor(unbornFx, makeRunner(unbornFx, {headSpec: {status: 128, stdout: '', stderr: 'fatal: Needed a single revision'}}), {noState: true})).git;
    check('03.13 尚无提交的仓库：head=null、warn 且不崩', unborn.status === 'warn' && unborn.head === null && unborn.dirty === 0 && unborn.summary.includes('无法读取 HEAD'), JSON.stringify(unborn));

    const detachedFx = makeFixture();
    const detached = checksById(doctor(detachedFx, makeRunner(detachedFx, {branchSpec: {status: 1, stdout: '', stderr: ''}}), {noState: true})).git;
    check('03.14 分离 HEAD：branch=null、warn 并说明', detached.status === 'warn' && detached.branch === null && detached.head === '3dcfd1b' && detached.summary.includes('分离 HEAD'), JSON.stringify(detached));

    const badCountFx = makeFixture();
    const badCount = checksById(doctor(badCountFx, makeRunner(badCountFx, {countsOut: 'oops\n'}), {noState: true})).git;
    check('03.15 rev-list 输出不可解析时降级为 unknown', badCount.status === 'unknown' && badCount.ahead === null && badCount.behind === null && badCount.summary.includes('上游比较失败'), JSON.stringify(badCount));

    const statusFailFx = makeFixture();
    const statusFail = checksById(doctor(statusFailFx, makeRunner(statusFailFx, {statusSpec: {status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'spawnSync git ETIMEDOUT'}}}), {noState: true})).git;
    check('03.16 git status 超时不崩、dirty=null 且状态 unknown', statusFail.status === 'unknown' && statusFail.dirty === null && statusFail.summary.includes('超时'), JSON.stringify(statusFail));
  });

  test('04', 'hooks 配置与必要钩子文件异常归类', () => {
    const fx = makeFixture();
    const wrongPath = doctor(fx, makeRunner(fx, {hooksPath: '.custom-hooks'}), {noState: true});
    const wrongHooks = checksById(wrongPath).hooks;
    check('04.1 core.hooksPath 非 .githooks → hooks fail、整体 fail、退出 1', wrongHooks.status === 'fail' && wrongPath.ok === false && wrongPath.exitCode === 1);
    check('04.2 摘要与字段报告实际 hooksPath', wrongHooks.hooksPath === '.custom-hooks' && wrongHooks.summary.includes('.custom-hooks') && wrongHooks.summary.includes('.githooks'));

    const unsetFx = makeFixture();
    const unset = checksById(doctor(unsetFx, makeRunner(unsetFx, {hooksPath: null}), {noState: true})).hooks;
    check('04.3 core.hooksPath 未设置 → fail 并提示应为 .githooks', unset.status === 'fail' && unset.hooksPath === null && unset.summary.includes('未设置') && unset.summary.includes('.githooks'), JSON.stringify(unset));

    const secretFx = makeFixture();
    const secret = doctor(secretFx, makeRunner(secretFx, {hooksPath: 'C:\\Users\\secret\\HOOKS-PATH-MARKER'}), {noState: true});
    const secretHooks = checksById(secret).hooks;
    check('04.4 非 .githooks 的绝对路径不复述原文（hooksPath=null）', secretHooks.status === 'fail' && secretHooks.hooksPath === null && secretHooks.summary.includes('不是受支持') && !checkPayload(secret).includes('HOOKS-PATH-MARKER') && !checkPayload(secret).includes('secret'), JSON.stringify(secretHooks));

    const missingFx = makeFixture({hooks: ['post-merge', 'post-rewrite']});
    const missing = checksById(doctor(missingFx, makeRunner(missingFx), {noState: true})).hooks;
    check('04.5 缺少必要钩子文件 → fail 并列出缺失项', missing.status === 'fail' && deepEq(missing.missing, ['pre-push', 'post-checkout']) && missing.summary.includes('缺少钩子文件') && missing.summary.includes('pre-push'), JSON.stringify(missing));

    const dirHookFx = makeFixture({hooks: ['pre-push', 'post-checkout', 'post-rewrite']});
    fs.mkdirSync(path.join(dirHookFx.root, '.githooks', 'post-merge'));
    const dirHook = checksById(doctor(dirHookFx, makeRunner(dirHookFx), {noState: true})).hooks;
    check('04.6 钩子路径是目录不算存在', dirHook.status === 'fail' && deepEq(dirHook.missing, ['post-merge']));

    const probeFx = makeFixture();
    const probeFail = doctor(probeFx, makeRunner(probeFx, {hooksPathSpec: {status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'spawnSync git ETIMEDOUT'}}}), {noState: true});
    const probeHooks = checksById(probeFail).hooks;
    check('04.7 git config 读取失败 → hooks unknown、不崩且不误报 ok', probeHooks.status === 'unknown' && probeHooks.hooksPath === null && probeHooks.summary.includes('无法读取 core.hooksPath') && probeHooks.summary.includes('超时'), JSON.stringify(probeHooks));
    check('04.8 hooks 非 fail 时整体不因该项失败', probeFail.ok === true && probeFail.exitCode === 0);
  });

  test('05', '提示词入口：就绪/跳过/待处理/冲突/坏输出', () => {
    const fx = makeFixture();
    const runnerFor = (link) => makeRunner(fx, {link});

    const pending = doctor(fx, runnerFor({status: 0, stdout: JSON.stringify(linkJson({
      ok: true,
      entries: [
        {tool: 'agents', rel: '.agents/AGENTS.md', action: 'none', required: true},
        {tool: 'codex', rel: '.codex/AGENTS.md', action: 'replace', required: true, reason: '实体文件'},
      ],
      errors: [],
    })), stderr: ''}), {noState: true});
    const pendingCheck = checksById(pending).promptEntries;
    check('05.1 待处理入口（replace/create）→ warn 并点名', pendingCheck.status === 'warn' && pendingCheck.pending === 1 && pendingCheck.ready === 1 && pendingCheck.summary.includes('待处理') && pendingCheck.summary.includes('codex'), JSON.stringify(pendingCheck));
    check('05.2 仅待处理时不产生 fail；strict 下退出 1', pending.ok === true && pending.exitCode === 0 &&
      doctor(fx, runnerFor({status: 0, stdout: JSON.stringify(linkJson({entries: [{tool: 'codex', action: 'create', required: true}]}))}), {noState: true, strict: true}).exitCode === 1);

    const conflictOut = JSON.stringify(linkJson({
      ok: false,
      entries: [{tool: 'agents', rel: '.agents/AGENTS.md', action: 'error', required: true, path: 'C:\\secret\\RAW-CONFLICT-PATH', reason: '入口是目录（绝不删目录）'}],
      errors: [{path: 'C:\\secret\\RAW-CONFLICT-PATH', reason: '入口是目录（绝不删目录）'}],
    }));
    const conflict = doctor(fx, runnerFor({status: 0, stdout: conflictOut, stderr: ''}), {noState: true});
    const conflictCheck = checksById(conflict).promptEntries;
    check('05.3 冲突/错误入口 → fail、整体退出 1', conflictCheck.status === 'fail' && conflictCheck.errors === 1 && conflict.ok === false && conflict.exitCode === 1 && conflictCheck.summary.includes('冲突/错误'), JSON.stringify(conflictCheck));
    check('05.4 冲突摘要不泄露子进程原始路径', !checkPayload(conflict).includes('RAW-CONFLICT-PATH') && conflictCheck.summary.includes('agents'));

    const nonzeroHealthy = "{\"ok\":true,\"entries\":[{\"tool\":\"agents\",\"action\":\"none\",\"required\":true}],\"errors\":[]}";
    const nonzero = doctor(fx, runnerFor({status: 2, stdout: nonzeroHealthy, stderr: ''}), {noState: true});
    const nonzeroCheck = checksById(nonzero).promptEntries;
    check('05.3b 非零退出 + 合法健康 JSON → 仍 fail 且不信任其内容', nonzeroCheck.status === 'fail' && nonzeroCheck.total === 0 && nonzeroCheck.ready === 0 && nonzeroCheck.summary.includes('退出码 2') && nonzeroCheck.summary.includes('不信任') && nonzero.exitCode === 1, JSON.stringify(nonzeroCheck));
    const nonzeroConflict = doctor(fx, runnerFor({status: 2, stdout: conflictOut, stderr: ''}), {noState: true});
    check('05.3c 非零退出 + 冲突 JSON → fail 只报退出码，不误报条目计数', checksById(nonzeroConflict).promptEntries.status === 'fail' && checksById(nonzeroConflict).promptEntries.errors === 0 && checksById(nonzeroConflict).promptEntries.summary.includes('退出码 2'));

    const okFalse = doctor(fx, runnerFor({status: 0, stdout: JSON.stringify(linkJson({ok: false, entries: [{tool: 'agents', action: 'none', required: true}], errors: []})), stderr: ''}), {noState: true});
    check('05.5 来源 ok=false（即使 entries 正常）→ fail', checksById(okFalse).promptEntries.status === 'fail' && checksById(okFalse).promptEntries.summary.includes('ok=false'));
    const okMissing = doctor(fx, runnerFor({status: 0, stdout: JSON.stringify({entries: [{tool: 'agents', action: 'none'}], errors: []}), stderr: ''}), {noState: true});
    const okString = doctor(fx, runnerFor({status: 0, stdout: JSON.stringify({ok: 'true', entries: [{tool: 'agents', action: 'none'}], errors: []}), stderr: ''}), {noState: true});
    check('05.5b 缺少 ok 或 ok 非布尔 → fail（不接受“看起来正常”）', checksById(okMissing).promptEntries.status === 'fail' && checksById(okMissing).promptEntries.summary.includes('ok 不是布尔值') &&
      checksById(okString).promptEntries.status === 'fail' && checksById(okString).promptEntries.summary.includes('ok 不是布尔值'), JSON.stringify(checksById(okString).promptEntries));
    const errorsBadShape = doctor(fx, runnerFor({status: 0, stdout: JSON.stringify({ok: true, entries: [{tool: 'agents', action: 'none'}], errors: 'nope'}), stderr: ''}), {noState: true});
    check('05.5c errors 非数组 → fail 说明格式', checksById(errorsBadShape).promptEntries.status === 'fail' && checksById(errorsBadShape).promptEntries.summary.includes('errors 不是数组'));

    const skipRequired = doctor(fx, runnerFor({status: 0, stdout: JSON.stringify(linkJson({entries: [{tool: 'zcode', rel: '.zcode/AGENTS.md', action: 'skip', required: true, reason: '目录不存在'}]})), stderr: ''}), {noState: true});
    check('05.6 skip（工具目录不存在，link-agents 设计允许）不误报 fail/warn', checksById(skipRequired).promptEntries.status === 'ok' && checksById(skipRequired).promptEntries.skipped === 1);

    const badJson = doctor(fx, runnerFor({status: 0, stdout: '{not json', stderr: ''}), {noState: true});
    check('05.7 坏 JSON → promptEntries fail 且其余检查照常', checksById(badJson).promptEntries.status === 'fail' && checksById(badJson).promptEntries.summary.includes('无法解析') && checksById(badJson).links.status === 'ok' && badJson.checks.length === 7);

    const timeout = doctor(fx, runnerFor({status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'spawnSync ETIMEDOUT'}}), {noState: true});
    check('05.8 子进程超时 → fail 并说明超时，不崩', checksById(timeout).promptEntries.status === 'fail' && checksById(timeout).promptEntries.summary.includes('超时'));

    const empty = doctor(fx, runnerFor({status: 0, stdout: '', stderr: 'something on stderr'}), {noState: true});
    check('05.9 stdout 为空 → fail 并说明', checksById(empty).promptEntries.status === 'fail' && checksById(empty).promptEntries.summary.includes('stdout 为空'));

    const throwing = doctor(fx, makeRunner(fx, {link: () => { throw new Error('runner boom'); }}), {noState: true});
    check('05.10 runner 抛异常 → 转 fail 摘要，不冒泡、不复述异常原文', checksById(throwing).promptEntries.status === 'fail' && checksById(throwing).promptEntries.summary.includes('无法执行') && !checkPayload(throwing).includes('runner boom'));

    const badShape = doctor(fx, runnerFor({status: 0, stdout: JSON.stringify({ok: true, entries: 'nope'}), stderr: ''}), {noState: true});
    check('05.11 entries 非数组 → fail 说明格式', checksById(badShape).promptEntries.status === 'fail' && checksById(badShape).promptEntries.summary.includes('entries 不是数组'));

    const unknownAction = doctor(fx, runnerFor({status: 0, stdout: JSON.stringify(linkJson({entries: [{tool: 'agents', action: 'weird'}]})), stderr: ''}), {noState: true});
    check('05.12 未知 action → fail 而默默略过', checksById(unknownAction).promptEntries.status === 'fail' && checksById(unknownAction).promptEntries.summary.includes('无法识别'));

    const missingFx = makeFixture();
    fs.unlinkSync(path.join(missingFx.root, 'scripts', 'link-agents.mjs'));
    const missingRunner = makeRunner(missingFx);
    const missing = doctor(missingFx, missingRunner, {noState: true});
    check('05.13 缺少 link-agents 脚本 → fail 且不调用该脚本', checksById(missing).promptEntries.status === 'fail' && checksById(missing).promptEntries.summary.includes('缺少 scripts/link-agents.mjs') && !missingRunner.calls.some((c) => c.command === process.execPath && path.basename(c.args[0]) === 'link-agents.mjs'));
  });

  test('06', '技能装配：pending 仅展示，pendingActive/dangling/conflicts/wrongLinks 与 ok 判定', () => {
    const fx = makeFixture();
    const runner = (skills) => makeRunner(fx, {skills});
    const run = (skills, opts = {}) => doctor(fx, runner(skills), {noState: true, ...opts});

    const cases = [
      ['pendingActive', '待处理(激活)'], ['dangling', '悬空链接'], ['conflicts', '冲突'], ['wrongLinks', '错链'],
    ];
    for (const [key, label] of cases) {
      const report = run({status: 0, stdout: JSON.stringify(skillsJson({counts: {[key]: 2}})), stderr: ''});
      const c = checksById(report).skills;
      check(`06.1 ${key}=2 → skills fail、退出 1 并说明「${label} 2」`, c.status === 'fail' && c.counts[key] === 2 && c.summary.includes(`${label} 2`) && report.ok === false && report.exitCode === 1, JSON.stringify(c));
    }

    const legalTrim = run({status: 0, stdout: JSON.stringify(skillsJson({counts: {pending: 2, pendingActive: 0, skippedRequires: 2, skippedScope: 1}})), stderr: ''});
    const legalCheck = checksById(legalTrim).skills;
    check('06.1b pending=2（scope/requires 合法裁剪计入 skipped、pendingActive=0、ok=true）→ ok，不误报', legalCheck.status === 'ok' && legalCheck.counts.pending === 2 && legalCheck.counts.pendingActive === 0 && legalCheck.summary.includes('待处理总数 2') && legalCheck.summary.includes('仅展示') && legalTrim.ok === true && legalTrim.exitCode === 0, JSON.stringify(legalCheck));
    const pendingAndActive = run({status: 0, stdout: JSON.stringify(skillsJson({counts: {pending: 3, pendingActive: 1, skippedRequires: 2}})), stderr: ''});
    const paCheck = checksById(pendingAndActive).skills;
    check('06.1c pending=3 且 pendingActive=1 → fail（只看激活待处理）', paCheck.status === 'fail' && paCheck.counts.pending === 3 && paCheck.counts.pendingActive === 1 && paCheck.summary.includes('待处理(激活) 1') && pendingAndActive.exitCode === 1, JSON.stringify(paCheck));

    const sourceOkFalse = run({status: 0, stdout: JSON.stringify(skillsJson({ok: false})), stderr: ''});
    check('06.2 来源 ok=false（counts 全 0）→ fail', checksById(sourceOkFalse).skills.status === 'fail' && checksById(sourceOkFalse).skills.summary.includes('ok=false'));

    const badJson = run({status: 0, stdout: 'not-json{', stderr: ''});
    check('06.3 坏 JSON → skills fail 且不崩', checksById(badJson).skills.status === 'fail' && checksById(badJson).skills.summary.includes('无法解析') && badJson.checks.length === 7);

    const arrayJson = run({status: 0, stdout: '[]', stderr: ''});
    check('06.4 顶层数组 → skills fail 说明格式', checksById(arrayJson).skills.status === 'fail' && checksById(arrayJson).skills.summary.includes('无法解析'));

    const badCount = run({status: 0, stdout: JSON.stringify(skillsJson({counts: {pending: '0'}})), stderr: ''});
    check('06.5 counts 字段类型非法（字符串 0）→ fail', checksById(badCount).skills.status === 'fail' && checksById(badCount).skills.summary.includes('pending') && checksById(badCount).skills.counts === null);

    const missingCount = run({status: 0, stdout: JSON.stringify((() => { const j = skillsJson(); delete j.counts.dangling; return j; })()), stderr: ''});
    check('06.6 counts 缺字段 → fail 并指明 dangling', checksById(missingCount).skills.status === 'fail' && checksById(missingCount).skills.summary.includes('dangling'));

    const nonzero = run({status: 2, stdout: JSON.stringify(skillsJson()), stderr: 'err'});
    check('06.7 退出码非 0（即使 JSON 看起来正常）→ fail', checksById(nonzero).skills.status === 'fail' && checksById(nonzero).skills.summary.includes('退出码 2') && nonzero.exitCode === 1);

    const timeout = run({status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'spawnSync ETIMEDOUT'}});
    check('06.8 超时 → skills fail 并说明', checksById(timeout).skills.status === 'fail' && checksById(timeout).skills.summary.includes('超时'));

    const missingFx = makeFixture();
    fs.unlinkSync(path.join(missingFx.root, 'scripts', 'bootstrap-skills.mjs'));
    const missingRunner = makeRunner(missingFx);
    const missing = doctor(missingFx, missingRunner, {noState: true});
    check('06.9 缺少 bootstrap-skills 脚本 → fail 且不调用该脚本', checksById(missing).skills.status === 'fail' && checksById(missing).skills.summary.includes('缺少 scripts/bootstrap-skills.mjs') && !missingRunner.calls.some((c) => c.command === process.execPath && path.basename(c.args[0]) === 'bootstrap-skills.mjs'));

    const okReport = run({status: 0, stdout: JSON.stringify(skillsJson()), stderr: ''});
    check('06.10 正常 counts → skills ok', checksById(okReport).skills.status === 'ok' && checksById(okReport).skills.counts.repoSkills === 47);
  });

  test('07', '链接守卫：ok/warnings/problems/坏输出', () => {
    const fx = makeFixture();
    const run = (links, opts = {}) => doctor(fx, makeRunner(fx, {links}), {noState: true, ...opts});

    const withWarnings = run({status: 0, stdout: JSON.stringify(linksJson({warnings: [{kind: 'x', message: 'RAW-WARNING-MARKER'}]})), stderr: ''});
    const wc = checksById(withWarnings).links;
    check('07.1 warnings 只计数不阻断（沿用 check-links 语义）', wc.status === 'ok' && wc.problems === 0 && wc.warnings === 1 && wc.summary.includes('1 条非阻断警告') && !checkPayload(withWarnings).includes('RAW-WARNING-MARKER'));

    const problems = Array.from({length: 5}, (_, i) => ({kind: 'missing', message: `缺少链接 ${i}：C:\\secret\\RAW-LINK-PROBLEM-${i}`}));
    const bad = run({status: 0, stdout: JSON.stringify(linksJson({ok: false, problems, warnings: [{kind: 'w', message: 'x'}]})), stderr: ''});
    const bc = checksById(bad).links;
    check('07.2 problems 非空/ok=false → fail 且退出 1', bc.status === 'fail' && bc.problems === 5 && bc.warnings === 1 && bad.exitCode === 1 && bad.ok === false);
    check('07.3 失败只给问题/警告计数，不复述 problems 原文', !('details' in bc) && !checkPayload(bad).includes('RAW-LINK-PROBLEM') && !checkPayload(bad).includes('缺少链接'));
    check('07.4 输出不含原始 problems 路径或错误对象', !checkPayload(bad).includes('secret') && !checkPayload(bad).includes('"message"'));

    const okTrueButProblems = run({status: 0, stdout: JSON.stringify(linksJson({ok: true, problems: [{message: 'm'}]})), stderr: ''});
    check('07.5 ok=true 但 problems 非空 → 仍 fail', checksById(okTrueButProblems).links.status === 'fail' && checksById(okTrueButProblems).links.problems === 1);

    const falseNoProblems = run({status: 0, stdout: JSON.stringify(linksJson({ok: false, problems: []})), stderr: ''});
    check('07.6 ok=false（无 problems）→ fail 并注明来源 ok=false', checksById(falseNoProblems).links.status === 'fail' && checksById(falseNoProblems).links.summary.includes('ok=false'));

    const nonzeroOk = run({status: 1, stdout: JSON.stringify(linksJson()), stderr: ''});
    check('07.7 退出码非 0（即使 JSON ok）→ fail', checksById(nonzeroOk).links.status === 'fail' && checksById(nonzeroOk).links.summary.includes('退出码 1'));

    const badJson = run({status: 1, stdout: 'oops{', stderr: ''});
    check('07.8 坏 JSON → links fail、摘要含退出码', checksById(badJson).links.status === 'fail' && checksById(badJson).links.summary.includes('无法解析') && checksById(badJson).links.summary.includes('退出码 1'));

    const badShape = run({status: 0, stdout: JSON.stringify({ok: true, problems: 'nope', warnings: []}), stderr: ''});
    check('07.9 problems 非数组 → fail 说明格式', checksById(badShape).links.status === 'fail' && checksById(badShape).links.summary.includes('problems'));

    const timeout = run({status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'ETIMEDOUT'}});
    check('07.10 超时 → links fail 说明超时', checksById(timeout).links.status === 'fail' && checksById(timeout).links.summary.includes('超时'));

    const missingFx = makeFixture();
    fs.unlinkSync(path.join(missingFx.root, 'scripts', 'check-links.mjs'));
    const missing = doctor(missingFx, makeRunner(missingFx), {noState: true});
    check('07.11 缺少 check-links 脚本 → links fail', checksById(missing).links.status === 'fail' && checksById(missing).links.summary.includes('缺少 scripts/check-links.mjs'));

    const missingOk = run({status: 0, stdout: JSON.stringify({problems: [], warnings: []}), stderr: ''});
    check('07.12 缺少 ok 字段 → links fail 说明格式（不默认 ok）', checksById(missingOk).links.status === 'fail' && checksById(missingOk).links.summary.includes('ok 或 problems'));
    const nonBoolOk = run({status: 0, stdout: JSON.stringify({ok: 'true', problems: [], warnings: []}), stderr: ''});
    check('07.13 ok 非布尔（字符串 "true"）→ links fail', checksById(nonBoolOk).links.status === 'fail' && checksById(nonBoolOk).links.summary.includes('ok 或 problems'));
    const badWarnings = run({status: 0, stdout: JSON.stringify({ok: true, problems: [], warnings: {}}), stderr: ''});
    check('07.14 warnings 非数组 → links fail 说明格式', checksById(badWarnings).links.status === 'fail' && checksById(badWarnings).links.summary.includes('warnings 不是数组'));
    const nonzero2 = run({status: 2, stdout: JSON.stringify(linksJson()), stderr: ''});
    check('07.15 退出码 2 + 合法 ok JSON → links fail 并给出退出码', checksById(nonzero2).links.status === 'fail' && checksById(nonzero2).links.summary.includes('退出码 2') && nonzero2.exitCode === 1);
  });

  test('08', '自动同步：未安装/无记录/结果分类/超期/清洗', () => {
    const fx = makeFixture();
    const run = (autoSync, opts = {}) => doctor(fx, makeRunner(fx, {autoSync}), {noState: true, ...opts});
    const auto = (spec, opts) => checksById(run(spec, opts)).autoSync;
    const spec = (obj) => ({status: 0, stdout: JSON.stringify(obj), stderr: ''});

    const notInstalled = auto(spec(autoSyncJson({installed: false, recent: null})));
    check('08.1 未安装 → warn、installed=false、不算 fail（退出 0）', notInstalled.status === 'warn' && notInstalled.installed === false && notInstalled.recent === null && notInstalled.summary.includes('未安装') && run(spec(autoSyncJson({installed: false, recent: null}))).exitCode === 0);

    const leftover = auto(spec(autoSyncJson({installed: false, recent: {time: minutesAgo(10), result: 'up-to-date', reason: ''}})));
    check('08.2 未安装但留有旧记录：warn，并报告旧记录时间/结果', leftover.status === 'warn' && leftover.installed === false && leftover.recent.time === minutesAgo(10) && leftover.recent.result === 'up-to-date' && leftover.summary.includes('未安装'));

    const noRecord = auto(spec(autoSyncJson({installed: true, recent: null})));
    check('08.3 已安装但无记录 → warn、recent=null', noRecord.status === 'warn' && noRecord.installed === true && noRecord.recent === null && noRecord.summary.includes('尚无同步记录') && noRecord.ageMinutes === null && noRecord.stale === null);

    const updated = auto(spec(autoSyncJson({recent: {time: NOW_ISO, result: 'updated', reason: ''}})));
    check('08.4 结果 updated（新鲜）→ ok', updated.status === 'ok' && updated.recent.result === 'updated' && updated.summary.includes('已成功更新'));

    const skipped = auto(spec(autoSyncJson({recent: {time: NOW_ISO, result: 'skipped-dirty', reason: '来源自由文本-RAW-DIRTY-REASON'}})));
    check('08.5 跳过（skipped-dirty）→ warn 并按 result 映射固定 reason（不复述来源文本）', skipped.status === 'warn' && skipped.recent.result === 'skipped-dirty' && skipped.recent.reason === '工作区有未提交改动或未跟踪文件' && skipped.summary.includes('skipped-dirty') && skipped.summary.includes('原因：工作区有未提交改动或未跟踪文件') && !checkPayload(skipped).includes('RAW-DIRTY-REASON'));

    for (const result of ['skipped-no-repo', 'skipped-no-upstream', 'skipped-busy', 'skipped-hooks', 'skipped-diverged', 'network-error', 'merge-failed']) {
      const c = auto(spec(autoSyncJson({recent: {time: NOW_ISO, result, reason: 'x'}})));
      check(`08.6 ${result} → warn 并保留 result`, c.status === 'warn' && c.recent.result === result && c.summary.includes(result) && c.summary.includes('未成功'), JSON.stringify(c));
    }

    const unknownResult = auto(spec(autoSyncJson({recent: {time: NOW_ISO, result: 'weird-result', reason: ''}})));
    check('08.7 未识别结果值 → warn、result 置空且不回显未知结果文本', unknownResult.status === 'warn' && unknownResult.recent.result === null && unknownResult.recent.reason === '结果值不在已知集合内' && unknownResult.summary.includes('未识别') && !checkPayload(unknownResult).includes('weird-result'));

    const missingResult = auto(spec(autoSyncJson({recent: {time: NOW_ISO, result: '', reason: ''}})));
    check('08.8 结果缺失 → warn', missingResult.status === 'warn' && missingResult.recent.result === null && missingResult.summary.includes('未成功'));

    const stale151 = auto(spec(autoSyncJson({recent: {time: minutesAgo(151), result: 'up-to-date', reason: ''}})));
    check('08.9 超过 150 分钟（151）→ warn、stale=true、ageMinutes=151、提示「可能超期」', stale151.status === 'warn' && stale151.stale === true && stale151.ageMinutes === 151 && stale151.summary.includes('可能超期'), JSON.stringify(stale151));
    const at150 = auto(spec(autoSyncJson({recent: {time: minutesAgo(150), result: 'up-to-date', reason: ''}})));
    check('08.10 恰好 150 分钟不算超期 → ok、stale=false', at150.status === 'ok' && at150.stale === false && at150.ageMinutes === 150);
    const fresh = auto(spec(autoSyncJson({recent: {time: minutesAgo(20), result: 'up-to-date', reason: ''}})));
    check('08.11 20 分钟前 up-to-date → ok、ageMinutes=20', fresh.status === 'ok' && fresh.ageMinutes === 20 && fresh.stale === false && fresh.summary.includes('已是最新'));

    const staleError = auto(spec(autoSyncJson({recent: {time: minutesAgo(200), result: 'network-error', reason: 'fetch 超时'}})));
    check('08.12 超期且网络错 → warn 同时包含结果/固定原因/超期', staleError.status === 'warn' && staleError.stale === true && staleError.recent.reason === 'git fetch 失败或超时' && staleError.summary.includes('network-error') && staleError.summary.includes('git fetch 失败或超时') && staleError.summary.includes('可能超期'));

    const badTime = auto(spec(autoSyncJson({recent: {time: 'not-a-date', result: 'up-to-date', reason: ''}})));
    check('08.13 时间无法解析 → warn、ageMinutes/stale 为 null', badTime.status === 'warn' && badTime.ageMinutes === null && badTime.stale === null && badTime.summary.includes('无法解析'), JSON.stringify(badTime));

    const rawReason = "Authorization: Bearer TEST_ONLY C:/Program Files/probe token=RAW-TOKEN-VALUE https://user:supersecret@example.invalid/repo.git C:\\Users\\secret\\RAW-REASON-PATH";
    const leakyRunner = makeRunner(fx, {autoSync: spec(autoSyncJson({recent: {time: NOW_ISO, result: 'network-error', reason: rawReason}}))});
    const leaky = doctor(fx, leakyRunner);
    const leakyAuto = checksById(leaky).autoSync;
    const leakyJson = checkPayload(leaky);
    const leakyState = fs.readFileSync(fx.stateFile, 'utf8');
    const rawFragments = ['Authorization', 'Bearer', 'TEST_ONLY', 'Program Files', 'probe', 'RAW-TOKEN-VALUE', 'supersecret', 'example.invalid', 'RAW-REASON-PATH', 'fatal: unable'];
    check('08.14 来源 reason 自由文本完全不进入报告/状态（含 Authorization Bearer 反例）', leakyAuto.status === 'warn' && rawFragments.every((m) => !leakyJson.includes(m) && !leakyState.includes(m)), rawFragments.filter((m) => leakyJson.includes(m) || leakyState.includes(m)).join(', '));
    check('08.14b 报告的 reason 仅为按 network-error 映射的固定说明', leakyAuto.recent.reason === 'git fetch 失败或超时' && leakyAuto.summary.includes('原因：git fetch 失败或超时') && !leakyJson.includes('"reason": "fatal'), JSON.stringify(leakyAuto.recent));

    const hugeReason = `${'长原因-RAW-HUGE '.repeat(300)}tailmarker`;
    const huge = auto(spec(autoSyncJson({recent: {time: NOW_ISO, result: 'skipped-busy', reason: hugeReason}})));
    check('08.15 超长 reason 不复制、摘要体积有界且为固定说明', huge.recent.reason === '仓库有锁、进行中的 Git 操作或状态变化' && huge.recent.reason.length <= 160 && huge.summary.length < 700 && !checkPayload(huge).includes('tailmarker') && !checkPayload(huge).includes('RAW-HUGE'));

    const badInstalled = auto(spec({installed: 'yes', recent: null}));
    check('08.16 installed 非布尔 → unknown 说明格式，不崩', badInstalled.status === 'unknown' && badInstalled.installed === null && badInstalled.summary.includes('installed 不是布尔值'));
    const missingInstalled = auto(spec({recent: null}));
    check('08.16b 缺少 installed → unknown（不会误判为未安装或成功）', missingInstalled.status === 'unknown' && missingInstalled.installed === null && missingInstalled.summary.includes('installed 不是布尔值'));

    const nonzeroHealthy = spec(autoSyncJson({recent: {time: NOW_ISO, result: 'up-to-date', reason: ''}}));
    const nonzeroAuto = auto({...nonzeroHealthy, status: 2});
    check('08.16c 非零退出 + 合法健康 JSON → unknown、绝不 ok', nonzeroAuto.status === 'unknown' && nonzeroAuto.installed === null && nonzeroAuto.recent === null && nonzeroAuto.summary.includes('退出码 2') && nonzeroAuto.summary.includes('不信任'), JSON.stringify(nonzeroAuto));
    const badShapes = [
      ['recent 为字符串', {installed: true, recent: 'RAW-RECENT-STRING'}],
      ['recent 为数组', {installed: true, recent: []}],
      ['recent.time 为数字', {installed: true, recent: {time: 123, result: 'up-to-date'}}],
      ['recent.result 为数字', {installed: true, recent: {time: NOW_ISO, result: 7}}],
      ['recent.reason 为对象', {installed: true, recent: {time: NOW_ISO, result: 'up-to-date', reason: {x: 1}}}],
    ];
    for (const [label, payload] of badShapes) {
      const c = auto(spec(payload));
      check(`08.16d ${label} → unknown 说明格式、不回显原文`, c.status === 'unknown' && c.installed === null && c.recent === null && c.summary.includes('状态格式无法识别') && !checkPayload(c).includes('RAW-RECENT-STRING'));
    }
    const noRecentField = auto(spec({installed: true}));
    check('08.16e installed=true 但缺 recent 字段 → 按无记录 warn', noRecentField.status === 'warn' && noRecentField.recent === null && noRecentField.summary.includes('尚无同步记录'));
    const secretResult = auto(spec(autoSyncJson({recent: {time: NOW_ISO, result: 'Bearer TEST_ONLY', reason: ''}})));
    check('08.16f 未知 result 文本同样不回显（置空并 warn）', secretResult.status === 'warn' && secretResult.recent.result === null && !checkPayload(secretResult).includes('TEST_ONLY') && secretResult.summary.includes('未识别'), JSON.stringify(secretResult.recent));

    const badJson = run({status: 0, stdout: 'not-json', stderr: ''});
    check('08.17 坏 JSON → autoSync unknown，不使整体 fail', checksById(badJson).autoSync.status === 'unknown' && checksById(badJson).autoSync.summary.includes('无法解析') && badJson.ok === true && badJson.exitCode === 0);

    const timeout = auto({status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'ETIMEDOUT'}});
    check('08.18 超时 → autoSync unknown 并说明超时', timeout.status === 'unknown' && timeout.summary.includes('超时'));

    const missingFx = makeFixture();
    fs.unlinkSync(path.join(missingFx.root, 'scripts', 'hub-auto-sync.mjs'));
    const missingRunner = makeRunner(missingFx);
    const missing = doctor(missingFx, missingRunner, {noState: true});
    check('08.19 缺少 hub-auto-sync 脚本 → unknown，不崩', checksById(missing).autoSync.status === 'unknown' && checksById(missing).autoSync.summary.includes('缺少 scripts/hub-auto-sync.mjs') && missing.ok === true);

    const cmdCheckFx = makeFixture();
    const cmdRunner = makeRunner(cmdCheckFx);
    doctor(cmdCheckFx, cmdRunner, {noState: true});
    const syncCall = cmdRunner.calls.find((c) => c.command === process.execPath && path.basename(c.args[0]) === 'hub-auto-sync.mjs');
    check('08.20 调用 hub-auto-sync 仅用 status --json --home/--repo', !!syncCall && deepEq(syncCall.args.slice(1), ['status', '--json', '--home', cmdCheckFx.home, '--repo', cmdCheckFx.root]));
    check('08.21 未传递 service/path/logPath 原始字段', !('service' in checksById(doctor(cmdCheckFx, makeRunner(cmdCheckFx), {noState: true})).autoSync) && !checkPayload(doctor(cmdCheckFx, makeRunner(cmdCheckFx), {noState: true})).includes('RAW-TASK-COMMAND-PATH'));
  });

  test('09', '--verify 通过/失败、lastVerify 记录与再次读取', () => {
    const fx = makeFixture();
    const verboseStdout = `RAW-VERIFY-OUTPUT-MARKER\n${'x'.repeat(20000)}\n终验通过：6 项全部为绿\n`;
    const passRunner = makeRunner(fx, {verify: {status: 0, stdout: verboseStdout, stderr: ''}});
    const pass = doctor(fx, passRunner, {verify: true});
    const passCheck = checksById(pass).verify;
    check('09.1 --verify 通过 → verify ok、verified=true', passCheck.status === 'ok' && passCheck.verified === true && passCheck.head === '3dcfd1b' && passCheck.at === NOW_ISO);
    check('09.2 干净树通过后 lastVerify 记录 HEAD/时间/ok/clean/reusable', deepEq(pass.lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: true, reusable: true}));
    check('09.3 通过后状态文件记录 lastVerify 且不保存 verify 全文', deepEq(stateOf(fx).lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: true, reusable: true}) && !fs.readFileSync(fx.stateFile, 'utf8').includes('RAW-VERIFY-OUTPUT-MARKER'));
    check('09.4 通过时整体退出 0', pass.exitCode === 0 && pass.ok === true);

    const verifyCall = passRunner.calls.find((c) => c.command === process.execPath && path.basename(c.args[0]) === 'skill-governance.mjs');
    check('09.5 verify 子进程以 verify 参数在 root 执行', !!verifyCall && deepEq(verifyCall.args.slice(1), ['verify']) && verifyCall.opts.cwd === fx.root);
    check('09.6 verify 超时预算较长（≥10 分钟）且 windowsHide 由默认 runner 负责', !!verifyCall && verifyCall.opts.timeoutMs >= 10 * 60 * 1000, verifyCall ? String(verifyCall.opts.timeoutMs) : 'no call');
    check('09.7 verify 子进程环境：保留隔离 home，剔除 AGENT_ASSET_REPO（与 hub-maintenance 一致）', !!verifyCall && verifyCall.opts.env.AGENT_ASSET_HOME === fx.home && verifyCall.opts.env.AGENT_ASSET_REPO === undefined);

    const againRunner = makeRunner(fx);
    const again = doctor(fx, againRunner);
    const againCheck = checksById(again).verify;
    check('09.8 未传 --verify 时读取状态：HEAD 相同且 ok → verify ok', againCheck.status === 'ok' && againCheck.verified === true && againCheck.at === NOW_ISO && again.lastVerify.ok === true);
    check('09.9 未传 --verify 不调用 verify 子进程', !againRunner.calls.some((c) => c.command === process.execPath && path.basename(c.args[0]) === 'skill-governance.mjs'));
    check('09.10 通过后非 strict 与 strict 都退出 0', again.exitCode === 0 && doctor(fx, makeRunner(fx), {strict: true}).exitCode === 0);
    check('09.11 再次运行后状态文件保留 lastVerify（含 clean/reusable）', deepEq(stateOf(fx).lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: true, reusable: true}));

    const failFx = makeFixture();
    const failRunner = makeRunner(failFx, {verify: {
      status: 1,
      stdout: `勾选失败 RAW-FAIL-STDOUT\n${'y'.repeat(3000)}\n`,
      stderr: 'fatal: C:\\Users\\secret\\RAW-FAIL-STDERR-PATH token=RAW-FAIL-TOKEN\n',
    }});
    const fail = doctor(failFx, failRunner, {verify: true});
    const failCheck = checksById(fail).verify;
    check('09.12 --verify 失败 → verify fail、整体 fail、退出 1', failCheck.status === 'fail' && failCheck.verified === false && fail.ok === false && fail.exitCode === 1);
    check('09.13 失败摘要与字段记录退出码', failCheck.summary.includes('未通过') && failCheck.summary.includes('退出码 1') && failCheck.exitCode === 1 && failCheck.timedOut === false);
    check('09.14 失败 lastVerify 记录 ok=false、clean/reusable 与固定原因码', fail.lastVerify.ok === false && fail.lastVerify.head === HEAD && fail.lastVerify.at === NOW_ISO && fail.lastVerify.clean === true && fail.lastVerify.reusable === false && fail.lastVerify.reason === 'exit-1' && hasExactKeys(fail.lastVerify, ['head', 'at', 'ok', 'clean', 'reusable', 'reason']));
    const failJson = checkPayload(fail);
    const failStateText = fs.readFileSync(failFx.stateFile, 'utf8');
    check('09.15 失败输出/状态不泄露 verify stdout/stderr 原文、路径或凭据', !failJson.includes('RAW-FAIL-STDERR-PATH') && !failJson.includes('RAW-FAIL-TOKEN') && !failJson.includes('RAW-FAIL-STDOUT') && !failJson.includes('y'.repeat(50)) && !failStateText.includes('RAW-FAIL-STDERR-PATH') && !failStateText.includes('RAW-FAIL-TOKEN') && !failStateText.includes('RAW-FAIL-STDOUT') && !failStateText.includes('y'.repeat(50)));
    check('09.16 失败检查仅保留退出码/超时等小型事实（无可变工具输出字段）', keysWithin(failCheck, ['id', 'status', 'summary', 'verified', 'head', 'at', 'exitCode', 'timedOut']) && failCheck.exitCode === 1 && failCheck.timedOut === false && !('details' in failCheck));
    check('09.17 失败后状态文件 lastVerify.ok=false', stateOf(failFx).lastVerify.ok === false);

    const afterFailRunner = makeRunner(failFx);
    const afterFail = doctor(failFx, afterFailRunner);
    check('09.18 上次失败后未传 --verify → verify warn（不判 ok）', checksById(afterFail).verify.status === 'warn' && afterFail.lastVerify.ok === false && checksById(afterFail).verify.summary.includes('上次完整校验未通过'));
    check('09.19 上次失败后非 strict 退出 0、strict 退出 1', afterFail.exitCode === 0 && afterFail.ok === true && doctor(failFx, makeRunner(failFx), {strict: true}).exitCode === 1);

    const timeoutFx = makeFixture();
    const timeout = doctor(timeoutFx, makeRunner(timeoutFx, {verify: {status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'spawnSync ETIMEDOUT'}}}), {verify: true});
    const timeoutCheck = checksById(timeout).verify;
    check('09.20 --verify 超时 → fail、timedOut=true、说明限时', timeoutCheck.status === 'fail' && timeoutCheck.timedOut === true && timeoutCheck.summary.includes('超时') && timeoutCheck.summary.includes('15 分钟'), JSON.stringify(timeoutCheck));
    check('09.21 超时记录 lastVerify.ok=false/reason=timeout', timeout.lastVerify.ok === false && timeout.lastVerify.reason === 'timeout' && timeout.lastVerify.reusable === false && timeout.exitCode === 1);

    const missingFx = makeFixture();
    fs.unlinkSync(path.join(missingFx.root, 'tools', 'skill-governance.mjs'));
    const missingRunner = makeRunner(missingFx);
    const missing = doctor(missingFx, missingRunner, {verify: true});
    check('09.22 缺少 verify 脚本 → fail、不调用 verify 子进程、记录失败', checksById(missing).verify.status === 'fail' && checksById(missing).verify.summary.includes('缺少 tools/skill-governance.mjs') && missing.lastVerify.ok === false && !missingRunner.calls.some((c) => c.command === process.execPath && path.basename(c.args[0]) === 'skill-governance.mjs'));
  });

  test('10', '未 verify 时旧 lastVerify 判定、损坏状态与 --no-state', () => {
    const fx = makeFixture();

    const mismatchRunner = makeRunner(fx);
    const mismatch = doctor(fx, mismatchRunner);
    check('10.1 无状态且未传 --verify → verify warn、lastVerify=null', checksById(mismatch).verify.status === 'warn' && mismatch.lastVerify === null && checksById(mismatch).verify.verified === false);
    check('10.2 首次运行写入有效状态（lastVerify=null）', fs.existsSync(fx.stateFile) && stateOf(fx).lastVerify === null && stateOf(fx).at === NOW_ISO);

    writePriorState(fx, {head: OTHER_HEAD, at: '2026-12-24T00:00:00.000Z', ok: true});
    const other = doctor(fx, makeRunner(fx));
    const otherCheck = checksById(other).verify;
    check('10.3 lastVerify 的 HEAD 与当前不一致 → warn、不判 ok', otherCheck.status === 'warn' && otherCheck.verified === false && otherCheck.summary.includes('不一致') && otherCheck.at === '2026-12-24T00:00:00.000Z', JSON.stringify(otherCheck));
    check('10.4 不一致时保留旧 lastVerify（旧记录缺 clean/reusable 按不可复用归一）', deepEq(other.lastVerify, {head: OTHER_HEAD, at: '2026-12-24T00:00:00.000Z', ok: true, clean: false, reusable: false}) && deepEq(stateOf(fx).lastVerify, other.lastVerify));
    check('10.5 仅 verify 警告时非 strict 退出 0、strict 退出 1', other.exitCode === 0 && other.ok === true && doctor(fx, makeRunner(fx), {strict: true}).exitCode === 1);

    writePriorState(fx, {head: HEAD, at: NOW_ISO, ok: false, clean: true, reusable: false, reason: 'exit-1'});
    const failed = doctor(fx, makeRunner(fx));
    check('10.6 lastVerify.ok=false → warn（即使 HEAD 相同且记录 clean）', checksById(failed).verify.status === 'warn' && failed.lastVerify.ok === false && failed.lastVerify.reason === 'exit-1' && checksById(failed).verify.summary.includes('上次完整校验未通过') && renderHuman(failed).includes('退出码 1'));

    writePriorState(fx, {head: HEAD.slice(0, 7), at: NOW_ISO, ok: true, clean: true, reusable: true});
    const shortHead = doctor(fx, makeRunner(fx));
    check('10.7 可复用 lastVerify 使用 ≥7 位缩写 SHA 与当前 HEAD 前缀一致 → ok', checksById(shortHead).verify.status === 'ok' && shortHead.lastVerify.ok === true && shortHead.lastVerify.reusable === true);
    check('10.8 缩写 SHA 命中后 strict 退出 0', doctor(fx, makeRunner(fx), {strict: true}).exitCode === 0);

    writePriorState(fx, {head: HEAD.toUpperCase(), at: NOW_ISO, ok: true, clean: true, reusable: true});
    check('10.9 大写 SHA 归一化后匹配', checksById(doctor(fx, makeRunner(fx))).verify.status === 'ok');

    // 损坏 JSON：按无状态处理，随后写回有效状态。
    write(fx.stateFile, '{oops not json');
    const corrupt = doctor(fx, makeRunner(fx));
    check('10.10 旧状态损坏 JSON → 不崩，按无状态处理', checksById(corrupt).verify.status === 'warn' && corrupt.lastVerify === null && corrupt.ok === true);
    check('10.11 损坏状态被有效报告覆盖', stateOf(fx).at === NOW_ISO && Array.isArray(stateOf(fx).checks) && stateOf(fx).checks.length === 7);

    // lastVerify 含非法/超长/额外字段：只保留 allowlist，旧格式无 clean/reusable 不复用。
    write(fx.stateFile, JSON.stringify({
      lastVerify: {ok: true, head: 'not-a-sha', at: 'x'.repeat(1000), reason: 'RAW-STATE-REASON', extra: 'RAW-EXTRA'},
      huge: 'RAW-TOP-HUGE',
    }));
    const badLv = doctor(fx, makeRunner(fx));
    check('10.12 非法 lastVerify（head 非 SHA）被丢弃，不泄露原始状态', badLv.lastVerify === null && checksById(badLv).verify.status === 'warn' && !checkPayload(badLv).includes('RAW-STATE-REASON') && !checkPayload(badLv).includes('RAW-EXTRA') && !checkPayload(badLv).includes('RAW-TOP-HUGE'));

    write(fx.stateFile, JSON.stringify({
      lastVerify: {ok: true, head: HEAD, at: '2026-12-24T00:00:00.000Z', reason: 'C:\\Users\\secret\\RAW-LV-REASON-PATH', raw: 'RAW-LV-RAW'},
    }));
    const sanitizedLv = doctor(fx, makeRunner(fx));
    check('10.13 旧 lastVerify 仅保留 allowlist，自由文本 reason 被丢弃、缺 clean/reusable 归一为 false', hasExactKeys(sanitizedLv.lastVerify, ['head', 'at', 'ok', 'clean', 'reusable']) && sanitizedLv.lastVerify.clean === false && sanitizedLv.lastVerify.reusable === false && !('reason' in sanitizedLv.lastVerify) && sanitizedLv.lastVerify.ok === true &&
      !checkPayload(sanitizedLv).includes('RAW-LV-RAW') && !checkPayload(sanitizedLv).includes('RAW-LV-REASON'));
    check('10.14 旧格式缺 clean/reusable 的记录不被当作已验证（即使 HEAD 相同且 ok）', checksById(sanitizedLv).verify.status === 'warn' && checksById(sanitizedLv).verify.summary.includes('未标记为干净工作树通过') && sanitizedLv.exitCode === 0);

    write(fx.stateFile, JSON.stringify({
      lastVerify: {ok: false, head: HEAD, at: NOW_ISO, clean: true, reusable: true, reason: 'C:\\secret\\RAW-REASON-CODE', extra: 'RAW-LV-EXTRA'},
    }));
    const weirdReason = doctor(fx, makeRunner(fx));
    check('10.14b 非固定原因码被丢弃，且失败记录的 reusable 被强制为 false', weirdReason.lastVerify.ok === false && weirdReason.lastVerify.reusable === false && !('reason' in weirdReason.lastVerify) && !checkPayload(weirdReason).includes('RAW-REASON-CODE') && !checkPayload(weirdReason).includes('RAW-LV-EXTRA') && checksById(weirdReason).verify.status === 'warn');

    write(fx.stateFile, JSON.stringify({lastVerify: {ok: true, head: HEAD, clean: true, reusable: true}}));
    const noAt = doctor(fx, makeRunner(fx));
    check('10.14c 缺合法时间戳的“可复用”记录不被复用', noAt.lastVerify.at === null && noAt.lastVerify.reusable === false && checksById(noAt).verify.status === 'warn');

    // 状态文件是目录：读按无状态、写失败只在 state 字段标注，不影响检查结论。
    const dirFx = makeFixture();
    fs.mkdirSync(dirFx.stateFile, {recursive: true});
    const dirReport = doctor(dirFx, makeRunner(dirFx));
    check('10.15 状态路径不可写（是目录）→ 不崩，state.written=false', dirReport.state.written === false && dirReport.state.skipped === false && typeof dirReport.state.error === 'string' && dirReport.checks.length === 7);
    check('10.16 状态写入失败不改变检查退出码与 ok', dirReport.ok === true && dirReport.exitCode === 0);
    check('10.17 状态写入失败原因不含本机绝对路径', !dirReport.state.error.includes(tmpRoot) && !dirReport.state.error.includes(dirFx.home) && dirReport.state.error.length <= 160, dirReport.state.error);

    // --no-state：不新建、不覆盖，但仍只读旧 lastVerify。
    const noStateFx = makeFixture();
    const noStateRunner = makeRunner(noStateFx);
    const noState = doctor(noStateFx, noStateRunner, {verify: true, noState: true});
    check('10.18 --no-state + --verify 通过也不写文件', noState.state.written === false && noState.state.skipped === true && noState.lastVerify.ok === true && !fs.existsSync(noStateFx.stateFile));
    check('10.19 --no-state 报告仍显示 verify ok 与 lastVerify 的 clean/reusable', checksById(noState).verify.status === 'ok' && deepEq(noState.lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: true, reusable: true}));

    const keepFx = makeFixture();
    const prior = {head: HEAD, at: '2026-12-24T00:00:00.000Z', ok: true, clean: true, reusable: true};
    writePriorState(keepFx, prior);
    const before = fs.readFileSync(keepFx.stateFile);
    const mtimeBefore = fs.statSync(keepFx.stateFile).mtimeMs;
    const readOnly = doctor(keepFx, makeRunner(keepFx), {noState: true});
    const after = fs.readFileSync(keepFx.stateFile);
    check('10.20 --no-state 不覆盖已有状态文件（字节不变）', before.equals(after) && fs.statSync(keepFx.stateFile).mtimeMs === mtimeBefore);
    check('10.21 --no-state 仍读取旧 lastVerify 判定 verify ok', checksById(readOnly).verify.status === 'ok' && readOnly.state.skipped === true && readOnly.lastVerify.ok === true);
    check('10.22 --no-state 人类输出明确未写入', renderHuman(readOnly).includes('状态文件：未写入（--no-state）') && !readOnly.state.written);

    // 两次运行替换状态而非追加。
    const twiceFx = makeFixture();
    const at1 = doctor(twiceFx, makeRunner(twiceFx), {now: new Date('2026-12-25T00:00:00Z')});
    const lines1 = fs.readFileSync(twiceFx.stateFile, 'utf8').split('\n').length;
    const at2 = doctor(twiceFx, makeRunner(twiceFx), {now: new Date('2026-12-25T01:00:00Z')});
    const text2 = fs.readFileSync(twiceFx.stateFile, 'utf8');
    check('10.23 重复运行只保留最新报告，不追加日志', at1.at === '2026-12-25T00:00:00.000Z' && at2.at === '2026-12-25T01:00:00.000Z' && readJson(twiceFx.stateFile).at === at2.at && text2.split('\n').length === lines1 && !text2.includes(at1.at));
  });

  test('11', '--strict 退出码与 unknown 的处理', () => {
    const fx = makeFixture();
    const warnOnly = doctor(fx, makeRunner(fx));
    const strictWarn = doctor(fx, makeRunner(fx), {strict: true});
    check('11.1 仅 warn：普通退出 0、strict 退出 1', warnOnly.exitCode === 0 && strictWarn.exitCode === 1);
    check('11.2 strict 下 ok 字段仍只表示无 fail', strictWarn.ok === true && strictWarn.strict === true && strictWarn.counts.fail === 0 && strictWarn.counts.warn === 1);
    check('11.3 strict 人类输出标注严格模式与退出码', renderHuman(strictWarn).includes('严格模式（warn 计为失败）') && renderHuman(strictWarn).includes('退出码 1'));

    const failFx = makeFixture({hooks: []});
    const failReport = doctor(failFx, makeRunner(failFx), {noState: true});
    const failStrict = doctor(failFx, makeRunner(failFx), {noState: true, strict: true});
    check('11.4 有 fail 时普通/strict 都退出 1 且 ok=false', failReport.exitCode === 1 && failStrict.exitCode === 1 && failReport.ok === false && failStrict.ok === false);

    // 只有 unknown（没有 warn/fail）时，strict 也不应为未知项返回 1。
    const unknownFx = makeFixture();
    writePriorState(unknownFx, {head: HEAD, at: NOW_ISO, ok: true, clean: true, reusable: true});
    const unknownRunner = makeRunner(unknownFx, {
      hooksPathSpec: {status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'git config timeout'}},
      autoSync: {status: 0, stdout: 'bad json', stderr: ''},
    });
    const unknownReport = doctor(unknownFx, unknownRunner, {strict: true});
    check('11.5 仅 unknown（2 项）+ 其余 ok：counts 与 strict 退出 0', deepEq(unknownReport.counts, {total: 7, ok: 5, warn: 0, fail: 0, unknown: 2}) && unknownReport.exitCode === 0 && unknownReport.ok === true, JSON.stringify(unknownReport.counts));
    check('11.6 聚合 status 在仅 unknown 时为 unknown', unknownReport.status === 'unknown' && unknownReport.strict === true);
    check('11.7 unknown 项不产生 fail/warn 计数', checksById(unknownReport).hooks.status === 'unknown' && checksById(unknownReport).autoSync.status === 'unknown');
  });

  test('12', 'CLI 冒烟：临时复制仓库 + 桩脚本（JSON/人类/verify 状态/参数错误）', () => {
    const base = path.join(tmpRoot, 'cli-smoke');
    const repo = path.join(base, 'repo');
    const cliHome = path.join(base, 'home');
    const markFile = path.join(base, 'verify-mark.log');
    fs.mkdirSync(path.join(repo, 'scripts'), {recursive: true});
    fs.mkdirSync(path.join(repo, 'tools'), {recursive: true});
    fs.mkdirSync(path.join(repo, '.githooks'), {recursive: true});
    fs.mkdirSync(cliHome, {recursive: true});
    fs.copyFileSync(DOCTOR, path.join(repo, 'scripts', 'hub-doctor.mjs'));
    for (const name of REQUIRED_HOOKS) write(path.join(repo, '.githooks', name), '#!/bin/sh\n');
    write(path.join(repo, 'scripts', 'link-agents.mjs'), [
      "process.stdout.write(JSON.stringify({ok:true,repo:'RAW-LINK-MARKER',entries:[{tool:'agents',rel:'.agents/AGENTS.md',action:'none',required:true,path:'C:\\\\secret\\\\RAW-PATH-MARKER'}],errors:[]})+'\\n');",
      '',
    ].join('\n'));
    write(path.join(repo, 'scripts', 'bootstrap-skills.mjs'), [
      "process.stdout.write(JSON.stringify({ok:true,counts:{repoSkills:1,linked:1,pending:0,pendingActive:0,dangling:0,conflicts:0,wrongLinks:0},nonManaged:['RAW-SKILLS-MARKER'],skills:[{name:'RAW-SKILLS-RAW'}]})+'\\n');",
      '',
    ].join('\n'));
    write(path.join(repo, 'scripts', 'check-links.mjs'), [
      "process.stdout.write(JSON.stringify({ok:true,problems:[],warnings:[],raw:'RAW-LINKS-MARKER'})+'\\n');",
      '',
    ].join('\n'));
    write(path.join(repo, 'scripts', 'hub-auto-sync.mjs'), [
      "process.stdout.write(JSON.stringify({installed:true,service:'stub',path:'RAW-SYNC-PATH',logPath:'RAW-SYNC-LOG',recent:{time:new Date().toISOString(),result:'up-to-date',reason:''}})+'\\n');",
      '',
    ].join('\n'));
    write(path.join(repo, 'tools', 'skill-governance.mjs'), [
      "import fs from 'node:fs';",
      "if (process.argv[2] !== 'verify') { process.stderr.write('unexpected args\\n'); process.exit(9); }",
      "fs.appendFileSync(process.env.HUB_DOCTOR_TEST_VERIFY_MARK, `verify:${process.env.HUB_DOCTOR_TEST_VERIFY_EXIT || '0'}\\n`);",
      "process.stdout.write(process.env.HUB_DOCTOR_TEST_VERIFY_EXIT === '2' ? 'stub verify failed C:\\\\secret\\\\RAW-VERIFY-PATH token=RAW-VERIFY-TOKEN ' + 'z'.repeat(3000) + '\\n' : 'stub verify ok\\n');",
      "process.exit(Number(process.env.HUB_DOCTOR_TEST_VERIFY_EXIT || 0));",
      '',
    ].join('\n'));
    write(path.join(repo, 'README.md'), '# cli smoke fixture\n');

    // 临时 git 仓库的所有写入统一走隔离环境：清除外部 Git 覆盖，禁用系统/全局配置，只留空配置文件。
    const baseEnv = () => isolatedEnv(cliHome, {HUB_DOCTOR_TEST_VERIFY_MARK: markFile});
    const git = (args) => spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8', env: baseEnv(), windowsHide: true, timeout: 20000});
    const init = spawnSync('git', ['init', '-q'], {cwd: repo, encoding: 'utf8', env: baseEnv(), windowsHide: true, timeout: 20000});
    let gitOk = init.status === 0;
    let gitPrecheck = '';
    if (gitOk) {
      // 写入任何临时仓库内容前，确认 toplevel 与 absolute-git-dir 都落在这个临时仓库内。
      const top = git(['rev-parse', '--show-toplevel']);
      const absGitDir = git(['rev-parse', '--absolute-git-dir']);
      const topReal = realOrNull((top.stdout || '').trim());
      const gitDirReal = realOrNull((absGitDir.stdout || '').trim());
      const repoReal = realOrNull(repo);
      const tmpRootReal = realOrNull(tmpRoot) || tmpRoot;
      const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
      gitOk = top.status === 0 && absGitDir.status === 0 && !!topReal && !!gitDirReal && !!repoReal &&
        samePath(topReal, repoReal) && isWithinPath(tmpRootReal, topReal) && isWithinPath(tmpRootReal, gitDirReal) &&
        isWithinPath(repoReal, gitDirReal);
      if (!gitOk) gitPrecheck = `top=${top.stdout || top.stderr} gitDir=${absGitDir.stdout || absGitDir.stderr}`;
    }
    if (gitOk) {
      const sym = git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
      // 显式列出可写路径，不把整个目录/宿主配置无防护地 add -A。
      const add = git(['add', '--', '.githooks', 'scripts', 'tools', 'README.md']);
      const commit = git(['-c', 'user.name=Hub Doctor Test', '-c', 'user.email=doctor@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture']);
      const cfg = git(['config', 'core.hooksPath', '.githooks']);
      gitOk = sym.status === 0 && add.status === 0 && commit.status === 0 && cfg.status === 0;
      if (!gitOk) gitPrecheck = `sym=${sym.status} add=${add.status} commit=${commit.stderr} cfg=${cfg.status}`;
    }
    if (!gitOk) {
      check('12.0 需要 git 才能在临时仓库冒烟', false, `git init/commit 失败：${gitPrecheck || init.stderr || init.error?.message || ''}`);
      return;
    }
    const head = git(['rev-parse', 'HEAD']).stdout.trim();
    const cli = (args, extraEnv = {}) => {
      const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'hub-doctor.mjs'), ...args], {
        cwd: repo, env: {...baseEnv(), ...extraEnv}, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 16 * 1024 * 1024,
      });
      return {code: r.status, out: r.stdout || '', err: r.stderr || '', error: r.error || null};
    };
    const stateFile = path.join(cliHome, STATE_REL);
    const rawCliMarkers = ['RAW-LINK-MARKER', 'RAW-PATH-MARKER', 'RAW-SKILLS-MARKER', 'RAW-SKILLS-RAW', 'RAW-LINKS-MARKER', 'RAW-SYNC-PATH', 'RAW-SYNC-LOG', 'RAW-SKILLS', tmpRoot, cliHome, repo];

    const json1 = cli(['--json', '--no-state']);
    let report1 = null;
    try { report1 = JSON.parse(json1.out); } catch { /* 下面断言会报 */ }
    check('12.1 CLI --json --no-state 退出 0 且 stdout 只有合法 JSON', json1.code === 0 && json1.error === null && report1 !== null && json1.out.trim().startsWith('{') && json1.out.trim().endsWith('}') && json1.err === '', `${json1.err}\n${json1.out.slice(0, 300)}`);
    check('12.2 CLI JSON 含预期检查项且无 fail', report1 !== null && deepEq(report1.checks.map((c) => c.id), ['git', 'hooks', 'promptEntries', 'skills', 'links', 'autoSync', 'verify']) && report1.ok === true && report1.counts.fail === 0);
    const by1 = report1 ? checksById(report1) : {};
    check('12.3 CLI 在临时 git 仓库读到分支/HEAD/干净工作区，无上游为 warn', by1.git?.branch === 'main' && by1.git?.head === head.slice(0, 7) && by1.git?.dirty === 0 && by1.git?.status === 'warn' && by1.git.summary.includes('未配置上游'), JSON.stringify(by1.git));
    check('12.4 CLI 桩 JSON 经摘要有界输出，不含原始标记/本机路径', report1 !== null && rawCliMarkers.every((m) => !json1.out.includes(m)), report1 ? rawCliMarkers.filter((m) => json1.out.includes(m)).join(', ') : 'no json');
    check('12.5 CLI --no-state 不创建状态文件', !fs.existsSync(stateFile) && report1?.state?.skipped === true && report1?.state?.written === false);

    const human1 = cli(['--no-state']);
    check('12.6 CLI 人类输出简洁中文、退出 0、stderr 为空', human1.code === 0 && human1.err === '' && human1.out.includes('[ok] 钩子：') && human1.out.includes('汇总：') && human1.out.includes('状态文件：未写入（--no-state）') && !human1.out.includes(tmpRoot) && !human1.out.includes(cliHome), `${human1.err}\n${human1.out}`);
    check('12.7 CLI 人类输出仍不含原始桩标记', rawCliMarkers.every((m) => !human1.out.includes(m)));

    // --verify 通过：写入状态与 lastVerify；不把 verify 全文带出。
    const verifyPass = cli(['--verify', '--json']);
    let passReport = null;
    try { passReport = JSON.parse(verifyPass.out); } catch { /* 断言 */ }
    const passById = passReport ? checksById(passReport) : {};
    check('12.8 CLI --verify 通过：退出 0、verify ok、lastVerify 记录 HEAD/clean/reusable', verifyPass.code === 0 && passById.verify?.status === 'ok' && passById.verify?.verified === true && passReport?.lastVerify?.ok === true && passReport?.lastVerify?.head === head && passReport?.lastVerify?.clean === true && passReport?.lastVerify?.reusable === true && passReport?.lastVerify?.at === verifyPass.out.match(/"at": "([^"]+)"/)?.[1], verifyPass.err);
    check('12.9 CLI --verify 写入隔离 home 的状态文件（默认路径，含 clean/reusable）', fs.existsSync(stateFile) && readJson(stateFile).lastVerify.ok === true && readJson(stateFile).lastVerify.head === head && readJson(stateFile).lastVerify.clean === true && readJson(stateFile).lastVerify.reusable === true && passReport?.state?.written === true);
    check('12.10 CLI --verify 只运行一次桩 verify 且输出/状态不含 RAW-VERIFY-MARKER', fs.existsSync(markFile) && fs.readFileSync(markFile, 'utf8').trim() === 'verify:0' && !verifyPass.out.includes('RAW-VERIFY-MARKER') && !fs.readFileSync(stateFile, 'utf8').includes('RAW-VERIFY-MARKER'));
    check('12.11 CLI --verify 输出/状态不含桩原始标记与绝对路径', rawCliMarkers.every((m) => !verifyPass.out.includes(m) && !fs.readFileSync(stateFile, 'utf8').includes(m)), rawCliMarkers.filter((m) => verifyPass.out.includes(m) || fs.readFileSync(stateFile, 'utf8').includes(m)).join(', '));

    // 再运行不带 --verify：从状态文件读 lastVerify，不再执行 verify。
    const readBack = cli(['--json']);
    let readReport = null;
    try { readReport = JSON.parse(readBack.out); } catch { /* 断言 */ }
    check('12.12 CLI 再次运行不带 --verify：verify 从状态读为 ok、退出 0', readBack.code === 0 && readReport !== null && checksById(readReport).verify.status === 'ok' && checksById(readReport).verify.verified === true && readReport.lastVerify.head === head);
    check('12.13 CLI 再次运行未重复调用 verify 桩', fs.readFileSync(markFile, 'utf8').trim() === 'verify:0');

    // --verify 失败：退出 1，记录 ok=false；随后不带 --verify 只 warn（退出 0）。
    const verifyFail = cli(['--verify', '--json'], {HUB_DOCTOR_TEST_VERIFY_EXIT: '2'});
    let failReport = null;
    try { failReport = JSON.parse(verifyFail.out); } catch { /* 断言 */ }
    check('12.14 CLI --verify 失败：退出 1、JSON 仍合法、verify fail', verifyFail.code === 1 && failReport !== null && checksById(failReport).verify.status === 'fail' && failReport.ok === false && failReport.exitCode === 1 && readJson(stateFile).lastVerify.ok === false, verifyFail.err);
    check('12.15 CLI verify 失败不 dump 子进程输出（不含路径/凭据/长行）', !verifyFail.out.includes('RAW-VERIFY-PATH') && !verifyFail.out.includes('RAW-VERIFY-TOKEN') && !verifyFail.out.includes('stub verify failed') && !verifyFail.out.includes('z'.repeat(50)) && verifyFail.out.length < 6000 && checksById(failReport).verify.summary.includes('退出码 2'), verifyFail.out);
    const afterFail = cli(['--json']);
    check('12.16 CLI 失败后不带 --verify：退出 0、verify warn', afterFail.code === 0 && (() => { try { return checksById(JSON.parse(afterFail.out)).verify.status === 'warn'; } catch { return false; } })());
    const strictAfterFail = cli(['--json', '--strict']);
    let strictFailReport = null;
    try { strictFailReport = JSON.parse(strictAfterFail.out); } catch { /* 断言 */ }
    check('12.17 CLI --strict 下 warn 使退出 1 且 ok 仍为 true', strictAfterFail.code === 1 && strictFailReport !== null && strictFailReport.ok === true && strictFailReport.strict === true && strictFailReport.exitCode === 1);

    // 参数错误与帮助不读写状态。
    const before = fs.existsSync(stateFile) ? fs.readFileSync(stateFile) : null;
    const unknownFlag = cli(['--bogus']);
    check('12.18 CLI 未知参数退出 1、stdout 为空且有用法提示', unknownFlag.code === 1 && unknownFlag.out === '' && unknownFlag.err.includes('未知参数'));
    const helpOut = spawnSync(process.execPath, [path.join(repo, 'scripts', 'hub-doctor.mjs'), '--help'], {cwd: repo, env: baseEnv(), encoding: 'utf8', windowsHide: true, timeout: 30000});
    check('12.19 CLI --help 退出 0、不触碰状态文件并列出选项', helpOut.status === 0 && helpOut.stdout.includes('--verify') && helpOut.stdout.includes('--no-state') && helpOut.stdout.includes('hub-doctor.state.json'));
    const after = fs.existsSync(stateFile) ? fs.readFileSync(stateFile) : null;
    check('12.20 CLI 参数错误/--help 不修改已有状态文件', (before === null && after === null) || (before !== null && after !== null && before.equals(after)));

    // 外部 Git 环境覆盖（GIT_DIR/GIT_WORK_TREE/索引/对象/配置）不得改变 doctor 的探测目标或写入位置。
    const sentinelConfig = path.join(base, 'hostile.gitconfig');
    fs.writeFileSync(sentinelConfig, '[core]\n\thooksPath = /RAW-HOSTILE-HOOKS\n');
    const hostileEnv = {
      GIT_DIR: path.join(base, 'hostile.git-dir'),
      GIT_WORK_TREE: repo,
      GIT_INDEX_FILE: path.join(base, 'hostile.index'),
      GIT_COMMON_DIR: path.join(base, 'hostile-common'),
      GIT_OBJECT_DIRECTORY: path.join(base, 'hostile-objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(base, 'hostile-alts'),
      GIT_CEILING_DIRECTORIES: path.join(base, 'hostile-ceiling'),
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/RAW-HOSTILE-PARAM'",
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/RAW-HOSTILE-HOOKS',
      GIT_CONFIG_GLOBAL: sentinelConfig,
    };
    const hostile = cli(['--json', '--no-state'], hostileEnv);
    let hostileReport = null;
    try { hostileReport = JSON.parse(hostile.out); } catch { /* 断言 */ }
    const hostileById = hostileReport ? checksById(hostileReport) : {};
    check('12.21 CLI 在外部 GIT_DIR/GIT_CONFIG* 覆盖下仍只读临时仓库（分支/HEAD/干净/hooks 正常）', hostile.code === 0 && hostileReport !== null && hostileById.git?.branch === 'main' && hostileById.git?.head === head.slice(0, 7) && hostileById.git?.dirty === 0 && hostileById.hooks?.status === 'ok' && hostileById.hooks?.hooksPath === '.githooks' && !hostile.out.includes('RAW-HOSTILE'), `${hostile.err}\n${hostile.out.slice(0, 500)}`);
    check('12.22 外部 Git 覆盖未产生外部仓库/索引文件，临时仓库仍干净', !fs.existsSync(path.join(base, 'hostile.git-dir')) && !fs.existsSync(path.join(base, 'hostile-common')) && !fs.existsSync(path.join(base, 'hostile-objects')) && !fs.existsSync(path.join(base, 'hostile.index')) && git(['status', '--porcelain', '--', '.']).stdout.trim() === '');
  });

  test('13', '导出函数的默认边界与纯判定细节', () => {
    const fx = makeFixture();
    const runner = makeRunner(fx);
    const report = doctor(fx, runner, {noState: true, now: () => FIXED_NOW});
    check('13.1 now 可传函数且 at 仍为 ISO', report.at === NOW_ISO);

    const withStateRunner = makeRunner(fx);
    const first = doctor(fx, withStateRunner);
    check('13.2 runDoctor 默认写入状态、--no-state 不写（API 级）', fs.existsSync(fx.stateFile) && first.state.written === true);
    const bytes = fs.readFileSync(fx.stateFile);
    const noStateReport = doctor(fx, makeRunner(fx), {noState: true});
    check('13.3 API noState 不改变已有状态文件', bytes.equals(fs.readFileSync(fx.stateFile)) && noStateReport.state.written === false && noStateReport.state.skipped === true);

    const before = report.exitCode;
    const invalidNow = (() => { try { doctor(fx, makeRunner(fx), {noState: true, now: new Date('not-a-date')}); return 'no-error'; } catch (e) { return e.message; } })();
    check('13.4 非法 now 在 runDoctor 抛出明确错误（CLI 会捕获转退出 1）', invalidNow.includes('now 不是合法时间'), String(invalidNow));
    check('13.5 正常报告不受前面断言影响', before === 0 && report.ok === true && report.checks.length === 7);
  });

  test('14', 'lastVerify 可复用条件：仅干净工作树、HEAD 未变、执行前后均干净', () => {
    // A. 脏工作树 verify 通过 → 之后清洁同 HEAD 不复用。
    const fxDirty = makeFixture();
    const dirtyPassRunner = makeRunner(fxDirty, {dirtyLines: ['?? dirty-before-verify.txt']});
    const dirtyPass = doctor(fxDirty, dirtyPassRunner, {verify: true});
    const dirtyPassCheck = checksById(dirtyPass).verify;
    check('14.1 脏工作树 --verify 通过：命令成功但不标记可复用（warn）', dirtyPassCheck.status === 'warn' && dirtyPassCheck.verified === false && dirtyPassCheck.summary.includes('执行前工作树有 1 项改动') && dirtyPassCheck.summary.includes('不能作为干净 HEAD 的校验记录') && dirtyPass.exitCode === 0 && dirtyPass.ok === true, JSON.stringify(dirtyPassCheck));
    check('14.2 脏树通过记录 lastVerify ok=true、clean=false、reusable=false', deepEq(dirtyPass.lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: false, reusable: false}) && deepEq(stateOf(fxDirty).lastVerify, dirtyPass.lastVerify));
    const cleanedRunner = makeRunner(fxDirty);
    const cleaned = doctor(fxDirty, cleanedRunner);
    check('14.3 之后清洁同 HEAD、未重跑 verify → warn、不复用', checksById(cleaned).verify.status === 'warn' && checksById(cleaned).verify.verified === false && checksById(cleaned).verify.summary.includes('未标记为干净工作树通过') && cleaned.exitCode === 0);
    check('14.4 清洁但未重跑时不误调用 verify 子进程', !cleanedRunner.calls.some((c) => c.command === process.execPath && path.basename(c.args[0]) === 'skill-governance.mjs'));
    const strictCleaned = doctor(fxDirty, makeRunner(fxDirty), {strict: true});
    check('14.5 该场景 strict 退出 1，ok 仍只表示无 fail', strictCleaned.exitCode === 1 && strictCleaned.ok === true);
    const rePass = doctor(fxDirty, makeRunner(fxDirty), {verify: true});
    check('14.6 清洁工作树重跑 --verify → ok、clean/reusable 为 true', checksById(rePass).verify.status === 'ok' && deepEq(rePass.lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: true, reusable: true}));
    const reUse = doctor(fxDirty, makeRunner(fxDirty), {strict: true});
    check('14.7 重跑后清洁同 HEAD 可复用（strict 退出 0）', checksById(reUse).verify.status === 'ok' && reUse.exitCode === 0);

    // B. 干净树 verify 通过后工作树变脏 → 不复用；同 HEAD 恢复干净后可再次复用该干净记录。
    const fxClean = makeFixture();
    const cleanPass = doctor(fxClean, makeRunner(fxClean), {verify: true});
    check('14.8 干净树 --verify 通过：ok、clean/reusable=true', checksById(cleanPass).verify.status === 'ok' && deepEq(cleanPass.lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: true, reusable: true}));
    const becomeDirtyRunner = makeRunner(fxClean, {dirtyLines: [' M scripts/a.mjs', '?? new.txt']});
    const dirtyRun = doctor(fxClean, becomeDirtyRunner, {strict: true});
    const dirtyVerifyCheck = checksById(dirtyRun).verify;
    check('14.9 工作树变脏后同 HEAD 不复用：verify warn 并说明 2 项改动', dirtyVerifyCheck.status === 'warn' && dirtyVerifyCheck.verified === false && dirtyVerifyCheck.summary.includes('当前工作树有 2 项改动') && dirtyVerifyCheck.summary.includes('不能代表当前状态'), JSON.stringify(dirtyVerifyCheck));
    check('14.10 变脏运行不改写旧 lastVerify，但 strict 退出 1', dirtyRun.exitCode === 1 && dirtyRun.ok === true && deepEq(dirtyRun.lastVerify, cleanPass.lastVerify));
    const recovered = doctor(fxClean, makeRunner(fxClean));
    check('14.11 同 HEAD 恢复干净后仍可复用既有干净校验记录', checksById(recovered).verify.status === 'ok' && recovered.lastVerify.reusable === true);

    // C. HEAD 变化 → 不复用。
    const fxHead = makeFixture();
    const passHead = doctor(fxHead, makeRunner(fxHead), {verify: true});
    const headChanged = doctor(fxHead, makeRunner(fxHead, {head: OTHER_HEAD}));
    const hc = checksById(headChanged).verify;
    check('14.12 干净通过后 HEAD 变化 → warn 说明不一致、不复用', passHead.lastVerify.ok === true && hc.status === 'warn' && hc.verified === false && hc.summary.includes('HEAD') && hc.summary.includes('不一致') && headChanged.lastVerify.head === HEAD, JSON.stringify(hc));

    // D. 执行后工作树变脏（verify 过程产生改动）→ 不算干净通过。
    let statusCalls = 0;
    const beforeAfterDirtyRunner = makeRunner(fxHead, {
      statusSpec: () => {
        statusCalls++;
        return {status: 0, stdout: statusCalls === 1 ? '' : '?? verify-created.tmp\n', stderr: ''};
      },
    });
    const afterDirty = doctor(fxHead, beforeAfterDirtyRunner, {verify: true});
    const ad = checksById(afterDirty).verify;
    check('14.13 verify 前干净、执行后工作树有改动 → warn、clean/reusable=false', ad.status === 'warn' && ad.verified === false && ad.summary.includes('执行后工作树有 1 项改动') && ad.summary.includes('不能作为干净 HEAD 的校验记录') && deepEq(afterDirty.lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: false, reusable: false}), JSON.stringify(ad));

    // E. 执行期间 HEAD 变化 → 不复用。
    let headCalls = 0;
    const headFlipRunner = makeRunner(fxHead, {
      headSpec: () => {
        headCalls++;
        return {status: 0, stdout: `${headCalls === 1 ? HEAD : OTHER_HEAD}\n`, stderr: ''};
      },
    });
    const headFlip = doctor(fxHead, headFlipRunner, {verify: true});
    const hf = checksById(headFlip).verify;
    check('14.14 verify 期间 HEAD 变化 → warn、clean/reusable=false', hf.status === 'warn' && hf.verified === false && hf.summary.includes('执行期间 HEAD 发生变化') && deepEq(headFlip.lastVerify, {head: HEAD, at: NOW_ISO, ok: true, clean: false, reusable: false}), JSON.stringify(hf));

    // F. 执行后无法读取工作树/HEAD → 不能确认干净，不标记可复用。
    let postCheckCalls = 0;
    const afterUnknownRunner = makeRunner(fxHead, {
      statusSpec: () => {
        postCheckCalls++;
        return postCheckCalls === 1 ? {status: 0, stdout: '', stderr: ''} : {status: 128, stdout: '', stderr: 'fatal: failed'};
      },
    });
    const afterUnknown = doctor(fxHead, afterUnknownRunner, {verify: true});
    const au = checksById(afterUnknown).verify;
    check('14.15 执行后工作树状态不可读 → warn 说明无法确认、不可复用', au.status === 'warn' && au.verified === false && au.summary.includes('执行后无法确认 HEAD 与工作树状态') && afterUnknown.lastVerify.reusable === false && afterUnknown.lastVerify.clean === false, JSON.stringify(au));

    // G. 失败记录即使旧状态伪造 reusable=true 也不复用。
    const fxFail = makeFixture();
    writePriorState(fxFail, {head: HEAD, at: NOW_ISO, ok: false, clean: true, reusable: true, reason: 'exit-1'});
    const failReuse = doctor(fxFail, makeRunner(fxFail));
    check('14.16 ok=false 的记录即使伪造 reusable=true 也被强制不可复用（warn）', failReuse.lastVerify.ok === false && failReuse.lastVerify.reusable === false && checksById(failReuse).verify.status === 'warn' && failReuse.exitCode === 0, JSON.stringify(failReuse.lastVerify));

    // H. 当前工作树状态不可读（git status 失败）→ 无法确认干净，不复用。
    const fxUnknownDirty = makeFixture();
    const cleanPassUnknown = doctor(fxUnknownDirty, makeRunner(fxUnknownDirty), {verify: true});
    const statusUnknownRunner = makeRunner(fxUnknownDirty, {
      statusSpec: {status: null, stdout: '', stderr: '', error: {code: 'ETIMEDOUT', message: 'git status ETIMEDOUT'}},
    });
    const unknownDirty = doctor(fxUnknownDirty, statusUnknownRunner);
    const ud = checksById(unknownDirty).verify;
    check('14.17 当前工作区状态未知（git status 超时）→ verify warn、不复用', cleanPassUnknown.lastVerify.reusable === true && ud.status === 'warn' && ud.verified === false && ud.summary.includes('当前工作区状态未知') && unknownDirty.lastVerify.reusable === true, JSON.stringify(ud));
  });

  test('15', '状态路径安全：home=repo、.agents/local/状态文件链接、越界与正常 home 含 repo', () => {
    const makeLinkedFixture = () => {
      const fx = makeFixture();
      return fx;
    };
    const validExternalState = JSON.stringify({
      script: 'hub-doctor', version: 1,
      lastVerify: {head: HEAD, at: NOW_ISO, ok: true, clean: true, reusable: true},
    }, null, 2) + '\n';
    const dirLink = (target, link) => {
      try {
        fs.mkdirSync(path.dirname(link), {recursive: true});
        fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
        return true;
      } catch {
        return false;
      }
    };
    const fileLink = (target, link) => {
      try {
        fs.mkdirSync(path.dirname(link), {recursive: true});
        fs.symlinkSync(target, link, 'file');
        return true;
      } catch {
        return false;
      }
    };
    const skip = (name, why) => process.stdout.write(`SKIP  ${name}（${why}）\n`);
    const tmpEntries = (dir) => {
      try { return fs.readdirSync(dir); } catch { return []; }
    };

    // 对照：正常 home 默认写入成功，作为状态不受影响的基线。
    const baseFx = makeFixture();
    const baseline = doctor(baseFx, makeRunner(baseFx));
    check('15.1 正常 home 默认原子写状态文件', baseline.state.written === true && fs.existsSync(baseFx.stateFile) && baseline.state.error === undefined);

    // home === repo：状态路径落在仓库内，必须拒绝读写；即使仓库内已埋了可复用 lastVerify 也不读取。
    const homeRepoFx = makeFixture();
    const plantedState = path.join(homeRepoFx.root, STATE_REL);
    write(plantedState, validExternalState);
    const plantedBefore = fs.readFileSync(plantedState);
    const homeRepoRunner = makeRunner(homeRepoFx);
    const homeRepo = doctor(homeRepoFx, homeRepoRunner, {home: homeRepoFx.root});
    check('15.2 home=repo → state.written=false、固定短错误、不抛栈', homeRepo.state.written === false && homeRepo.state.skipped === false && typeof homeRepo.state.error === 'string' && homeRepo.state.error.includes('仓库内') && homeRepo.checks.length === 7 && homeRepo.state.error.length <= 160);
    check('15.3 home=repo 不读取仓库内的 lastVerify（verify 仍为 warn/verified=false）', checksById(homeRepo).verify.status === 'warn' && checksById(homeRepo).verify.verified === false && homeRepo.lastVerify === null);
    check('15.4 home=repo 不写不改仓库内状态文件，其余检查状态与基线一致', plantedBefore.equals(fs.readFileSync(plantedState)) && deepEq(homeRepo.checks.map((c) => `${c.id}=${c.status}`), baseline.checks.map((c) => `${c.id}=${c.status}`)));
    check('15.5 错误/人类输出不泄露本机绝对路径', !checkPayload(homeRepo).includes(tmpRoot) && !checkPayload(homeRepo).includes(homeRepoFx.root) && renderHuman(homeRepo).includes('状态文件：未写入（状态路径不安全'));
    const homeRepoNoState = doctor(homeRepoFx, makeRunner(homeRepoFx), {home: homeRepoFx.root, noState: true});
    check('15.6 不安全路径 + --no-state 同样不读旧状态，state 仍标注错误而非 skipped', homeRepoNoState.state.written === false && homeRepoNoState.state.skipped === false && homeRepoNoState.state.error.includes('仓库内') && checksById(homeRepoNoState).verify.status === 'warn' && checksById(homeRepoNoState).verify.verified === false);
    check('15.7 --no-state 不安全时不产生任何仓库内状态写入', plantedBefore.equals(fs.readFileSync(plantedState)) && homeRepoNoState.checks.length === 7);

    // 全新 fixture、home===repo 且尚无 .agents：任何状态目录都不应被创建。
    const emptyHomeRepoFx = makeFixture();
    const emptyHomeRepo = doctor(emptyHomeRepoFx, makeRunner(emptyHomeRepoFx), {home: emptyHomeRepoFx.root});
    check('15.8 全新 home=repo：不创建 .agents/local 目录、不写文件', emptyHomeRepo.state.written === false && emptyHomeRepo.state.error.includes('仓库内') && !fs.existsSync(path.join(emptyHomeRepoFx.root, '.agents')) && !fs.existsSync(path.join(emptyHomeRepoFx.root, '.agents', 'local')));

    // home/.agents 为指向外部的 junction/symlink：不读外部伪造的 lastVerify，也不写外部。
    const agentsLinkFx = makeLinkedFixture();
    const extAgents = path.join(agentsLinkFx.dir, 'external-agents');
    const extAgentsState = path.join(extAgents, 'local', 'hub-doctor.state.json');
    write(extAgentsState, validExternalState);
    const extAgentsBefore = fs.readFileSync(extAgentsState);
    if (dirLink(extAgents, path.join(agentsLinkFx.home, '.agents'))) {
      const linkedReport = doctor(agentsLinkFx, makeRunner(agentsLinkFx));
      check('15.9 home/.agents 为目录链接 → 拒绝读写、verify 不复用外部 lastVerify', linkedReport.state.written === false && linkedReport.state.skipped === false && linkedReport.state.error.includes('链接') && checksById(linkedReport).verify.status === 'warn' && checksById(linkedReport).verify.verified === false && linkedReport.lastVerify === null, JSON.stringify(linkedReport.state));
      check('15.10 home/.agents 指向外部：外部状态文件字节不变且无临时文件', extAgentsBefore.equals(fs.readFileSync(extAgentsState)) && deepEq(tmpEntries(path.join(extAgents, 'local')), ['hub-doctor.state.json']));
    } else {
      skip('15.9-15.10 home/.agents 目录链接', '当前环境无法创建目录链接');
    }

    // home/.agents 真实目录、home/.agents/local 为指向外部的 junction/symlink。
    const localLinkFx = makeLinkedFixture();
    fs.mkdirSync(path.join(localLinkFx.home, '.agents'), {recursive: true});
    const extLocal = path.join(localLinkFx.dir, 'external-local');
    const extLocalState = path.join(extLocal, 'hub-doctor.state.json');
    write(extLocalState, validExternalState);
    const extLocalBefore = fs.readFileSync(extLocalState);
    if (dirLink(extLocal, path.join(localLinkFx.home, '.agents', 'local'))) {
      const localReport = doctor(localLinkFx, makeRunner(localLinkFx));
      check('15.11 home/.agents/local 为目录链接 → 拒绝读写、verify 仍 warn', localReport.state.written === false && localReport.state.error.includes('链接') && checksById(localReport).verify.status === 'warn' && localReport.lastVerify === null, JSON.stringify(localReport.state));
      check('15.12 local 链接指向外部：外部状态不变且无临时文件', extLocalBefore.equals(fs.readFileSync(extLocalState)) && deepEq(tmpEntries(extLocal), ['hub-doctor.state.json']));
    } else {
      skip('15.11-15.12 home/.agents/local 目录链接', '当前环境无法创建目录链接');
    }

    // 状态文件本身是指向外部文件的 symlink。
    const fileLinkFx = makeLinkedFixture();
    fs.mkdirSync(path.join(fileLinkFx.home, '.agents', 'local'), {recursive: true});
    const extFile = path.join(fileLinkFx.dir, 'external-state.json');
    write(extFile, validExternalState);
    const extFileBefore = fs.readFileSync(extFile);
    if (fileLink(extFile, fileLinkFx.stateFile)) {
      const fileReport = doctor(fileLinkFx, makeRunner(fileLinkFx));
      check('15.13 状态文件为符号链接 → 拒绝读写、verify 不复用外部记录', fileReport.state.written === false && fileReport.state.error.includes('链接') && checksById(fileReport).verify.status === 'warn' && fileReport.lastVerify === null, JSON.stringify(fileReport.state));
      check('15.14 状态文件 symlink 指向外部：外部文件字节不变、链接仍在、无临时文件', extFileBefore.equals(fs.readFileSync(extFile)) && fs.lstatSync(fileLinkFx.stateFile).isSymbolicLink() && deepEq(tmpEntries(path.join(fileLinkFx.home, '.agents', 'local')), ['hub-doctor.state.json']));
    } else {
      skip('15.13-15.14 状态文件符号链接', '当前环境无法创建文件符号链接');
    }

    // 状态文件本身是指向外部文件的硬链接：同样拒绝读写（不读取外部 inode 内容、不经硬链接写外部）。
    const hardFx = makeLinkedFixture();
    fs.mkdirSync(path.join(hardFx.home, '.agents', 'local'), {recursive: true});
    const extHardFile = path.join(hardFx.dir, 'external-hardlink-state.json');
    write(extHardFile, validExternalState);
    const extHardBefore = fs.readFileSync(extHardFile);
    let hardLinked = false;
    try {
      fs.linkSync(extHardFile, hardFx.stateFile);
      hardLinked = true;
    } catch {
      hardLinked = false;
    }
    if (hardLinked) {
      const hardReport = doctor(hardFx, makeRunner(hardFx));
      check('15.14a 状态文件为硬链接 → 拒绝读写、verify 不复用外部记录', hardReport.state.written === false && hardReport.state.error.includes('硬链接') && checksById(hardReport).verify.status === 'warn' && hardReport.lastVerify === null, JSON.stringify(hardReport.state));
      check('15.14b 硬链接指向外部：外部文件字节不变、无临时文件', extHardBefore.equals(fs.readFileSync(extHardFile)) && deepEq(tmpEntries(path.join(hardFx.home, '.agents', 'local')), ['hub-doctor.state.json']));
    } else {
      skip('15.14a-15.14b 状态文件硬链接', '当前环境无法创建硬链接');
    }

    // home/.agents 为指向本仓库的 junction：不写入仓库、不读取仓库内伪造状态。
    const repoLinkFx = makeLinkedFixture();
    if (dirLink(repoLinkFx.root, path.join(repoLinkFx.home, '.agents'))) {
      const repoLinkReport = doctor(repoLinkFx, makeRunner(repoLinkFx));
      check('15.15 home/.agents 链接到仓库 → 拒绝读写且不在仓库内新建 local', repoLinkReport.state.written === false && repoLinkReport.state.error.includes('链接') && checksById(repoLinkReport).verify.status === 'warn' && !fs.existsSync(path.join(repoLinkFx.root, 'local')));
    } else {
      skip('15.15 home/.agents 指向仓库的链接', '当前环境无法创建目录链接');
    }

    // 正常用户 home 包含 repo：状态路径在 repo 之外，必须允许，不能误拒。
    const okHome = path.join(tmpRoot, 'userhome-contains-repo');
    const innerRoot = path.join(okHome, 'repos', 'hub');
    fs.mkdirSync(path.join(innerRoot, '.githooks'), {recursive: true});
    for (const name of REQUIRED_HOOKS) write(path.join(innerRoot, '.githooks', name), '#!/bin/sh\n');
    for (const rel of STUB_SCRIPTS) write(path.join(innerRoot, rel), '// stub\n');
    const innerFx = {root: innerRoot, home: okHome};
    const innerReport = doctor(innerFx, makeRunner(innerFx));
    check('15.16 正常 home 包含 repo 时允许：状态写到 home/.agents/local，不落在 repo 内', innerReport.state.written === true && fs.existsSync(path.join(okHome, STATE_REL)) && !fs.existsSync(path.join(innerRoot, '.agents')) && checksById(innerReport).verify.status === 'warn');
    check('15.17 正常 home 含 repo 场景报告/状态无本机绝对路径', innerReport.state.written === true && !checkPayload(innerReport).includes(tmpRoot) && !fs.readFileSync(path.join(okHome, STATE_REL), 'utf8').includes(tmpRoot));

    // 状态目标是目录（旧用例 10.15 的固定错误说明）：固定短说明、不含路径。
    const dirFx = makeFixture();
    fs.mkdirSync(dirFx.stateFile, {recursive: true});
    const dirReport = doctor(dirFx, makeRunner(dirFx));
    check('15.18 状态路径类型不符（目录）→ 固定短错误、不影响检查结论', dirReport.state.written === false && dirReport.state.error.includes('类型不符') && dirReport.state.error.length <= 160 && dirReport.checks.length === 7 && dirReport.ok === true);
  });

  test('16', '子进程环境：清除 Git 仓库/配置重定向变量后再传给 git 与子脚本', () => {
    const fx = makeFixture();
    const sentinels = {
      GIT_DIR: 'C:/external-sentinel/git-dir',
      GIT_WORK_TREE: 'C:/external-sentinel/work-tree',
      GIT_INDEX_FILE: 'C:/external-sentinel/index',
      GIT_COMMON_DIR: 'C:/external-sentinel/common',
      GIT_OBJECT_DIRECTORY: 'C:/external-sentinel/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: 'C:/external-sentinel/alts',
      GIT_CEILING_DIRECTORIES: 'C:/external-sentinel/ceiling',
      GIT_CONFIG_GLOBAL: 'C:/external-sentinel/global.gitconfig',
      GIT_CONFIG_SYSTEM: 'C:/external-sentinel/system.gitconfig',
      GIT_CONFIG_NOSYSTEM: '0',
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/RAW-HOSTILE'",
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/RAW-HOSTILE',
    };
    const saved = {};
    for (const k of Object.keys(sentinels)) saved[k] = process.env[k];
    try {
      for (const [k, v] of Object.entries(sentinels)) process.env[k] = v;
      check('16.1 测试清理函数自身会去掉全部 Git 覆盖变量（含 GIT_CONFIG_KEY_/VALUE_）', (() => {
        const cleared = cleanGitEnv(process.env);
        return Object.keys(cleared).every((k) => {
          const u = k.toUpperCase();
          return !GIT_ENV_OVERRIDE_KEYS.has(u) && !GIT_ENV_OVERRIDE_PREFIXES.some((p) => u.startsWith(p));
        });
      })());
      const runner = makeRunner(fx);
      const report = doctor(fx, runner, {verify: true});
      const leaked = new Set();
      for (const c of runner.calls) {
        for (const k of Object.keys(c.opts.env || {})) {
          const u = k.toUpperCase();
          if (GIT_ENV_OVERRIDE_KEYS.has(u) || GIT_ENV_OVERRIDE_PREFIXES.some((p) => u.startsWith(p))) leaked.add(k);
        }
      }
      check('16.2 所有 git/脚本/verify 子进程 env 均不含 GIT_DIR/GIT_WORK_TREE/索引/对象/GIT_CONFIG* 覆盖', leaked.size === 0 && runner.calls.length > 0, [...leaked].join(', '));
      check('16.3 清理后的子进程 env 仍保留隔离的 AGENT_ASSET_HOME/REPO（verify 剔除 REPO）', runner.calls.every((c) => c.opts.env.AGENT_ASSET_HOME === fx.home) &&
        runner.calls.filter((c) => c.command === 'git').every((c) => c.opts.env.AGENT_ASSET_REPO === fx.root) &&
        runner.calls.filter((c) => c.command === process.execPath && path.basename(c.args[0]) === 'skill-governance.mjs').every((c) => c.opts.env.AGENT_ASSET_REPO === undefined));
      check('16.4 runDoctor 只清理副本，不修改 process.env 原值', process.env.GIT_DIR === sentinels.GIT_DIR && process.env.GIT_CONFIG_GLOBAL === sentinels.GIT_CONFIG_GLOBAL && process.env.GIT_CONFIG_KEY_0 === sentinels.GIT_CONFIG_KEY_0);
      check('16.5 即使外部 Git 环境存在，verify 通过仍按隔离 fixture 记为 ok', checksById(report).verify.status === 'ok' && report.lastVerify.ok === true);
    } finally {
      for (const k of Object.keys(sentinels)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      // 确保恢复后不残留测试哨兵（Windows 环境变量名大小写不敏感，按大写键再清一次）。
      for (const k of Object.keys(sentinels)) {
        if (process.env[k] === sentinels[k]) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      }
    }
  });

  process.stdout.write(`\n结果：${passed} 通过 / ${failed} 失败\n`);
  process.exitCode = failed ? 1 : 0;
} finally {
  try {
    fs.rmSync(tmpRoot, {recursive: true, force: true});
  } catch { /* 临时清理失败不改变测试结论 */ }
}
