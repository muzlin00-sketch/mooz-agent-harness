/**
 * evolution-store.mjs —— 进化收件层的本机共享库（零第三方依赖、零网络）。
 *
 * 数据全部在 Git 外的 <home>/.agents/local/evolution/：
 *   inbox/<id>.json   单条脱敏信号（只追加，按容量淘汰最旧）
 *   triage/<批次>/    CLI 生成的证据包（本库不碰）
 *   state.json        CLI 记录的最近成功批次（本库不碰）
 *
 * 设计红线：
 *   1. 只接受白名单字段并重新构造对象；text/args/output/prompt/transcript/cwd/path/message
 *      等原文或路径字段一律拒绝，错误消息也不回显字段值。
 *   2. 写入是「校验完 → 同目录临时文件 → rename」；校验失败不创建目录、不留下文件。
 *   3. 读取只认真实文件（不跟随符号链接）；损坏、缺字段、多字段、id 不匹配、超过 8 KiB 的 .json
 *      一律跳过，清理只删除 inbox 内通过校验的普通信号文件，绝不删除损坏文件或 inbox 外文件。
 *   4. 路径安全边界：
 *      - 受管目标（evolution 根、inbox、triage、state.json、批次）不得位于本仓库内；
 *      - 按 <home>/.agents/local/evolution 解析时，.agents / local / evolution 每一级已存在目录
 *        都必须是真实目录（lstat 判定不是符号链接/junction，realpath 不发生重定向）；
 *      - 直接传入 dir 时，dir 与 inbox 本身必须是真实目录/不存在（不能是链接），
 *        realpath(inbox) 必须严格落在 realpath(dir) 内；若 dir 恰为标准 home 布局的
 *        evolution 目录，同时按上一条检查 .agents / local / evolution 祖先；
 *      - 目标文件已存在链接/junction 时拒绝覆盖；读取先 lstat，符号链接、非普通文件、
 *        超限文件一律不打开、不整读。
 *   5. 数据是可丢弃缓存：删除 evolution 目录不影响仓库与任何正式资产。
 *
 * 对外稳定接口（DSH 采集插件与 CLI 共用）：
 *   evolutionDirFor(home?)           <home>/.agents/local/evolution（home 缺省读 AGENT_ASSET_HOME 或用户目录）
 *   addSignal(dir, input, options?)  校验并原子写入 inbox/<id>.json，返回 {added, id, path, pruned}
 *   listSignals(dir, {limit}?)       合法信号按 at 倒序（同 at 按 id 升序），不修改文件
 *   inboxSummary(dir)                轻量计数：total/valid/invalid/oldestAt/newestAt/byKind/byOutcome/byPriority/sampled
 *   signalIdFor(input)               sha256(JSON.stringify([source, kind, session, turn])) 的 hex 前 24 位
 * 额外辅助：inboxDir、inboxPath、writeTextAtomic、writeJsonAtomic、resolveEvolutionPaths、
 * readSmallFileNoFollow、SIGNAL_MAX_BYTES，以及信号枚举常量。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';

export const SIGNAL_VERSION = 1;
export const SIGNAL_SOURCES = Object.freeze(['dsh', 'manual']);
export const SIGNAL_KINDS = Object.freeze(['turn', 'subagent', 'workflow']);
export const SIGNAL_OUTCOMES = Object.freeze([
  'completed', 'error', 'aborted', 'blocked', 'max-tokens', 'interrupted', 'unknown', 'cancelled',
]);
export const SIGNAL_PRIORITIES = Object.freeze(['normal', 'high']);
export const SIGNAL_FEATURE_KEYS = Object.freeze(['toolCalls', 'toolFailures', 'retries']);
export const DEFAULT_MAX_SIGNALS = 200;
/** 单条信号文件的大小上限：正常信号远小于 1 KiB，8 KiB 足够且避免整读超大坏文件。 */
export const SIGNAL_MAX_BYTES = 8 * 1024;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ABS = path.resolve(MODULE_DIR, '..', '..');
const REPO_REAL = fs.realpathSync.native ? fs.realpathSync.native(REPO_ABS) : fs.realpathSync(REPO_ABS);
const REPO_ROOTS = Object.freeze([...new Set([REPO_ABS, REPO_REAL])]);
// POSIX 上额外用 O_NOFOLLOW 防 lstat 之后被换成链接；Windows 无此标志时退化为普通只读。
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

