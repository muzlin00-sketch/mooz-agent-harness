#!/usr/bin/env node
/**
 * hub-doctor.mjs —— agent-skills-hub 本机装配与同步状态的只读体检（阶段一，不自动修复）。
 *
 * 用法：
 *   node scripts/hub-doctor.mjs [--json] [--verify] [--strict] [--no-state] [--help]
 *
 * 行为与边界：
 *   1. 只读检查，不调用 AI、不联网；git 只读本地状态，不 fetch；不修改仓库、技能/知识正文、
 *      profile、真实计划任务或 home 配置，不执行 apply/install/sync，不提交或推送。
 *   2. 判定全部复用既有单一真源脚本：link-agents / bootstrap-skills / check-links / hub-auto-sync
 *      的 status（及 --verify 时的 tools/skill-governance.mjs verify），本脚本不复制它们的规则。
 *   3. 子脚本与 git 通过可注入的 runCommand 执行；启动前清除 GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/
 *      GIT_CONFIG_* 等会重定向目标仓库或配置的变量；缺失、超时、坏 JSON、非零退出都转为一条
 *      fail/unknown/warn 摘要，不抛出栈；子命令非零退出时即使 JSON 看似合法也不信任其内容。
 *   4. 输出只包含 allowlist 字段的小型事实摘要：不复述子命令的完整 JSON、原始数组、文件内容、
 *      任务命令行或本机绝对路径；自动同步的 reason 不复用来源自由文本，只按 result 映射固定说明。
 *   5. 唯一写入是 <home>/.agents/local/hub-doctor.state.json（最新报告摘要与 lastVerify，原子写，
 *      不追加日志）；--no-state 不写该文件，但仍只读其中的 lastVerify。仅当 home 是真实目录、
 *      .agents/local/状态文件均非符号链接/联接（状态文件也不能是硬链接）、未越出 home 且状态路径不在仓库内时才读写；
 *      不安全时不读不写，并在 state.error 标注固定短说明。
 *   6. home 取 AGENT_ASSET_HOME，否则 os.homedir()；仓库根默认本脚本所在仓库，可用
 *      AGENT_ASSET_REPO 覆盖（供隔离测试）。
 *
 * 退出码：0 无 fail（--strict 时还要求无 warn）；1 有 fail、--strict 下存在 warn，或用法错误。
 * JSON 的 ok 始终只表示「无 fail」；最终退出码见 exitCode（strict 下 warn 也令 exitCode=1）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const NAME = 'hub-doctor.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(HERE, '..');

const VERSION = 1;
const REQUIRED_HOOKS = ['pre-push', 'post-merge', 'post-checkout', 'post-rewrite'];
const SYNC_RESULT_INFO = Object.freeze({
  'up-to-date': {ok: true, label: '已是最新'},
  'updated': {ok: true, label: '已成功更新'},
  'skipped-no-repo': {ok: false, label: '已跳过', reason: '目标目录不是 Git 工作树根'},
  'skipped-no-upstream': {ok: false, label: '已跳过', reason: '当前分支未配置上游或处于分离 HEAD'},
  'skipped-busy': {ok: false, label: '已跳过', reason: '仓库有锁、进行中的 Git 操作或状态变化'},
  'skipped-dirty': {ok: false, label: '已跳过', reason: '工作区有未提交改动或未跟踪文件'},
  'skipped-hooks': {ok: false, label: '已跳过', reason: '未启用本仓 .githooks 钩子'},
  'skipped-diverged': {ok: false, label: '已跳过', reason: '与上游分叉或不可快进，需要人工处理'},
  'network-error': {ok: false, label: '网络错误', reason: 'git fetch 失败或超时'},
  'merge-failed': {ok: false, label: '合并失败', reason: '快进合并失败或合并后 HEAD 与上游不一致'},
});
const SYNC_OK_RESULTS = new Set(['up-to-date', 'updated']);
const SYNC_STALE_MS = 150 * 60 * 1000; // 超过 2.5 小时未运行为「可能超期」
const VERIFY_TIMEOUT_MS = 15 * 60 * 1000;
const GIT_TIMEOUT_MS = 10 * 1000;
const STATUS_TIMEOUT_MS = 30 * 1000;
const MAX_BUFFER = 16 * 1024 * 1024;
const GIT_ENV_BLOCKLIST = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_SUPER_PREFIX',
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SCOPE',
]);
const GIT_ENV_BLOCKED_PREFIXES = ['GIT_CONFIG_KEY_', 'GIT_CONFIG_VALUE_'];
const VERIFY_REASON_CODES = new Set(['timeout', 'missing-script', 'spawn-error', 'unknown-exit']);
const STATE_TAIL = ['.agents', 'local', 'hub-doctor.state.json'];

const CHECK_LABELS = {
  git: '仓库',
  hooks: '钩子',
  promptEntries: '提示词入口',
  skills: '技能装配',
  links: '链接守卫',
  autoSync: '自动同步',
  verify: '完整校验',
};

const USAGE = `用法：
  node scripts/hub-doctor.mjs [--json] [--verify] [--strict] [--no-state] [--help]

只读体检本机 hub 装配与同步状态，不自动修复：
  仓库      git 分支/HEAD、工作区改动数、相对上游领先/落后（只读本地，不 fetch；无上游/非 Git 安全降级）
  钩子      core.hooksPath 必须为 .githooks，且 .githooks 下 pre-push/post-merge/post-checkout/post-rewrite 存在
  提示词入口 scripts/link-agents.mjs status --json（只读）：冲突/错误为 fail，待处理为 warn
  技能装配  scripts/bootstrap-skills.mjs status --json：按来源 ok=true 且 pendingActive/dangling/conflicts/wrongLinks 为 0；
            pending 仅展示（scope/requires 合法裁剪会同时计入 pending 与 skipped，不算异常）
  链接守卫  scripts/check-links.mjs --json：problems 非空或 ok=false 为 fail（warnings 只计数）
  自动同步  scripts/hub-auto-sync.mjs status --json（只读）：未安装/无记录/非成功结果/超过 150 分钟未运行为 warn
  完整校验  默认只读状态文件中的 lastVerify：ok=true、HEAD 相同、记录 clean/reusable 为真且当前工作树干净才 ok；
            否则 warn（当前版本尚未完整校验）。仅 --verify 才运行完整校验

选项：
  --json       stdout 只输出一份合法 JSON（--help 除外）；ok 仅表示无 fail，最终退出码看 exitCode
  --verify     额外执行 tools/skill-governance.mjs verify（含全部离线回归与守卫，耗时明显更长）；
               本次通过或失败都会把 lastVerify（HEAD、时间、ok、clean、reusable、原因码）写入状态文件；
               仅执行前后工作树都干净且 HEAD 未变时标记 clean/reusable 为真，脏工作树通过不可复用
  --strict     任一检查为 warn 也返回退出码 1（ok 字段仍只表示无 fail）
  --no-state   不写状态文件（不新建、不覆盖）；安全路径下仍会只读旧状态文件里的 lastVerify
  --help, -h   显示本帮助

退出码：0 无 fail（--strict 时还要求无 warn）；1 有 fail、--strict 下存在 warn，或用法错误。
状态文件：~/.agents/local/hub-doctor.state.json（仅最新报告摘要与 lastVerify，原子写入，不追加日志）。
          仅当 home 为真实目录、.agents/local/状态文件非符号链接/联接/硬链接、未越界且不在仓库内时才读写；
          不安全时不读旧状态、不写并在 state 标注固定短说明；普通写入失败同样只标注，不使检查失败。
路径：home 取 AGENT_ASSET_HOME，否则用户目录；仓库根默认本脚本所在仓库，可用 AGENT_ASSET_REPO 覆盖。
边界：不修改仓库、技能/知识正文、profile、真实计划任务或 home 配置；不 apply/install/sync、不提交推送。`;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeText(value, limit) {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > limit ? s.slice(0, Math.max(0, limit - 1)) + '…' : s;
}

/**
 * 面向输出的说明文本清洗：一旦出现 URL、绝对路径、UNC 路径或凭据/授权样式词，整段不输出原文，
 * 只返回固定占位符，避免按空格/分隔符切割后残留 token 或路径片段；其余文本去控制字符并限长。
 * 仅作兜底展示工具，不用于做判定；报告/状态中的自动同步原因不读取来源自由文本。
 */