const TOP_KEYS = Object.freeze([
  'v', 'id', 'at', 'source', 'kind', 'session', 'turn', 'outcome', 'sampled', 'priority', 'features',
]);
const TOP_KEY_SET = new Set(TOP_KEYS);
const ID_RE = /^[0-9a-f]{24}$/;
// session 只接受本地会话标识形态：字母/数字/._:@-，不含空白、路径分隔符、引号或控制字符。
const SESSION_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
// 带时区的 ISO 8601：YYYY-MM-DDTHH:mm:ss[.SSS](Z|±HH:MM)
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

function fail(message) {
  throw new Error(message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function nativeRealpath(target) {
  return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

/**
 * 解析真实路径；尾部不存在的部分原样接在最近已存在祖先的真实路径后面。
 * 仅用于路径计算与安全检查，不创建任何东西。IO 错误向上抛出。
 */
function realpathTail(target) {
  const abs = path.resolve(target);
  try {
    return nativeRealpath(abs);
  } catch (error) {
    if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
  }
  const missing = [];
  let current = abs;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return abs;
    missing.unshift(path.basename(current));
    current = parent;
    try {
      return path.join(nativeRealpath(current), ...missing);
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
    }
  }
}

function safeRealpathTail(target) {
  try {
    return realpathTail(target);
  } catch {
    fail('无法解析受管路径的真实位置，已拒绝访问');
  }
}

function realpathOrFail(target) {
  try {
    return nativeRealpath(target);
  } catch {
    fail('无法解析受管路径的真实位置，已拒绝访问');
  }
}

/** child 等于 parent 或位于 parent 之下（按当前平台路径语义）。 */
function isInsideOrEqual(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isStrictlyInside(child, parent) {
  return isInsideOrEqual(child, parent) && path.relative(parent, child) !== '';
}

/** 受管路径落在仓库内（含等于仓库根）即拒绝；仓库同时按调用路径与真实路径比较。 */
function assertOutsideRepo(candidates, label) {
  for (const candidate of candidates) {
    for (const repo of REPO_ROOTS) {
      if (isInsideOrEqual(candidate, repo)) fail(`${label}位于仓库内，已拒绝访问；请使用仓库外的用户目录`);
    }
  }
}

/**
 * 校验并解析 <home>/.agents/local/evolution 布局。
 * 只拒绝受管目标（evolution 根、inbox、triage、state.json）与仓库重叠；home 自身包含仓库是合法的。
 * home 自身可以是符号链接（如 macOS /var、Windows junction 用户目录），但其下已有的
 * .agents / local / evolution 三级目录必须逐级为真实目录：lstat 不能是链接/junction，
 * realpath 必须正好是上一级真实路径加本级目录名，且不能越出真实 home。
 */
function inspectHomeLayout(home) {
  if (typeof home !== 'string' || !home.trim()) fail('home 必须是非空路径字符串');
  const homeAbs = path.resolve(home);
  const realHome = safeRealpathTail(homeAbs);
  const parts = ['.agents', 'local', 'evolution'];
  let current = realHome;
  for (let i = 0; i < parts.length; i++) {
    const next = path.join(current, parts[i]);
    let stat;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        current = path.join(current, ...parts.slice(i));
        break;
      }
      if (error && error.code === 'ENOTDIR') fail('进化数据目录的上级路径不是目录，已拒绝访问');
      throw error;
    }
    if (stat.isSymbolicLink()) fail('进化数据目录经过符号链接或 junction 重定向，已拒绝访问');
    if (!stat.isDirectory()) fail('进化数据目录的上级路径不是目录，已拒绝访问');
    const realNext = realpathOrFail(next);
    const rel = path.relative(current, realNext);
    if (rel === '' || path.isAbsolute(rel) || rel.toLowerCase() !== parts[i]) {
      fail('进化数据目录经过重定向，已拒绝访问');
    }
    if (!isInsideOrEqual(realNext, realHome)) fail('进化数据目录越出用户目录，已拒绝访问');
    current = realNext;
  }
  const lexicalDir = path.join(homeAbs, '.agents', 'local', 'evolution');
  const dir = current;
  const inbox = path.join(dir, 'inbox');
  const triage = path.join(dir, 'triage');
  const state = path.join(dir, 'state.json');
  assertOutsideRepo([
    lexicalDir, dir,
    path.join(lexicalDir, 'inbox'), inbox,
    path.join(lexicalDir, 'triage'), triage,
    path.join(lexicalDir, 'state.json'), state,
  ], '进化数据托管路径');
  return {
    home: homeAbs,
    realHome,
    lexicalDir,
    dir,
    inbox,
    triage,
    state,
    doctorState: path.join(realHome, '.agents', 'local', 'hub-doctor.state.json'),
    repoRoots: REPO_ROOTS,
  };
}

/**
 * 解析 <home>/.agents/local/evolution 的安全实际路径；home 缺省同 evolutionDirFor。
 * 正常（无链接重定向且不在仓库内）时 dir 等于 evolutionDirFor(home) 的真实路径。
 * 不安全时抛错；返回的 dir/inbox/triage/state 均为真实路径，可直接用于受管 IO。
 */
export function resolveEvolutionPaths(home = process.env.AGENT_ASSET_HOME || os.homedir()) {
  return inspectHomeLayout(home);
}

function resolveRoot(dir) {
  if (typeof dir !== 'string' || !dir.trim()) fail('evolution 目录必须是非空路径字符串');
  return path.resolve(dir);
}

/** 规范化并校验 ISO 时间；不合法时抛错，不回显输入值。返回 toISOString() 形式（UTC、毫秒）。 */
function normalizeIso(value, field) {
  if (typeof value !== 'string') fail(`${field} 必须是带时区的 ISO 时间字符串`);
  const m = ISO_RE.exec(value);
  if (!m) fail(`${field} 必须是带时区的 ISO 时间字符串（如 2026-01-01T00:00:00.000Z）`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const millis = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
  const zone = m[8];
  if (zone !== 'Z') {
    const zoneHour = Number(zone.slice(1, 3));
    const zoneMinute = Number(zone.slice(4, 6));
    if (zoneHour > 23 || zoneMinute > 59) fail(`${field} 的时区偏移不合法`);
  }
  // 先在 UTC 里做纯日历校验，拒绝 2026-02-30、25:00 之类会被 Date 自动进位的值。
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(hour, minute, second, millis);
  if (
    probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour || probe.getUTCMinutes() !== minute || probe.getUTCSeconds() !== second ||
    probe.getUTCMilliseconds() !== millis
  ) {
    fail(`${field} 不是有效的日历时间`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) fail(`${field} 不是有效时间`);
  return new Date(ms).toISOString();
}

function resolveNow(now) {
  if (now === undefined) return new Date().toISOString();
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) fail('now 不是有效时间');
    return new Date(ms).toISOString();
  }
  return normalizeIso(now, 'now');
}

function normalizeFeatures(features) {
  if (features !== undefined && !isPlainObject(features)) {
    fail('features 必须是只含 toolCalls、toolFailures、retries 的普通对象');
  }
  if (features !== undefined) {
    for (const key of Object.keys(features)) {
      if (!SIGNAL_FEATURE_KEYS.includes(key)) {
        fail('features 只允许 toolCalls、toolFailures、retries 三个非负整数字段');
      }
    }
  }
  const out = {};
  for (const key of SIGNAL_FEATURE_KEYS) {
    const value = features !== undefined && hasOwn(features, key) ? features[key] : 0;
    if (!Number.isSafeInteger(value) || value < 0) fail(`features.${key} 必须是非负安全整数`);
    out[key] = value;
  }
  return out;
}

function computeSignalId(signal) {
  const identity = JSON.stringify([signal.source, signal.kind, signal.session, signal.turn]);
  return createHash('sha256').update(identity).digest('hex').slice(0, 24);
}

/**
 * 校验并规范化调用方输入，返回完整信号对象。
 * 缺省：v=1、at=now、turn=null、outcome=unknown、sampled=false、priority=normal、features 全 0。
 * id 永远由 source/kind/session/turn 计算，调用方传入的 id 被覆盖。
 */
function normalizeSignalInput(input, now) {
  if (!isPlainObject(input)) fail('信号必须是普通对象');
  for (const key of Object.keys(input)) {
    if (!TOP_KEY_SET.has(key)) {
      fail('信号含不允许的字段（只允许 v、id、at、source、kind、session、turn、outcome、sampled、priority、features）');
    }
  }
  if (input.v !== undefined && input.v !== SIGNAL_VERSION) fail('v 只支持 1');
  if (!SIGNAL_SOURCES.includes(input.source)) fail('source 只允许 dsh 或 manual');
  if (!SIGNAL_KINDS.includes(input.kind)) fail('kind 只允许 turn、subagent 或 workflow');
  if (typeof input.session !== 'string' || !SESSION_RE.test(input.session)) {
    fail('session 必须是 1–128 位本地会话标识（仅字母、数字、._:@-；禁止路径分隔符、空白和控制字符）');
  }
  let turn = null;
  if (input.turn !== undefined && input.turn !== null) {
    if (!Number.isSafeInteger(input.turn) || input.turn < 0) fail('turn 必须是非负安全整数或 null');
    turn = input.turn;
  }
  const outcome = input.outcome === undefined ? 'unknown' : input.outcome;
  if (!SIGNAL_OUTCOMES.includes(outcome)) fail('outcome 不在白名单内');
  const sampled = input.sampled === undefined ? false : input.sampled;
  if (typeof sampled !== 'boolean') fail('sampled 必须是布尔值');
  const priority = input.priority === undefined ? 'normal' : input.priority;
  if (!SIGNAL_PRIORITIES.includes(priority)) fail('priority 只允许 normal 或 high');
  const at = input.at === undefined ? resolveNow(now) : normalizeIso(input.at, 'at');
  const features = normalizeFeatures(input.features);
  const identity = {source: input.source, kind: input.kind, session: input.session, turn};
  return {
    v: SIGNAL_VERSION,
    id: computeSignalId(identity),
    at,
    source: identity.source,
    kind: identity.kind,
    session: identity.session,
    turn,
    outcome,
    sampled,
    priority,
    features,
  };
}

/**
 * 严格校验已落盘对象（读取路径）：字段必须恰好是 schema 的 11 个键、值已规范化、
 * id 与内容一致、文件名等于 <id>.json。任何不符返回 null，绝不抛错、不修补。
 */
function validateStoredSignal(obj, fileName) {
  if (!isPlainObject(obj)) return null;
  const keys = Object.keys(obj);
  if (keys.length !== TOP_KEYS.length || !TOP_KEYS.every((key) => hasOwn(obj, key))) return null;
  if (obj.v !== SIGNAL_VERSION) return null;
  if (typeof obj.id !== 'string' || !ID_RE.test(obj.id) || fileName !== `${obj.id}.json`) return null;
  if (typeof obj.at !== 'string') return null;
  let atCanonical;
  try {
    atCanonical = normalizeIso(obj.at, 'at');
  } catch {
    return null;
  }
  if (atCanonical !== obj.at) return null;
  if (!SIGNAL_SOURCES.includes(obj.source) || !SIGNAL_KINDS.includes(obj.kind)) return null;
  if (typeof obj.session !== 'string' || !SESSION_RE.test(obj.session)) return null;
  if (!(obj.turn === null || (Number.isSafeInteger(obj.turn) && obj.turn >= 0))) return null;
  if (!SIGNAL_OUTCOMES.includes(obj.outcome)) return null;
  if (typeof obj.sampled !== 'boolean') return null;
  if (!SIGNAL_PRIORITIES.includes(obj.priority)) return null;
  const features = obj.features;
  if (!isPlainObject(features)) return null;
  const featureKeys = Object.keys(features);
  if (featureKeys.length !== SIGNAL_FEATURE_KEYS.length || !SIGNAL_FEATURE_KEYS.every((key) => hasOwn(features, key))) return null;
  for (const key of SIGNAL_FEATURE_KEYS) {
    if (!Number.isSafeInteger(features[key]) || features[key] < 0) return null;
  }
  if (computeSignalId(obj) !== obj.id) return null;
  return {
    v: SIGNAL_VERSION,
    id: obj.id,
    at: obj.at,
    source: obj.source,
    kind: obj.kind,
    session: obj.session,
    turn: obj.turn,
    outcome: obj.outcome,
    sampled: obj.sampled,
    priority: obj.priority,
    features: {toolCalls: features.toolCalls, toolFailures: features.toolFailures, retries: features.retries},
  };
}

/** 新→旧：at 降序，同一时间按 id 升序（稳定、与文件系统顺序无关）。 */
function newestFirst(a, b) {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** 旧→新（淘汰顺序）：at 升序，同一时间按 id 升序。 */
function oldestFirst(a, b) {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** 标准 home 布局的 evolution 目录（.../.agents/local/evolution）返回其 home，否则 null。 */
function standardHomeFor(root) {
  const parts = root.split(path.sep);
  const n = parts.length;
  if (n >= 4 && parts[n - 1] === 'evolution' && parts[n - 2] === 'local' && parts[n - 3] === '.agents') {
    return path.dirname(path.dirname(path.dirname(root)));
  }
  return null;
}

/**
 * 解析直接传给 store 的 dir：
 *   - dir 本身不能是符号链接/junction，已存在时必须是目录；inbox 同理；
 *   - realpath(inbox) 必须严格位于 realpath(dir) 内，二者（词法路径与真实路径）都不能落在仓库内；
 *   - 若 dir 恰为标准 home 布局，按其 home 再做 .agents/local/evolution 祖先无链接校验；
 *   - dir/inbox 不存在是合法的（读取视为空，写入时按真实路径创建）。
 * 不安全时抛错；不跟随链接、不创建任何东西。
 */
function resolveStoreDir(dir) {
  const root = resolveRoot(dir);
  const stdHome = standardHomeFor(root);
  let realRoot;
  if (stdHome !== null) {
    realRoot = inspectHomeLayout(stdHome).dir;
  } else {
    let stat = null;
    try {
      stat = fs.lstatSync(root);
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
    }
    if (stat) {
      if (stat.isSymbolicLink()) fail('evolution 目录是符号链接或 junction，已拒绝访问');
      if (!stat.isDirectory()) fail('evolution 目录不是目录，已拒绝访问');
      realRoot = realpathOrFail(root);
    } else {
      realRoot = safeRealpathTail(root);
    }
    assertOutsideRepo([root, realRoot], 'evolution 目录');
  }
  const lexicalBox = path.join(root, 'inbox');
  const realBoxLexical = path.join(realRoot, 'inbox');
  assertOutsideRepo([lexicalBox, realBoxLexical], 'inbox 目录');
  let boxStat = null;
  try {
    boxStat = fs.lstatSync(realBoxLexical);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      if (error && error.code === 'ENOTDIR') fail('evolution 目录不是目录，已拒绝访问');
      throw error;
    }
  }
  let realBox = realBoxLexical;
  if (boxStat) {
    if (boxStat.isSymbolicLink()) fail('inbox 是符号链接或 junction，已拒绝访问');
    if (!boxStat.isDirectory()) fail('inbox 不是目录，已拒绝访问');
    realBox = realpathOrFail(realBoxLexical);
    if (!isStrictlyInside(realBox, realRoot)) fail('inbox 实际路径越出 evolution 目录，已拒绝访问');
    assertOutsideRepo([realBox], 'inbox 目录');
  }
  return {root, realRoot, lexicalBox, realBox, boxExists: boxStat !== null};
}

/**
 * 安全读取小文件：先 lstat，符号链接/非普通文件/超过 maxBytes 一律不打开、不整读；
 * 打开后再用 fstat 复核类型与大小。返回 {ok:true, text} 或 {ok:false, reason}，
 * reason ∈ missing | link | not-file | too-large | unreadable；不抛错、不回显内容。
 */
export function readSmallFileNoFollow(filePath, maxBytes) {
  if (typeof filePath !== 'string' || !filePath.trim()) fail('读取路径必须是非空字符串');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) fail('maxBytes 必须是正整数');
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    return {ok: false, reason: error && error.code === 'ENOENT' ? 'missing' : 'unreadable'};
  }
  if (stat.isSymbolicLink()) return {ok: false, reason: 'link'};
  if (!stat.isFile()) return {ok: false, reason: 'not-file'};
  if (stat.size > maxBytes) return {ok: false, reason: 'too-large'};
  let fd;
  try {
    fd = fs.openSync(filePath, OPEN_READ_FLAGS);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return {ok: false, reason: 'not-file'};
    if (opened.size > maxBytes) return {ok: false, reason: 'too-large'};
    return {ok: true, text: fs.readFileSync(fd, 'utf8')};
  } catch {
    return {ok: false, reason: 'unreadable'};
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 关闭失败不改变读取结论 */ }
    }
  }
}

/**
 * 读取已校验的 inbox 真实目录：只处理名为 *.json 的普通文件（lstat 判定，不跟随链接）。
 * 返回 {signals（已按新→旧排序）, total（.json 普通文件数）, invalid（超限/损坏/不合法数）}。
 */
function readInboxAt(box) {
  let dirStat;
  try {
    dirStat = fs.lstatSync(box);
  } catch (error) {
    if (error && error.code === 'ENOENT') return {signals: [], total: 0, invalid: 0};
    throw error;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) fail('inbox 不是安全的目录，已拒绝读取');
  let names;
  try {
    names = fs.readdirSync(box);
  } catch (error) {
    if (error && error.code === 'ENOENT') return {signals: [], total: 0, invalid: 0};
    throw error;
  }
  const signals = [];
  let total = 0;
  let invalid = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(box, name);
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      total++;
      invalid++;
      continue;
    }
    if (!stat.isFile()) continue;
    total++;
    if (stat.size > SIGNAL_MAX_BYTES) {
      invalid++;
      continue;
    }
    // 读取前再由 readSmallFileNoFollow 复核 lstat 类型与大小（防统计后被替换成链接或大文件）。
    const read = readSmallFileNoFollow(file, SIGNAL_MAX_BYTES);
    if (!read.ok) {
      invalid++;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      invalid++;
      continue;
    }
    const signal = validateStoredSignal(parsed, name);
    if (!signal) {
      invalid++;
      continue;
    }
    signals.push(signal);
  }
  signals.sort(newestFirst);
  return {signals, total, invalid};
}