export function sanitizeReason(value, limit = 160) {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  const sensitive = /[a-z][a-z0-9+.-]*:\/\/|\b[A-Za-z]:[\\/]|\\\\|(^|[\s('"=:])\/|\b(?:authorization|bearer|token|password|passwd|secret|api[_-]?key|access[_-]?token|credential|credentials|cookie)\b/i;
  if (sensitive.test(s)) return '<已脱敏>';
  return s.length > limit ? s.slice(0, Math.max(0, limit - 1)) + '…' : s;
}

/** 清除会重定向 git 目标仓库/索引/对象/配置的环境变量（Windows 变量名不区分大小写）。 */
function cleanGitEnv(env) {
  const out = {...env};
  for (const key of Object.keys(out)) {
    const upper = key.toUpperCase();
    if (GIT_ENV_BLOCKLIST.has(upper) || GIT_ENV_BLOCKED_PREFIXES.some((p) => upper.startsWith(p))) delete out[key];
  }
  return out;
}

function samePathIdentity(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function pathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideOrSame(parent, child) {
  const rel = path.relative(pathKey(parent), pathKey(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realpathSafe(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return null;
  }
}

function normalizeSha(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(s) ? s : null;
}

function shortSha(value) {
  const s = normalizeSha(value);
  return s ? s.slice(0, 7) : null;
}

/** 允许完整 SHA 或 ≥7 位缩写 SHA 与当前完整 HEAD 前缀匹配。 */
function headsMatch(recorded, current) {
  const a = normalizeSha(recorded);
  const b = normalizeSha(current);
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return longer.startsWith(shorter);
}

function combineStatus(a, b) {
  const rank = {ok: 0, unknown: 1, warn: 2, fail: 3};
  return (rank[b] ?? 0) > (rank[a] ?? 0) ? b : a;
}

function fileExists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readPreviousState(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 512 * 1024) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return isObject(data) ? data : null;
  } catch {
    return null;
  }
}

function isIsoTimestamp(s) {
  return typeof s === 'string' && s.length <= 40 &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(s) &&
    Number.isFinite(Date.parse(s));
}

function normalizeVerifyReasonCode(v) {
  if (typeof v !== 'string') return null;
  if (VERIFY_REASON_CODES.has(v)) return v;
  return /^exit-\d{1,3}$/.test(v) ? v : null;
}

function verifyReasonLabel(code) {
  if (code === 'timeout') return '超时';
  if (code === 'missing-script') return '缺少 tools/skill-governance.mjs';
  if (code === 'spawn-error') return '无法启动 verify 进程';
  if (code === 'unknown-exit') return '未取得退出码';
  const m = /^exit-(\d{1,3})$/.exec(code || '');
  return m ? `退出码 ${m[1]}` : '';
}

/**
 * 只保留 lastVerify 的 allowlist 字段（head/at/ok/clean/reusable/reason 原因码），其余一律丢弃。
 * 旧状态没有 clean/reusable 时按不可复用处理；reusable 还要求 ok 且 clean 为真。
 */
function normalizeLastVerify(v) {
  if (!isObject(v) || typeof v.ok !== 'boolean') return null;
  const head = normalizeSha(v.head);
  if (!head) return null;
  const at = isIsoTimestamp(v.at) ? v.at : null;
  const clean = v.clean === true;
  const reusable = v.ok === true && clean && v.reusable === true && at !== null;
  const out = {head, at, ok: v.ok, clean, reusable};
  const reason = normalizeVerifyReasonCode(v.reason);
  if (reason && v.ok !== true) out.reason = reason;
  return out;
}

/**
 * 计算状态文件的安全真实路径：home 必须是真实目录；.agents、local、状态文件逐级不得是
 * 符号链接/联接或类型不符；解析后的状态路径不得位于仓库内，也不得越出 home。
 * 正常用户 home 包含仓库是合法的（只要状态路径本身不在仓库目录下）。返回固定短错误，不含路径。
 */
function resolveStateTarget(root, home) {
  const unsafe = (error) => ({ok: false, error});
  const rootLex = path.resolve(root);
  const rootReal = realpathSafe(rootLex) || rootLex;
  const homeLex = path.resolve(home);

  let homeStat;
  try {
    homeStat = fs.lstatSync(homeLex);
  } catch {
    return unsafe('状态路径不安全：home 不存在或无法读取');
  }
  if (homeStat.isSymbolicLink()) return unsafe('状态路径不安全：home 不能是符号链接/联接');
  if (!homeStat.isDirectory()) return unsafe('状态路径不安全：home 不是目录');
  const homeReal = realpathSafe(homeLex);
  if (!homeReal) return unsafe('状态路径不安全：home 无法解析');

  let lexical = homeLex;
  let expectedReal = homeReal;
  let missing = false;
  for (let i = 0; i < STATE_TAIL.length; i++) {
    const part = STATE_TAIL[i];
    lexical = path.join(lexical, part);
    expectedReal = path.join(expectedReal, part);
    if (missing) continue;
    let st;
    try {
      st = fs.lstatSync(lexical);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
        missing = true;
        continue;
      }
      return unsafe('状态路径不安全：状态路径无法解析');
    }
    if (st.isSymbolicLink()) return unsafe('状态路径不安全：.agents、local 或状态文件不能是符号链接/联接');
    if (i < 2) {
      if (!st.isDirectory()) return unsafe('状态路径不安全：状态目录或状态文件类型不符');
    } else {
      if (!st.isFile()) return unsafe('状态路径不安全：状态目录或状态文件类型不符');
      if (typeof st.nlink === 'number' && st.nlink > 1) return unsafe('状态路径不安全：状态文件不能是硬链接');
    }
    const realComp = realpathSafe(lexical);
    if (!realComp || !samePathIdentity(realComp, expectedReal)) {
      return unsafe('状态路径不安全：状态路径经过链接或越出 home');
    }
  }

  const candidateLex = lexical;
  const candidateReal = expectedReal;
  if (!isInsideOrSame(homeLex, candidateLex) || !isInsideOrSame(homeReal, candidateReal)) {
    return unsafe('状态路径不安全：状态路径越出 home');
  }
  for (const repoBase of [rootLex, rootReal]) {
    if (isInsideOrSame(repoBase, candidateLex) || isInsideOrSame(repoBase, candidateReal)) {
      return unsafe('状态路径不安全：状态文件位于仓库内，拒绝读写');
    }
  }
  return {ok: true, file: candidateReal, realDir: path.dirname(candidateReal)};
}

function writeStateAtomic(target, text) {
  const file = target.file;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const realDir = realpathSafe(dir);
  if (!realDir || !samePathIdentity(realDir, target.realDir)) {
    const err = new Error('state directory changed');
    err.code = 'ESTATEPATH';
    throw err;
  }
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || (typeof st.nlink === 'number' && st.nlink > 1)) {
      const err = new Error('state file changed');
      err.code = 'ESTATEPATH';
      throw err;
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch { /* 清理临时文件失败不掩盖原始错误 */ }
    throw e;
  }
}

function stateWriteError(e) {
  if (e?.code === 'ESTATEPATH') return '状态文件写入失败：路径不再是安全的真实目录/文件';
  const code = typeof e?.code === 'string' && /^[A-Z0-9_]{2,24}$/.test(e.code) ? e.code : null;
  return `状态文件写入失败${code ? `（${code}）` : ''}`;
}

function normalizeRunnerResult(r) {
  const out = {
    status: typeof r?.status === 'number' ? r.status : (typeof r?.exitCode === 'number' ? r.exitCode : null),
    stdout: typeof r?.stdout === 'string' ? r.stdout : '',
    stderr: typeof r?.stderr === 'string' ? r.stderr : '',
    error: null,
    timedOut: r?.timedOut === true,
    signal: r?.signal || null,
  };
  if (r?.error) {
    out.error = typeof r.error === 'string'
      ? {code: null, message: r.error}
      : {code: r.error.code || null, message: String(r.error.message || r.error.code || '未知错误')};
  }
  if (out.error?.code === 'ETIMEDOUT') out.timedOut = true;
  return out;
}

function defaultRunCommand(command, args, opts = {}) {
  const r = spawnSync(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
    windowsHide: true,
  });
  return normalizeRunnerResult({
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    error: r.error || null,
    signal: r.signal || null,
  });
}

function exec(ctx, command, args, opts = {}) {
  try {
    const r = ctx.runCommand(command, args, {
      cwd: opts.cwd ?? ctx.root,
      env: opts.env ?? ctx.env,
      timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
    });
    return normalizeRunnerResult(r);
  } catch (e) {
    return {
      status: null, stdout: '', stderr: '',
      error: {code: e?.code || null, message: String(e?.message || e)},
      timedOut: e?.code === 'ETIMEDOUT', signal: null,
    };
  }
}

function failureReason(label, res, timeoutMs) {
  if (res.timedOut) {
    const limit = timeoutMs && timeoutMs % 60000 === 0 ? `${timeoutMs / 60000} 分钟` : timeoutMs ? `${timeoutMs} 毫秒` : '';
    return `${label} 超时${limit ? `（限时 ${limit}）` : ''}`;
  }
  if (res.error) {
    const code = typeof res.error.code === 'string' && /^[A-Z0-9_-]{1,24}$/.test(res.error.code) ? res.error.code : null;
    return `${label} 无法执行${code ? `（${code}）` : ''}`;
  }
  if (res.status !== 0) return `${label} 退出码 ${res.status === null ? '未知' : res.status}`;
  return `${label} 失败`;
}

function parseJsonObject(res) {
  const text = String(res.stdout || '').replace(/^\uFEFF/, '').trim();
  if (!text) return {ok: false, kind: 'empty'};
  try {
    const data = JSON.parse(text);
    if (!isObject(data)) return {ok: false, kind: 'shape'};
    return {ok: true, data};
  } catch {
    return {ok: false, kind: 'json'};
  }
}

function runNodeScript(ctx, rel, args, opts = {}) {
  const file = path.join(ctx.root, rel);
  if (!fileExists(file)) return {missing: true, res: null, file};
  const res = exec(ctx, process.execPath, [file, ...args], {
    cwd: ctx.root,
    env: opts.env ?? ctx.env,
    timeoutMs: opts.timeoutMs ?? STATUS_TIMEOUT_MS,
    maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
  });
  return {missing: false, res};
}

// ---------------------------------------------------------------- 各检查项

function inspectGit(ctx) {
  const base = {id: 'git', status: 'unknown', summary: '', branch: null, head: null, dirty: null, ahead: null, behind: null};
  const inside = exec(ctx, 'git', ['-C', ctx.root, 'rev-parse', '--is-inside-work-tree'], {timeoutMs: GIT_TIMEOUT_MS});
  if (inside.error || inside.timedOut || inside.status !== 0 || inside.stdout.trim() !== 'true') {
    const why = inside.error || inside.timedOut || inside.status !== 0
      ? failureReason('git rev-parse', inside, GIT_TIMEOUT_MS)
      : '不在 Git 工作树中';
    return {fullHead: null, check: {...base, status: 'unknown', summary: `无法读取仓库状态：${why}，仓库状态未知`}};
  }

  let status = 'ok';
  let fullHead = null;
  let branch = null;
  let dirty = null;
  let ahead = null;
  let behind = null;
  let upstreamMissing = false;
  let upErr = null;
  let statusErr = null;
  let headNote = null;
  let branchNote = null;

  const headRes = exec(ctx, 'git', ['-C', ctx.root, 'rev-parse', '--verify', 'HEAD'], {timeoutMs: GIT_TIMEOUT_MS});
  if (headRes.error || headRes.timedOut) {
    status = combineStatus(status, 'unknown');
    headNote = `读取 HEAD 失败：${failureReason('git rev-parse', headRes, GIT_TIMEOUT_MS)}`;
  } else if (headRes.status === 0) {
    fullHead = normalizeSha(headRes.stdout);
    if (!fullHead) {
      status = combineStatus(status, 'warn');
      headNote = 'HEAD 输出不是合法提交哈希';
    }
  } else {
    status = combineStatus(status, 'warn');
    headNote = '无法读取 HEAD（仓库可能尚无提交）';
  }

  const branchRes = exec(ctx, 'git', ['-C', ctx.root, 'symbolic-ref', '-q', '--short', 'HEAD'], {timeoutMs: GIT_TIMEOUT_MS});
  let detached = false;
  if (branchRes.error || branchRes.timedOut) {
    status = combineStatus(status, 'unknown');
    branchNote = `读取分支失败：${failureReason('git symbolic-ref', branchRes, GIT_TIMEOUT_MS)}`;
  } else if (branchRes.status === 0 && branchRes.stdout.trim()) {
    branch = sanitizeText(branchRes.stdout.trim(), 80);
  } else if (fullHead) {
    detached = true;
    status = combineStatus(status, 'warn');
  }

  const statusRes = exec(
    ctx, 'git',
    ['-C', ctx.root, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'],
    {timeoutMs: GIT_TIMEOUT_MS}
  );
  if (statusRes.error || statusRes.timedOut || statusRes.status !== 0) {
    status = combineStatus(status, 'unknown');
    statusErr = `读取工作区状态失败：${failureReason('git status', statusRes, GIT_TIMEOUT_MS)}`;
  } else {
    dirty = statusRes.stdout.replace(/\r\n/g, '\n').split('\n').filter((line) => line.length > 0).length;
    if (dirty > 0) status = combineStatus(status, 'warn');
  }

  const up = exec(
    ctx, 'git',
    ['-C', ctx.root, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    {timeoutMs: GIT_TIMEOUT_MS}
  );
  if (up.error || up.timedOut) {
    status = combineStatus(status, 'unknown');
    upErr = failureReason('git rev-parse @{u}', up, GIT_TIMEOUT_MS);
  } else if (up.status !== 0 || !up.stdout.trim()) {
    upstreamMissing = true;
    status = combineStatus(status, 'warn');
  } else {
    const cnt = exec(ctx, 'git', ['-C', ctx.root, 'rev-list', '--left-right', '--count', '@{u}...HEAD'], {timeoutMs: GIT_TIMEOUT_MS});
    if (cnt.error || cnt.timedOut || cnt.status !== 0) {
      status = combineStatus(status, 'unknown');
      upErr = failureReason('git rev-list', cnt, GIT_TIMEOUT_MS);
    } else {
      // @{u}...HEAD 的左计数是上游独有（落后），右计数是 HEAD 独有（领先）。
      const m = cnt.stdout.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) {
        status = combineStatus(status, 'unknown');
        upErr = 'git rev-list 输出无法解析';
      } else {
        behind = Number(m[1]);
        ahead = Number(m[2]);
        if (ahead > 0 || behind > 0) status = combineStatus(status, 'warn');
      }
    }
  }

  const facts = [
    `分支 ${branch || (detached ? '（分离 HEAD）' : '未知')}`,
    `HEAD ${fullHead ? shortSha(fullHead) : '未知'}`,
    dirty === null ? '工作区状态未知' : dirty === 0 ? '工作区干净' : `工作区有 ${dirty} 项未提交改动`,
  ];
  if (ahead !== null && behind !== null) {
    facts.push(ahead === 0 && behind === 0 ? '与上游一致（领先 0、落后 0）' : `领先 ${ahead}、落后 ${behind}`);
  } else if (upstreamMissing) {
    facts.push('未配置上游');
  } else if (upErr) {
    facts.push('无法比较上游');
  }
  const notes = [];
  if (statusErr) notes.push(statusErr);
  if (headNote) notes.push(headNote);
  if (branchNote) notes.push(branchNote);
  if (detached) notes.push('处于分离 HEAD 状态');
  if (upErr) notes.push(`上游比较失败：${upErr}`);
  const summary = facts.join('，') + (notes.length ? `；${notes.join('；')}` : '');
  const head = shortSha(fullHead);
  return {
    fullHead,
    check: {id: 'git', status, summary, branch, head, dirty, ahead, behind},
  };
}

function checkHooks(ctx) {
  const res = exec(ctx, 'git', ['-C', ctx.root, 'config', '--get', 'core.hooksPath'], {timeoutMs: GIT_TIMEOUT_MS});
  let hooksPath = null;
  let probeErr = null;
  let unset = false;
  if (res.error || res.timedOut) {
    probeErr = failureReason('git config', res, GIT_TIMEOUT_MS);
  } else if (res.status === 0) {
    const raw = res.stdout.trim();
    // 只回显简单配置值；带路径/空白/异常字符的值不复述原文。
    hooksPath = /^[A-Za-z0-9._-]{1,60}$/.test(raw) ? raw : null;
  } else if (res.status === 1 && !res.stderr.trim()) {
    unset = true;
  } else {
    probeErr = failureReason('git config', res, GIT_TIMEOUT_MS);
  }

  const missing = [];
  for (const name of REQUIRED_HOOKS) {
    if (!fileExists(path.join(ctx.root, '.githooks', name))) missing.push(name);
  }

  const pathOk = hooksPath === '.githooks';
  const parts = [];
  let status;
  if (probeErr) {
    status = missing.length ? 'fail' : 'unknown';
    parts.push(`无法读取 core.hooksPath：${probeErr}`);
    if (missing.length) parts.push(`缺少钩子文件：${missing.join('、')}`);
  } else {
    if (unset) parts.push('core.hooksPath 未设置（应为 .githooks）');
    else if (!pathOk) parts.push(hooksPath === null ? 'core.hooksPath 不是受支持的简单路径值（应为 .githooks）' : `core.hooksPath 为 "${hooksPath}"（应为 .githooks）`);
    if (missing.length) parts.push(`缺少钩子文件：${missing.join('、')}`);
    if (!parts.length) {
      status = 'ok';
      parts.push(`core.hooksPath=.githooks，${REQUIRED_HOOKS.length} 个钩子文件齐全`);
    } else {
      status = 'fail';
      if (pathOk) parts.unshift('core.hooksPath=.githooks');
    }
  }
  return {
    id: 'hooks', status, summary: parts.join('；'),
    hooksPath, missing,
  };
}

function checkPromptEntries(ctx) {
  const base = {id: 'promptEntries', status: 'fail', summary: '', total: 0, ready: 0, pending: 0, skipped: 0, errors: 0};
  const runInfo = runNodeScript(ctx, path.join('scripts', 'link-agents.mjs'), ['status', '--json'], {timeoutMs: STATUS_TIMEOUT_MS});
  if (runInfo.missing) return {...base, summary: '状态不可读：缺少 scripts/link-agents.mjs'};
  const res = runInfo.res;
  if (res.error || res.timedOut) {
    return {...base, summary: `状态不可读：${failureReason('link-agents status', res, STATUS_TIMEOUT_MS)}`};
  }
  if (res.status !== 0) {
    return {...base, summary: `状态不可读：link-agents status 退出码 ${res.status === null ? '未知' : res.status}（不信任其输出）`};
  }
  const parsed = parseJsonObject(res);
  if (!parsed.ok) {
    const what = parsed.kind === 'empty' ? 'stdout 为空' : parsed.kind === 'shape' ? '顶层不是对象' : '不是合法 JSON';
    return {...base, summary: `状态无法解析（${what}）`};
  }
  const plan = parsed.data;
  if (typeof plan.ok !== 'boolean') {
    return {...base, summary: '状态格式无法识别：ok 不是布尔值'};
  }
  if (!Array.isArray(plan.entries)) {
    return {...base, summary: '状态格式无法识别：entries 不是数组'};
  }
  if (plan.errors !== undefined && !Array.isArray(plan.errors)) {
    return {...base, summary: '状态格式无法识别：errors 不是数组'};
  }
  let ready = 0;
  let pending = 0;
  let skipped = 0;
  let errors = 0;
  let malformed = false;
  const pendingNames = [];
  const errorNames = [];
  for (const entry of plan.entries) {
    if (!isObject(entry) || typeof entry.action !== 'string') {
      malformed = true;
      continue;
    }
    const rawLabel = entry.tool || entry.rel || '';
    const label = typeof rawLabel === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(rawLabel) ? rawLabel : '入口';
    if (entry.action === 'none') ready++;
    else if (entry.action === 'skip') skipped++;
    else if (entry.action === 'create' || entry.action === 'replace') {
      pending++;
      if (pendingNames.length < 5 && !pendingNames.includes(label)) pendingNames.push(label);
    } else if (entry.action === 'error') {
      errors++;
      if (errorNames.length < 5 && !errorNames.includes(label)) errorNames.push(label);
    } else {
      malformed = true;
    }
  }
  const planErrors = Array.isArray(plan.errors) ? plan.errors.length : 0;
  const counts = {total: plan.entries.length, ready, pending, skipped, errors};
  if (malformed) {
    return {...base, ...counts, summary: '状态格式无法识别：存在未知 action 或非法条目'};
  }
  const conflictCount = Math.max(errors, planErrors);
  if (plan.ok !== true || errors > 0 || planErrors > 0) {
    const bits = [];
    if (conflictCount > 0) bits.push(`${conflictCount} 个冲突/错误${errorNames.length ? `（${errorNames.join('、')}）` : ''}`);
    else bits.push('link-agents 报告 ok=false');
    return {
      ...base, ...counts, status: 'fail',
      summary: `异常：${bits.join('，')}；就绪 ${ready}，跳过 ${skipped}${pending ? `，待处理 ${pending}` : ''}`,
    };
  }
  if (pending > 0) {
    return {
      ...base, ...counts, status: 'warn',
      summary: `有 ${pending} 个待处理${pendingNames.length ? `（${pendingNames.join('、')}）` : ''}；就绪 ${ready}，跳过 ${skipped}`,
    };
  }
  return {
    ...base, ...counts, status: 'ok',
    summary: `就绪 ${ready} 个，跳过 ${skipped} 个，无冲突或错误`,
  };
}

function checkSkills(ctx) {
  const base = {id: 'skills', status: 'fail', summary: '', counts: null};
  const runInfo = runNodeScript(ctx, path.join('scripts', 'bootstrap-skills.mjs'), ['status', '--json'], {timeoutMs: STATUS_TIMEOUT_MS});
  if (runInfo.missing) return {...base, summary: '状态不可读：缺少 scripts/bootstrap-skills.mjs'};
  const res = runInfo.res;
  if (res.error || res.timedOut) {
    return {...base, summary: `状态不可读：${failureReason('bootstrap-skills status', res, STATUS_TIMEOUT_MS)}`};
  }
  if (res.status !== 0) {
    return {...base, summary: `状态不可读：bootstrap-skills status 退出码 ${res.status === null ? '未知' : res.status}`};
  }
  const parsed = parseJsonObject(res);
  if (!parsed.ok) {
    const what = parsed.kind === 'empty' ? 'stdout 为空' : parsed.kind === 'shape' ? '顶层不是对象' : '不是合法 JSON';
    return {...base, summary: `状态无法解析：${what}`};
  }
  const data = parsed.data;
  if (typeof data.ok !== 'boolean' || !isObject(data.counts)) {
    return {...base, summary: '状态格式无法识别：缺少 ok 或 counts'};
  }
  const keys = ['repoSkills', 'linked', 'pending', 'pendingActive', 'dangling', 'conflicts', 'wrongLinks'];
  const badShape = keys.filter((k) => !Number.isSafeInteger(data.counts[k]) || data.counts[k] < 0);
  if (badShape.length) {
    return {...base, summary: `状态格式无法识别：counts 缺失或非法（${badShape.join('、')}）`};
  }
  const counts = {};
  for (const k of keys) counts[k] = data.counts[k];
  // pending 包含因 scope/requires 合法裁剪而未链接的条目，来源仍会报告 ok=true 并把它们计入 skipped；
  // 因此 pending 只展示、不作失败门槛；真正未就绪/损坏的判据是 pendingActive 与悬空、冲突、错链。
  const bad = ['pendingActive', 'dangling', 'conflicts', 'wrongLinks'].filter((k) => counts[k] > 0);
  const ok = data.ok === true && bad.length === 0;
  if (ok) {
    return {
      ...base, status: 'ok', counts,
      summary: `仓库 ${counts.repoSkills}，已链接 ${counts.linked}；激活待处理、悬空、冲突、错链均为 0` +
        (counts.pending > 0 ? `；待处理总数 ${counts.pending}（含合法裁剪，仅展示）` : ''),
    };
  }
  const names = {
    pendingActive: '待处理(激活)', dangling: '悬空链接',
    conflicts: '冲突', wrongLinks: '错链',
  };
  const bits = bad.map((k) => `${names[k]} ${counts[k]}`);
  if (data.ok !== true) bits.unshift('来源报告 ok=false');
  if (counts.pending > 0) bits.push(`待处理总数 ${counts.pending}（仅展示）`);
  return {...base, status: 'fail', counts, summary: `异常：${bits.join('，')}`};
}

function checkLinks(ctx) {
  const base = {id: 'links', status: 'fail', summary: '', problems: 0, warnings: 0};
  const runInfo = runNodeScript(ctx, path.join('scripts', 'check-links.mjs'), ['--json'], {timeoutMs: STATUS_TIMEOUT_MS});
  if (runInfo.missing) return {...base, summary: '不可读：缺少 scripts/check-links.mjs'};
  const res = runInfo.res;
  if (res.error || res.timedOut) {
    return {...base, summary: `无法完成：${failureReason('check-links', res, STATUS_TIMEOUT_MS)}`};
  }
  const parsed = parseJsonObject(res);
  if (!parsed.ok) {
    const what = parsed.kind === 'empty' ? 'stdout 为空' : parsed.kind === 'shape' ? '顶层不是对象' : '不是合法 JSON';
    return {...base, summary: `结果无法解析（退出码 ${res.status === null ? '未知' : res.status}，${what}）`};
  }
  const data = parsed.data;
  if (typeof data.ok !== 'boolean' || !Array.isArray(data.problems)) {
    return {...base, summary: '结果格式无法识别：缺少 ok 或 problems 数组'};
  }
  if (data.warnings !== undefined && !Array.isArray(data.warnings)) {
    return {...base, summary: '结果格式无法识别：warnings 不是数组'};
  }
  const problems = data.problems.length;
  const warnings = Array.isArray(data.warnings) ? data.warnings.length : 0;
  const failedBySource = data.ok !== true || problems > 0;
  const failedByExit = res.status !== 0;
  if (failedBySource || failedByExit) {
    const bits = [`${problems} 个问题`, `${warnings} 条警告`];
    if (data.ok !== true && problems === 0) bits.unshift('来源报告 ok=false');
    if (failedByExit) bits.push(`退出码 ${res.status === null ? '未知' : res.status}`);
    return {
      ...base, status: 'fail', problems, warnings,
      summary: `未通过（${bits.join('，')}）`,
    };
  }
  return {
    ...base, status: 'ok', problems, warnings,
    summary: `通过（0 个问题，${warnings} 条非阻断警告）`,
  };
}

function normalizeRecent(raw) {
  if (raw === null || raw === undefined) return {valid: true, recent: null};
  if (!isObject(raw)) return {valid: false, error: 'recent 不是对象或 null'};
  if (raw.time !== undefined && raw.time !== null && typeof raw.time !== 'string') {
    return {valid: false, error: 'recent.time 不是字符串或 null'};
  }
  if (raw.result !== undefined && raw.result !== null && typeof raw.result !== 'string') {
    return {valid: false, error: 'recent.result 不是字符串或 null'};
  }
  if (raw.reason !== undefined && raw.reason !== null && typeof raw.reason !== 'string') {
    return {valid: false, error: 'recent.reason 不是字符串或 null'};
  }
  // 不复用来源 reason 自由文本，也不回显不合格式的 time/未知 result；只保留 ISO 时间与已知结果码。
  const time = isIsoTimestamp(raw.time) ? raw.time : null;
  const rawResult = typeof raw.result === 'string' ? raw.result : '';
  const known = Object.prototype.hasOwnProperty.call(SYNC_RESULT_INFO, rawResult) ? rawResult : null;
  const recent = {time, result: known};
  if (known && !SYNC_RESULT_INFO[known].ok) recent.reason = SYNC_RESULT_INFO[known].reason;
  else if (!known) recent.reason = rawResult ? '结果值不在已知集合内' : '结果值缺失';
  return {valid: true, recent};
}

function checkAutoSync(ctx) {
  const base = {id: 'autoSync', status: 'unknown', summary: '', installed: null, recent: null, ageMinutes: null, stale: null};
  const runInfo = runNodeScript(
    ctx, path.join('scripts', 'hub-auto-sync.mjs'),
    ['status', '--json', '--home', ctx.home, '--repo', ctx.root],
    {timeoutMs: STATUS_TIMEOUT_MS}
  );
  if (runInfo.missing) return {...base, summary: '状态不可读：缺少 scripts/hub-auto-sync.mjs'};
  const res = runInfo.res;
  if (res.error || res.timedOut) {
    return {...base, summary: `状态不可读：${failureReason('hub-auto-sync status', res, STATUS_TIMEOUT_MS)}`};
  }
  if (res.status !== 0) {
    return {...base, summary: `状态不可读：hub-auto-sync status 退出码 ${res.status === null ? '未知' : res.status}（不信任其输出）`};
  }
  const parsed = parseJsonObject(res);
  if (!parsed.ok) {
    const what = parsed.kind === 'empty' ? 'stdout 为空' : parsed.kind === 'shape' ? '顶层不是对象' : '不是合法 JSON';
    return {...base, summary: `状态无法解析（${what}）`};
  }
  const data = parsed.data;
  if (typeof data.installed !== 'boolean') {
    return {...base, summary: '状态格式无法识别：installed 不是布尔值'};
  }
  const normalized = normalizeRecent(data.recent);
  if (!normalized.valid) {
    return {...base, summary: `状态格式无法识别：${normalized.error}`};
  }
  const installed = data.installed;
  const recent = normalized.recent;
  const fields = {installed, recent};

  if (!recent) {
    if (!installed) return {...base, ...fields, status: 'warn', summary: '未安装（可选功能），且无同步记录'};
    return {...base, ...fields, status: 'warn', summary: '已安装，但尚无同步记录（可选功能）'};
  }

  let status = 'warn';
  const parsedTime = recent.time ? Date.parse(recent.time) : NaN;
  const timeKnown = Number.isFinite(parsedTime);
  const ageMs = timeKnown ? ctx.now.getTime() - parsedTime : null;
  const ageMinutes = ageMs === null ? null : Math.max(0, Math.floor(ageMs / 60000));
  const stale = ageMs === null ? null : ageMs > SYNC_STALE_MS;
  const result = recent.result;
  const info = result ? SYNC_RESULT_INFO[result] : null;
  const success = typeof result === 'string' && SYNC_OK_RESULTS.has(result);
  if (installed && success && timeKnown && !stale) status = 'ok';

  const bits = [];
  if (!installed) bits.push('未安装（可选功能）');
  else bits.push('已安装');
  bits.push(`最近同步 ${recent.time || '未知时间'}，结果 ${result || '未识别或缺失'}${info?.label ? `（${info.label}）` : ''}`);
  if (recent.reason) bits.push(`原因：${recent.reason}`);
  if (!timeKnown) bits.push('最近同步时间缺失或无法解析');
  if (stale === true) bits.push(`已过 ${ageMinutes} 分钟（超过 2.5 小时），可能超期`);
  if (!success) bits.push('最近一次同步未成功');
  return {
    ...base, ...fields, status,
    summary: bits.join('；'),
    ageMinutes, stale,
  };
}

function readWorkingTreeSnapshot(ctx) {
  const headRes = exec(ctx, 'git', ['-C', ctx.root, 'rev-parse', '--verify', 'HEAD'], {timeoutMs: GIT_TIMEOUT_MS});
  const statusRes = exec(
    ctx, 'git',
    ['-C', ctx.root, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'],
    {timeoutMs: GIT_TIMEOUT_MS}
  );
  if (headRes.error || headRes.timedOut || headRes.status !== 0 ||
      statusRes.error || statusRes.timedOut || statusRes.status !== 0) {
    return {ok: false, head: null, dirty: null};
  }
  const head = normalizeSha(headRes.stdout);
  if (!head) return {ok: false, head: null, dirty: null};
  const dirty = statusRes.stdout.replace(/\r\n/g, '\n').split('\n').filter((line) => line.length > 0).length;
  return {ok: true, head, dirty};
}

function checkVerify(ctx, fullHead, prevLastVerify, gitCheck) {
  const at = ctx.at;
  const head = shortSha(fullHead);
  const currentDirty = gitCheck && typeof gitCheck.dirty === 'number' ? gitCheck.dirty : null;
  if (!ctx.verify) {
    const lv = prevLastVerify;
    const headSame = !!(lv && headsMatch(lv.head, fullHead));
    const reusableFlags = !!(lv && lv.ok === true && lv.clean === true && lv.reusable === true);
    if (reusableFlags && headSame && currentDirty === 0) {
      return {
        lastVerify: lv,
        check: {
          id: 'verify', status: 'ok', verified: true, head, at: lv.at,
          summary: `当前 HEAD ${head} 的干净工作树已通过完整校验（${lv.at || '时间未知'}）`,
        },
      };
    }
    let why;
    if (!lv) why = '未传 --verify，且无历史校验记录';
    else if (lv.ok !== true) why = `上次完整校验未通过${lv.at ? `（${lv.at}）` : ''}`;
    else if (!fullHead) why = '当前 HEAD 不可用';
    else if (!headSame) why = `上次完整校验的 HEAD ${shortSha(lv.head)} 与当前 HEAD ${head} 不一致`;
    else if (!lv.clean || !lv.reusable) why = '历史校验记录未标记为干净工作树通过（可能执行时工作树不干净，或为旧格式记录）';
    else if (currentDirty === null) why = '当前工作区状态未知，无法复用上次校验';
    else why = `当前工作树有 ${currentDirty} 项改动，上次校验不能代表当前状态`;
    return {
      lastVerify: lv,
      check: {
        id: 'verify', status: 'warn', verified: false, head, at: lv?.at ?? null,
        summary: `当前版本尚未完整校验：${why}；加 --verify 可运行完整校验`,
      },
    };
  }

  const script = path.join(ctx.root, 'tools', 'skill-governance.mjs');
  if (!fileExists(script)) {
    return {
      lastVerify: {head: fullHead, at, ok: false, clean: false, reusable: false, reason: 'missing-script'},
      check: {id: 'verify', status: 'fail', verified: false, head, at, summary: '无法执行：缺少 tools/skill-governance.mjs'},
    };
  }
  const beforeClean = currentDirty === 0 && !!fullHead;
  // 与 hub-maintenance 一致：verify 子进程不继承 AGENT_ASSET_REPO，并清除会重定向 git 目标仓库的环境变量。
  const env = {...cleanGitEnv(process.env), AGENT_ASSET_HOME: ctx.home};
  delete env.AGENT_ASSET_REPO;
  const res = exec(ctx, process.execPath, [script, 'verify'], {
    cwd: ctx.root, env, timeoutMs: ctx.verifyTimeoutMs, maxBuffer: 64 * 1024 * 1024,
  });
  const after = readWorkingTreeSnapshot(ctx);
  const headUnchanged = !!fullHead && after.ok && after.head === fullHead;
  const afterClean = after.ok && after.dirty === 0;
  const clean = beforeClean && headUnchanged && afterClean;
  const passed = !res.error && !res.timedOut && res.status === 0;

  if (passed) {
    if (clean) {
      return {
        lastVerify: {head: fullHead, at, ok: true, clean: true, reusable: true},
        check: {
          id: 'verify', status: 'ok', verified: true, head, at,
          summary: `当前 HEAD ${head} 的干净工作树已通过完整校验`,
        },
      };
    }
    let why;
    if (!beforeClean) {
      why = !fullHead
        ? '执行前 HEAD 不可用或工作树状态未知'
        : currentDirty === null ? '执行前工作区状态未知' : `执行前工作树有 ${currentDirty} 项改动`;
    } else if (!after.ok) {
      why = '执行后无法确认 HEAD 与工作树状态';
    } else if (!headUnchanged) {
      why = '执行期间 HEAD 发生变化';
    } else {
      why = `执行后工作树有 ${after.dirty} 项改动`;
    }
    return {
      lastVerify: {head: fullHead, at, ok: true, clean: false, reusable: false},
      check: {
        id: 'verify', status: 'warn', verified: false, head, at,
        summary: `完整校验命令已通过，但${why}，不能作为干净 HEAD 的校验记录；请在干净工作树重跑 --verify`,
      },
    };
  }

  let reasonCode;
  let summaryReason;
  if (res.timedOut) {
    const limit = ctx.verifyTimeoutMs % 60000 === 0 ? `${ctx.verifyTimeoutMs / 60000} 分钟` : `${ctx.verifyTimeoutMs} 毫秒`;
    reasonCode = 'timeout';
    summaryReason = `超时（限时 ${limit}）`;
  } else if (res.error) {
    reasonCode = 'spawn-error';
    summaryReason = '无法启动 verify 进程';
  } else if (res.status === null) {
    reasonCode = 'unknown-exit';
    summaryReason = '未取得退出码';
  } else {
    reasonCode = `exit-${res.status}`;
    summaryReason = `退出码 ${res.status}`;
  }
  // 失败时只保留退出码/超时与固定原因码；verify 的 stdout/stderr 原文不进入报告或状态文件。
  return {
    lastVerify: {head: fullHead, at, ok: false, clean, reusable: false, reason: reasonCode},
    check: {
      id: 'verify', status: 'fail', verified: false, head, at,
      exitCode: res.status, timedOut: res.timedOut,
      summary: `未通过：${summaryReason}`,
    },
  };
}

// ---------------------------------------------------------------- 主流程

function resolveNow(value) {
  const v = typeof value === 'function' ? value() : value;
  if (v === undefined || v === null) return new Date();
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error('now 不是合法时间');
  return d;
}

function defaultRoot() {
  return process.env.AGENT_ASSET_REPO ? path.resolve(process.env.AGENT_ASSET_REPO) : REPO_ROOT;
}

function defaultHome() {
  return process.env.AGENT_ASSET_HOME ? path.resolve(process.env.AGENT_ASSET_HOME) : path.resolve(os.homedir());
}

/**
 * 执行一次只读体检并返回报告（不打印）。
 * 可注入：root、home、now、verify、strict、noState、runCommand、verifyTimeoutMs。
 * runCommand(command, args, {cwd, env, timeoutMs, maxBuffer}) 应返回
 *   {status, stdout, stderr, error?}（spawnSync 风格；error 可为 {code?, message?} 或字符串）。
 * 状态路径通过安全校验（见 resolveStateTarget）时：默认读取旧 lastVerify 并把报告原子写入
 * <home>/.agents/local/hub-doctor.state.json；noState 只读不写；不安全时不读不写并在 report.state
 * 给出固定短错误；安全检查/写入失败不影响 checks 与退出码。
 */
export function runDoctor(options = {}) {
  const root = path.resolve(options.root || defaultRoot());
  const home = path.resolve(options.home || defaultHome());
  const now = resolveNow(options.now);
  const at = now.toISOString();
  const strict = Boolean(options.strict);
  const noState = Boolean(options.noState);
  const verify = Boolean(options.verify);
  const runCommand = typeof options.runCommand === 'function' ? options.runCommand : defaultRunCommand;
  const verifyTimeoutMs = Number.isFinite(options.verifyTimeoutMs) && options.verifyTimeoutMs > 0
    ? Math.floor(options.verifyTimeoutMs) : VERIFY_TIMEOUT_MS;
  const ctx = {
    root, home, now, at, strict, verify, runCommand, verifyTimeoutMs,
    env: {...cleanGitEnv(process.env), AGENT_ASSET_HOME: home, AGENT_ASSET_REPO: root},
  };

  const stateTarget = resolveStateTarget(root, home);
  let prevLastVerify = null;
  if (stateTarget.ok) {
    const previousState = readPreviousState(stateTarget.file);
    prevLastVerify = normalizeLastVerify(previousState?.lastVerify);
  }

  const gitInfo = inspectGit(ctx);
  const checks = [
    gitInfo.check,
    checkHooks(ctx),
    checkPromptEntries(ctx),
    checkSkills(ctx),
    checkLinks(ctx),
    checkAutoSync(ctx),
  ];
  const verifyResult = checkVerify(ctx, gitInfo.fullHead, prevLastVerify, gitInfo.check);
  checks.push(verifyResult.check);

  const counts = {total: checks.length, ok: 0, warn: 0, fail: 0, unknown: 0};
  for (const c of checks) counts[c.status] += 1;
  const exitCode = counts.fail > 0 || (strict && counts.warn > 0) ? 1 : 0;
  const status = counts.fail > 0 ? 'fail' : counts.warn > 0 ? 'warn' : counts.unknown > 0 ? 'unknown' : 'ok';

  const report = {
    script: 'hub-doctor',
    version: VERSION,
    at,
    ok: counts.fail === 0,
    strict,
    exitCode,
    status,
    counts,
    checks,
    lastVerify: verifyResult.lastVerify,
  };

  if (!stateTarget.ok) {
    report.state = {written: false, skipped: false, error: stateTarget.error};
  } else if (noState) {
    report.state = {written: false, skipped: true};
  } else {
    report.state = {written: true, skipped: false};
    try {
      writeStateAtomic(stateTarget, JSON.stringify(report, null, 2) + '\n');
    } catch (e) {
      report.state = {written: false, skipped: false, error: stateWriteError(e)};
    }
  }
  return report;
}

/** 人类可读的简洁中文输出（不含绝对路径，不重复原始 JSON）。 */
export function renderHuman(report) {
  const lines = [`hub-doctor  ${report.at}`];
  for (const c of report.checks) {
    lines.push(`[${c.status}] ${CHECK_LABELS[c.id] || c.id}：${c.summary}`);
  }
  const cnt = report.counts;
  lines.push(
    `汇总：ok ${cnt.ok} / warn ${cnt.warn} / fail ${cnt.fail} / unknown ${cnt.unknown}；` +
    `${report.strict ? '严格模式（warn 计为失败）' : '普通模式'}，退出码 ${report.exitCode}`
  );
  const st = report.state || {};
  if (st.written) lines.push('状态文件：已原子写入 ~/.agents/local/hub-doctor.state.json');
  else if (st.skipped) lines.push('状态文件：未写入（--no-state）');
  else lines.push(`状态文件：未写入（${st.error || '未知原因'}）`);
  if (report.lastVerify) {
    const lv = report.lastVerify;
    const reason = lv.reason ? verifyReasonLabel(lv.reason) : '';
    lines.push(
      `上次完整校验：${lv.ok ? '通过' : '未通过'}，HEAD ${shortSha(lv.head) || '未知'}，${lv.at || '时间未知'}` +
      (reason ? `，${reason}` : '')
    );
  }
  return lines.join('\n') + '\n';
}

export function parseArgs(argv) {
  const cfg = {json: false, verify: false, strict: false, noState: false, help: false};
  const seen = new Set();
  const mark = (key, display) => {
    if (seen.has(key)) throw new Error(`${display} 重复出现`);
    seen.add(key);
  };
  for (const a of argv) {
    if (a === '--help' || a === '-h') { mark('help', '--help'); cfg.help = true; }
    else if (a === '--json') { mark('json', '--json'); cfg.json = true; }
    else if (a === '--verify') { mark('verify', '--verify'); cfg.verify = true; }
    else if (a === '--strict') { mark('strict', '--strict'); cfg.strict = true; }
    else if (a === '--no-state') { mark('noState', '--no-state'); cfg.noState = true; }
    else if (a.startsWith('-')) throw new Error(`未知参数 ${a}`);
    else throw new Error(`不接受位置参数「${a}」`);
  }
  return cfg;
}

export function main(argv = process.argv.slice(2), stdio = {}) {
  const stdout = stdio.stdout || process.stdout;
  const stderr = stdio.stderr || process.stderr;
  let cfg;
  try {
    cfg = parseArgs(argv);
  } catch (e) {
    stderr.write(`${NAME}: ${e.message}（用 --help 查看用法）\n`);
    return 1;
  }
  if (cfg.help) {
    stdout.write(USAGE + '\n');
    return 0;
  }
  try {
    const report = runDoctor({verify: cfg.verify, strict: cfg.strict, noState: cfg.noState});
    stdout.write(cfg.json ? JSON.stringify(report, null, 2) + '\n' : renderHuman(report));
    return report.exitCode;
  } catch (e) {
    const message = sanitizeReason(e?.message || e, 200) || '未知错误';
    if (cfg.json) {
      stdout.write(JSON.stringify({script: 'hub-doctor', version: VERSION, ok: false, exitCode: 1, error: message}) + '\n');
    } else {
      stderr.write(`${NAME}: 体检失败：${message}\n`);
    }
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const invoked = path.resolve(process.argv[1]);
  const self = path.resolve(SCRIPT_FILE);
  if (same(invoked, self)) return true;
  try {
    const realA = fs.realpathSync.native ? fs.realpathSync.native(invoked) : fs.realpathSync(invoked);
    const realB = fs.realpathSync.native ? fs.realpathSync.native(self) : fs.realpathSync(self);
    return same(realA, realB);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = main();
}