/** 读取 inbox：先解析并校验 dir/inbox 安全（失败抛错，不跟随链接），不存在视为空。 */
function readInbox(dir) {
  const layout = resolveStoreDir(dir);
  if (!layout.boxExists) return {signals: [], total: 0, invalid: 0};
  return readInboxAt(layout.realBox);
}

/** <home>/.agents/local/evolution；home 缺省取 AGENT_ASSET_HOME，否则当前用户目录。只拼路径，不创建。 */
export function evolutionDirFor(home = process.env.AGENT_ASSET_HOME || os.homedir()) {
  if (typeof home !== 'string' || !home.trim()) fail('home 必须是非空路径字符串');
  return path.join(path.resolve(home), '.agents', 'local', 'evolution');
}

export function inboxDir(dir) {
  return path.join(resolveRoot(dir), 'inbox');
}

export function inboxPath(dir, id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) fail('信号 id 必须是 24 位小写十六进制');
  return path.join(inboxDir(dir), `${id}.json`);
}

/**
 * 确定性信号 id：sha256(JSON.stringify([source, kind, session, turn])) 的 hex 前 24 位。
 * 不依赖时间、outcome 或 features；重复投递同一会话同一轮次同一类型得到同一 id。
 */
export function signalIdFor(input) {
  return normalizeSignalInput(input, undefined).id;
}

/**
 * 校验并写入一条信号。
 * options.now：Date 或带时区 ISO 字符串（at 缺省时使用）；options.maxSignals：默认 200，正整数。
 * 返回 {added, id, path, pruned}：已有同 id 文件时不重写、不清理，added=false、pruned=0。
 * 校验失败、目录越界/经链接重定向、写入/清理错误都直接抛出（简短 Error，不含输入值）；
 * 校验或安全检查失败不创建任何文件或目录。
 */
export function addSignal(dir, input, options = {}) {
  const root = resolveRoot(dir);
  if (options !== undefined && !isPlainObject(options)) fail('options 必须是普通对象');
  const opts = options ?? {};
  const maxSignals = opts.maxSignals === undefined ? DEFAULT_MAX_SIGNALS : opts.maxSignals;
  if (!Number.isSafeInteger(maxSignals) || maxSignals < 1) fail('maxSignals 必须是正整数');
  // 先完成全部输入校验与路径安全检查，再创建目录。
  const signal = normalizeSignalInput(input, opts.now);
  let layout = resolveStoreDir(root);
  fs.mkdirSync(layout.realBox, {recursive: true});
  // 创建后复查：目录链仍无链接重定向、inbox 仍真实落在 evolution 目录内且都不在仓库内。
  layout = resolveStoreDir(root);
  if (!layout.boxExists) fail('inbox 目录不可用，已拒绝写入');
  const box = layout.realBox;
  const targetName = `${signal.id}.json`;
  const target = path.join(box, targetName);
  // 返回值保留 <dir>/inbox/<id>.json 的词法路径（正常布局下与真实路径相同）。
  const returnedPath = path.join(layout.lexicalBox, targetName);
  let existing = null;
  try {
    existing = fs.lstatSync(target);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  // 已存在同 id（含链接/损坏文件）时一律不改写、不跟随、不清理。
  if (existing) return {added: false, id: signal.id, path: returnedPath, pruned: 0};

  const temp = path.join(box, `.${signal.id}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temp, `${JSON.stringify(signal)}\n`, {encoding: 'utf8', flag: 'wx'});
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* 临时文件可能尚未创建或已随 rename 消失 */ }
    throw error;
  }

  // 容量清理：只淘汰通过严格校验且仍为 inbox 内普通文件的信号；链接、损坏文件与外部文件不动。
  let pruned = 0;
  const {signals} = readInboxAt(box);
  if (signals.length > maxSignals) {
    const excess = signals.length - maxSignals;
    const victims = [...signals].sort(oldestFirst).slice(0, excess);
    for (const victim of victims) {
      const victimPath = path.join(box, `${victim.id}.json`);
      let victimStat;
      try {
        victimStat = fs.lstatSync(victimPath);
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        throw error;
      }
      if (victimStat.isSymbolicLink() || !victimStat.isFile()) continue;
      try {
        fs.unlinkSync(victimPath);
        pruned++;
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error;
      }
    }
  }
  return {added: true, id: signal.id, path: returnedPath, pruned};
}

/**
 * 列出合法信号：按 at 倒序，同一时间按 id 升序。limit 缺省返回全部；limit=0 返回 []。
 * 不存在的 inbox 视为空；损坏/超 8 KiB/不合法文件跳过；不修改任何文件。
 * dir/inbox 经链接重定向、越出 dir 或位于仓库内时抛错（安全失败，不读取外部）。
 */
export function listSignals(dir, {limit} = {}) {
  let count = Infinity;
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit < 0) fail('limit 必须是非负整数');
    count = limit;
  }
  const {signals} = readInbox(dir);
  return Number.isFinite(count) ? signals.slice(0, count) : signals;
}

/**
 * 轻量计数（不返回任何信号对象；路径不安全时与 listSignals 一样抛错）：
 *   total   = inbox 下普通 *.json 文件数（含损坏/超限）
 *   valid   = 通过严格校验的数量
 *   invalid = total - valid
 *   oldestAt / newestAt = 合法信号的最早/最新时间（无则 null）
 *   byKind / byOutcome / byPriority = 全量枚举初始化为 0 的计数
 *   sampled = sampled=true 的合法信号数
 */
export function inboxSummary(dir) {
  const {signals, total, invalid} = readInbox(dir);
  const byKind = Object.fromEntries(SIGNAL_KINDS.map((key) => [key, 0]));
  const byOutcome = Object.fromEntries(SIGNAL_OUTCOMES.map((key) => [key, 0]));
  const byPriority = Object.fromEntries(SIGNAL_PRIORITIES.map((key) => [key, 0]));
  let sampled = 0;
  let oldestAt = null;
  let newestAt = null;
  for (const signal of signals) {
    byKind[signal.kind]++;
    byOutcome[signal.outcome]++;
    byPriority[signal.priority]++;
    if (signal.sampled) sampled++;
    if (oldestAt === null || signal.at < oldestAt) oldestAt = signal.at;
    if (newestAt === null || signal.at > newestAt) newestAt = signal.at;
  }
  return {total, valid: signals.length, invalid, oldestAt, newestAt, byKind, byOutcome, byPriority, sampled};
}

/**
 * 同目录临时文件 + rename 的原子文本写入；自动创建父目录。
 * 目标父目录是符号链接/junction 或目标文件本身是链接/junction 时拒绝写入（不跟随、不覆盖链接）；
 * 失败时清理临时文件并抛出（父目录可能已创建）。目标为目录等不可替换对象时 rename 失败，原目标不动。
 */
export function writeTextAtomic(filePath, text) {
  if (typeof filePath !== 'string' || !filePath.trim()) fail('目标文件路径必须是非空字符串');
  if (typeof text !== 'string') fail('写入内容必须是字符串');
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  const base = path.basename(target);
  fs.mkdirSync(dir, {recursive: true});
  let dirStat;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    fail('目标父目录不可用，已拒绝写入');
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) fail('目标父目录是符号链接或不是目录，已拒绝写入');
  let existing = null;
  try {
    existing = fs.lstatSync(target);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  if (existing && existing.isSymbolicLink()) fail('目标文件是符号链接或 junction，已拒绝覆盖');
  const temp = path.join(dir, `.${base}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temp, text, {encoding: 'utf8', flag: 'wx'});
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* 临时文件可能尚未创建或已随 rename 消失 */ }
    throw error;
  }
}

/** 原子写入 JSON（2 空格缩进 + 末尾换行）。 */
export function writeJsonAtomic(filePath, value) {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
