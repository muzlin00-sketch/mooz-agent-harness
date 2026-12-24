#!/usr/bin/env node
/**
 * hub-auto-sync.mjs —— agent-skills-hub 的用户级定时快进同步。
 *
 * 用法：
 *   node scripts/hub-auto-sync.mjs sync [--quiet] [--repo <dir>] [--home <dir>] [--timeout <ms>]
 *   node scripts/hub-auto-sync.mjs install [--interval <分钟>] [--dry-run] [--repo <dir>] [--home <dir>]
 *   node scripts/hub-auto-sync.mjs uninstall [--dry-run] [--repo <dir>] [--home <dir>]
 *   node scripts/hub-auto-sync.mjs status [--json] [--repo <dir>] [--home <dir>]
 *
 * 安全边界：不切换分支，不 stash，不跳过 hooks，不执行 merge/rebase/reset，不自动 push。
 * 只有原始输出与复查均干净的跟踪工作区，才允许由 Git 执行快进合并。
 * 状态和日志只写 <home>/.agents/local；--dry-run 不写文件、不调用系统任务工具。
 * 退出码：0 成功或 sync 已记录非致命结果（含 network-error）；1 参数/配置错误或无法记录结果。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const NAME = 'hub-auto-sync.mjs';
const OWNER = 'com.agent-skills-hub.autosync';
const TASK = 'AgentSkillsHubAutoSync';
const CRON_BEGIN = '# BEGIN agent-skills-hub-autosync';
const CRON_END = '# END agent-skills-hub-autosync';
const DEFAULT_INTERVAL = 60;
const DEFAULT_TIMEOUT = 30_000;
const LOG_LIMIT = 500;
const LOG_KEEP = 200;
const REASON_LIMIT = 300;
const USAGE = `用法：
  node scripts/hub-auto-sync.mjs sync [--quiet] [--repo <dir>] [--home <dir>]
       干净且仅落后时执行 git fetch（30 秒超时）与 merge --ff-only @{u}；不 push、不覆盖脏现场。
  node scripts/hub-auto-sync.mjs install [--interval <分钟>] [--dry-run] [--repo <dir>] [--home <dir>]
       注册用户级静默定时任务（默认每 60 分钟；--interval 仅取 1–59，或 60 的整数倍且不超过 1440，
       以保证 Linux cron 也合法）：macOS LaunchAgent / Windows 计划任务（conhost --headless）/ Linux crontab。
  node scripts/hub-auto-sync.mjs uninstall [--dry-run] [--home <dir>]
       卸载本定时任务，归档安装器生成的文件（不修改 crontab 中其他条目）；Windows 同时清理旧 VBS 包装。
  node scripts/hub-auto-sync.mjs status [--json] [--home <dir>]
       查看当前平台的安装状态及最近一次同步结果。
  全局：--help；--repo 默认取本脚本所在仓库，--home 默认取用户目录（或 AGENT_ASSET_HOME）。
  --dry-run：sync 不写状态日志；install/uninstall 只输出计划，不写文件、不调用系统任务工具。`;

class UsageError extends Error {}
const quote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const abs = (p) => path.resolve(p);
const stamp = () => new Date().toISOString();
function render(argv) { return argv.map(quote).join(' '); }
function reasonText(e, limit = 320) {
  return String(e instanceof Error ? e.message : e).replace(/\r\n?|[\n\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}
function missing(e) { return e && e.code === 'ENOENT'; }

export function parseArgs(argv) {
  const cfg = {
    command: null, repo: null, home: null, interval: DEFAULT_INTERVAL,
    quiet: false, json: false, dryRun: false, help: false, timeout: DEFAULT_TIMEOUT,
  };
  const seen = new Set();
  const one = (name) => { if (seen.has(name)) throw new UsageError(`${name} 重复出现`); seen.add(name); };
  const value = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} 需要取值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const split = a.match(/^--(repo|home|interval|timeout)=(.*)$/s);
    if (a === '--help' || a === '-h') { one('--help'); cfg.help = true; continue; }
    let booleanSeen = false;
    for (const flag of ['quiet', 'json', 'dry-run']) {
      const key = `--${flag}`;
      if (a === key) { one(key); cfg[flag === 'dry-run' ? 'dryRun' : flag] = true; booleanSeen = true; }
    }
    if (booleanSeen) continue;
    for (const flag of ['repo', 'home', 'interval', 'timeout']) {
      if (a === `--${flag}` || split?.[1] === flag) {
        one(`--${flag}`);
        cfg[flag] = split ? split[2] : value(a, i);
        if (!split) i++;
      }
    }
    if (a.startsWith('-')) {
      if (!['--help', '-h', '--quiet', '--json', '--dry-run', '--repo', '--home', '--interval', '--timeout'].includes(a) && !split) {
        throw new UsageError(`未知参数 ${a}（用 --help 查看用法）`);
      }
      continue;
    }
    if (cfg.command) throw new UsageError('只能指定一个子命令');
    if (!['sync', 'install', 'uninstall', 'status'].includes(a)) throw new UsageError(`未知子命令「${a}」`);
    cfg.command = a;
  }
  const allowed = {
    sync: ['--quiet', '--repo', '--home', '--timeout', '--dry-run', '--help'],
    install: ['--interval', '--repo', '--home', '--dry-run', '--help'],
    uninstall: ['--home', '--dry-run', '--help'],
    status: ['--home', '--repo', '--json', '--help'],
  };
  if (cfg.help) return cfg;
  if (!cfg.command) throw new UsageError('请指定子命令（用 --help 查看用法）');
  for (const key of seen) if (!allowed[cfg.command].includes(key)) throw new UsageError(`${key} 不能用于 ${cfg.command}`);
  if (seen.has('--home') && (typeof cfg.home !== 'string' || !cfg.home.trim())) throw new UsageError('--home 需要非空目录');
  if (seen.has('--repo') && (typeof cfg.repo !== 'string' || !cfg.repo.trim())) throw new UsageError('--repo 需要非空目录');
  if (seen.has('--interval')) {
    cfg.interval = /^[1-9][0-9]*$/.test(cfg.interval) ? Number(cfg.interval) : NaN;
    if (!Number.isSafeInteger(cfg.interval) || !isSupportedInterval(cfg.interval)) {
      throw new UsageError('--interval 仅支持 1–59 分钟，或 60 的整数倍且不超过 1440 分钟（保证 cron 周期合法）');
    }
  }
  if (seen.has('--timeout')) {
    cfg.timeout = /^[1-9][0-9]*$/.test(cfg.timeout) ? Number(cfg.timeout) : NaN;
    if (!Number.isSafeInteger(cfg.timeout) || cfg.timeout > 2_147_483_647) throw new UsageError('--timeout 必须是整数毫秒（至少 1）');
  }
  return cfg;
}

/** --interval 的合法取值：1–59 任意分钟；60–1440 之间仅接受 60 的整数倍。 */
export function isSupportedInterval(minutes) {
  if (!Number.isSafeInteger(minutes) || minutes < 1) return false;
  if (minutes < 60) return true;
  return minutes <= 1440 && minutes % 60 === 0;
}

/** 由合法分钟数生成 5 字段 cron 周期；不理解的值直接拒绝，绝不拼出非法表达式。 */
export function cronSchedule(minutes) {
  if (!isSupportedInterval(minutes)) throw new UsageError('--interval 仅支持 1–59 分钟，或 60 的整数倍且不超过 1440 分钟');
  if (minutes < 60) return `*/${minutes} * * * *`;
  if (minutes === 1440) return '0 0 * * *';
  const hours = minutes / 60;
  return hours === 1 ? '0 * * * *' : `0 */${hours} * * *`;
}

function git(repo, args, {timeout = DEFAULT_TIMEOUT, ...opts} = {}) {
  return spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', timeout, windowsHide: true,
    maxBuffer: 16 * 1024 * 1024, ...opts,
  });
}
function ok(r, extra = []) { return r.status === 0 && !r.error && extra.every((n) => r.status === n); }
function gitErr(r) {
  if (r.error?.code === 'ETIMEDOUT') return 'git 操作超时';
  return reasonText(r.stderr || r.error?.message || `git 退出码 ${r.status}`);
}
function short(r) { return ok(r) ? r.stdout.trim().slice(0, 12) : ''; }

function withResolvedTail(target, rest) {
  const parts = rest.split(path.sep).filter(Boolean);
  const lexical = path.join(abs(target), ...parts);
  try { return fs.realpathSync.native ? fs.realpathSync.native(lexical) : fs.realpathSync(lexical); }
  catch (e) { if (!missing(e) && e.code !== 'ENOTDIR') throw e; }
  const missingTail = [];
  let prefix = lexical;
  for (;;) {
    const parent = path.dirname(prefix);
    if (parent === prefix) break;
    missingTail.unshift(path.basename(prefix));
    prefix = parent;
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(prefix) : fs.realpathSync(prefix);
      // prefix 是整个词法路径的前缀；追加调用方给定的尾部而不是仅追加最末段。
      return path.resolve(real, ...parts, ...missingTail);
    } catch (inner) { if (!missing(inner) && inner.code !== 'ENOTDIR') throw inner; }
  }
  return path.resolve(lexical);
}
export function pathsFor(cfg, platform = process.platform) {
  const home = abs(cfg.home ?? process.env.AGENT_ASSET_HOME ?? os.homedir());
  const repo = abs(cfg.repo ?? path.resolve(path.dirname(SCRIPT), '..'));
  const resolvedRepo = withResolvedTail(repo, '');
  const resolvedHome = withResolvedTail(home, '');
  const base = path.join(home, '.agents', 'local');
  const resolvedBase = withResolvedTail(base, '');
  const relative = path.relative(resolvedRepo, resolvedBase);
  const lexicalRelative = path.relative(withResolvedTail(repo, ''), withResolvedTail(base, ''));
  const inside = [relative, lexicalRelative].some((r) => r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)));
  if (inside) {
    throw new UsageError(`状态目录 ${base} 位于仓库 ${repo} 内部；请用 --home 指定独立用户目录`);
  }
  const userHome = platform === 'win32' ? path.win32.normalize(home) : home;
  const p = {home: userHome, resolvedHome: withResolvedTail(home, ''), repo, base, platform, taskName: TASK,
    state: path.join(base, 'hub-auto-sync.state.json'), log: path.join(base, 'hub-auto-sync.log')};
  if (platform === 'darwin') {
    p.servicePath = path.join(p.resolvedHome, 'Library', 'LaunchAgents', `${OWNER}.plist`);
  }
  p.marker = path.join(base, 'hub-auto-sync-cron.marker');
  p.legacyVbs = path.join(base, 'hub-auto-sync-hidden.vbs');
  return p;
}

function requireExistingDir(dir, label) {
  let st;
  try { st = fs.statSync(dir); } catch { throw new UsageError(`${label}不存在：${dir}`); }
  if (!st.isDirectory()) throw new UsageError(`${label}不是目录：${dir}`);
  return withResolvedTail(dir, '');
}
function canonicalUserPaths(cfg, platform = process.platform) {
  const p = pathsFor(cfg, platform);
  let b;
  try { b = requireExistingDir(p.base, '状态目录'); } catch (e) { b = null; }
  if (b !== null) {
    // 含仓库或其 .git 位于状态目录内部，不能把调用方的路径换成仓库外的别名。
    for (const repo of [p.repo, path.join(p.repo, '.git')]) {
      const known = withResolvedTail(repo, '');
      const rel = path.relative(b, known);
      if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) {
        throw new UsageError(`状态目录 ${p.base} 与仓库元数据重叠；请用 --home 指定仓库外目录`);
      }
    }
  }
  if (platform === 'darwin') {
    // 系统配置固定在真实用户目录，不跟随调用参数指向的仓库内别名。
    const actual = path.join(p.resolvedHome, 'Library', 'LaunchAgents', `${OWNER}.plist`);
    p.writeServicePath = fs.existsSync(path.dirname(actual)) ? path.join(requireExistingDir(path.dirname(actual), 'LaunchAgents 目录'), path.basename(actual)) : actual;
  }
  return p;
}

function readFile(file) {
  try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
  catch (e) { if (missing(e)) return null; throw e; }
}
function requireRealDir(dir, label) {
  let st;
  try { st = fs.statSync(dir); } catch { throw new UsageError(`${label}不存在：${dir}`); }
  if (!st.isDirectory()) throw new UsageError(`${label}不是目录：${dir}`);
  try { return fs.realpathSync.native ? fs.realpathSync.native(dir) : fs.realpathSync(dir); }
  catch { return dir; }
}
function writeAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, {encoding: 'utf8', mode, flag: 'wx'});
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
function archiveOwned({name, contents, protect, backupRoot}) {
  if (contents === null) return null;
  // 只归档安装器自己的任务或 crontab 正文；protect 是当前任务文件或安装记录（普通文件），
  // 校验其真实路径不与归档目标重合，防止把归档写到正在使用的配置上。
  if (!fs.existsSync(backupRoot)) fs.mkdirSync(backupRoot, {recursive: true, mode: 0o700});
  const target = requireRealDir(backupRoot, '归档根目录');
  const known = new Set([abs(protect), resolveExistingPath(protect, '受保护的配置路径')]);
  const destination = path.join(target, `${stamp().replace(/[:.]/g, '-')}-${name}`);
  if (known.has(abs(destination)) || known.has(abs(path.dirname(destination))) || fs.existsSync(destination)) {
    throw new Error('归档路径与当前配置或已有文件重合，拒绝覆盖');
  }
  fs.mkdirSync(target, {recursive: true});
  writeAtomic(destination, contents);
  return destination;
}

// 解析一个已存在的文件或目录到真实路径（归档保护对象可能是 LaunchAgent plist 或安装标记文件）。
function resolveExistingPath(p, label) {
  try { fs.statSync(p); } catch { throw new UsageError(`${label}不存在：${p}`); }
  try { return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p); }
  catch { return abs(p); }
}

// 读取计划任务的真实动作（不是 LIST 文本或备注）：Get-ScheduledTask 返回 Unicode 的 Execute/Arguments，
// 经 UTF-8 JSON 交给 Node；统一转成数组以兼容零个、单个或多个动作。
function scheduledTaskActions(taskName) {
  const name = String(taskName).replace(/'/g, "''");
  const script = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()',
    `$t = Get-ScheduledTask -TaskName '${name}' -TaskPath '\\' -ErrorAction Stop`,
    'ConvertTo-Json -InputObject @($t.Actions | ForEach-Object { [pscustomobject]@{ Execute = [string]$_.Execute; Arguments = [string]$_.Arguments } }) -Compress',
  ].join('\n');
  const query = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    {encoding: 'utf8', timeout: 15_000, windowsHide: true});
  if (!ok(query)) return {actions: null, error: query.error?.message || '计划任务未找到或查询失败'};
  try {
    const parsed = JSON.parse(String(query.stdout ?? '').replace(/^\uFEFF/, '').trim());
    const list = parsed == null ? [] : Array.isArray(parsed) ? parsed : [parsed];
    return {actions: list.filter((a) => a && typeof a === 'object' && !Array.isArray(a))};
  } catch {
    return {actions: null, error: '计划任务查询输出无法解析'};
  }
}

// 取 Windows 命令行首个独立参数（支持双引号包住的首参数）；--headlessXYZ 等拼接值不会被当成 --headless。
function firstTaskArgument(value) {
  const s = String(value ?? '').replace(/^\s+/, '');
  if (!s) return null;
  if (s[0] === '"') {
    const end = s.indexOf('"', 1);
    if (end === -1) return null;
    const rest = s.slice(end + 1);
    if (rest !== '' && !/^[ \t]/.test(rest)) return null;
    return s.slice(1, end);
  }
  return s.match(/^[^\s]+/)?.[0] ?? null;
}

// 仅接受唯一动作：可执行文件 basename 精确为 conhost.exe，首参数恰为 --headless，且不是旧 VBS 包装。
function conhostTaskCommand(actions) {
  if (!Array.isArray(actions) || actions.length !== 1) return null;
  const action = actions[0];
  if (typeof action.Execute !== 'string') return null;
  if (action.Arguments != null && typeof action.Arguments !== 'string') return null;
  const execute = action.Execute.trim();
  const args = String(action.Arguments ?? '').trim();
  if (!execute || /[\r\n]/.test(execute)) return null;
  let binary = execute;
  if (binary.length >= 2 && binary.startsWith('"') && binary.endsWith('"')) binary = binary.slice(1, -1).trim();
  if (!binary || /["\r\n]/.test(binary)) return null;
  if ((binary.split(/[\\/]/).pop() ?? '').toLowerCase() !== 'conhost.exe') return null;
  if (firstTaskArgument(args)?.toLowerCase() !== '--headless') return null;
  if (/wscript(?:\.exe)?|\.vbs\b/i.test(`${execute} ${args}`)) return null;
  const shown = /^".*"$/.test(execute) || !/\s/.test(execute) ? execute : `"${execute}"`;
  return args ? `${shown} ${args}` : shown;
}

function inspectService(p) {
  if (p.platform === 'darwin') {
    const contents = readFile(p.servicePath);
    const loaded = spawnSync('launchctl', ['print', `gui/${process.getuid()}/${OWNER}`], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
    return {installed: contents !== null && ok(loaded), loaded: ok(loaded), contents, service: OWNER, path: p.servicePath, ...(!ok(loaded) ? {runtimeReason: loaded.error?.message || `launchd 未加载（退出码 ${loaded.status}）`} : {})};
  }
  if (p.platform === 'win32') {
    const task = scheduledTaskActions(p.taskName);
    const path = conhostTaskCommand(task.actions);
    return {installed: path !== null, service: p.taskName, path, ...(task.error ? {runtimeReason: task.error} : {})};
  }
  const crontab = spawnSync('crontab', ['-l'], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
  const text = ok(crontab) ? crontab.stdout.replace(/^\uFEFF/, '') : '';
  const lines = text.split(/\r?\n/);
  const installed = lines.includes(CRON_BEGIN) && lines.includes(CRON_END) && lines.indexOf(CRON_BEGIN) < lines.indexOf(CRON_END);
  return {installed, service: 'user-crontab', ...(!ok(crontab) ? {runtimeReason: crontab.error?.message || '未读取到 crontab，可能尚未安装'} : {})};
}

function planService(p, {repo, interval}) {
  const sync = abs(path.join(repo, 'scripts', NAME));
  if (p.platform === 'darwin') {
    const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const args = [process.execPath, sync, 'sync', '--quiet', '--home', p.home].map((arg) => `      <string>${xml(arg)}</string>`).join('\n');
    const file = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">', '<dict>',
      '  <key>Label</key>', `  <string>${xml(OWNER)}</string>`,
      '  <key>ProgramArguments</key>', '  <array>', args, '  </array>',
      '  <key>StartInterval</key>', `  <integer>${interval * 60}</integer>`,
      '  <key>RunAtLoad</key>', '  <true/>',
      '  <key>StandardOutPath</key>', `  <string>${xml(p.log)}</string>`,
      '  <key>StandardErrorPath</key>', `  <string>${xml(p.log)}</string>`,
      '</dict>', '</plist>', '',
    ].join('\n');
    return {path: p.servicePath, file, commands: [['launchctl', ['unload', p.servicePath]], ['launchctl', ['load', '-w', p.servicePath]]], runtimeCommands: []};
  }
  if (p.platform === 'win32') {
    const exe = (s) => `"${String(s).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    const conhost = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
    const taskRun = [`${exe(conhost)} --headless`, exe(process.execPath), exe(sync), 'sync --quiet', '--repo', exe(repo), '--home', exe(p.home)].join(' ');
    const commands = [['schtasks.exe', ['/Create', '/F', '/SC', 'MINUTE', '/MO', String(interval), '/TN', p.taskName, '/TR', taskRun]]];
    return {commands, runtimeCommands: []};
  }
  if (p.platform !== 'linux') throw new UsageError(`不支持在此平台 ${p.platform} 注册定时任务`);
  const command = `cd ${quote(repo)} && ${quote(process.execPath)} ${quote(sync)} sync --quiet --home ${quote(p.home)}`;
  const frequency = cronSchedule(interval);
  const block = `${CRON_BEGIN}\n${frequency} ${command}\n${CRON_END}\n`;
  const old = spawnSync('crontab', ['-l'], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
  if (old.error || (!ok(old) && !/no crontab/i.test(`${old.stderr}\n${old.stdout}`))) {
    throw new Error(`无法读取 crontab：${old.error?.message || reasonText(old.stderr)}`);
  }
  const existing = ok(old) ? old.stdout : '';
  const kept = unchangedCrontab(existing);
  return {path: 'user-crontab', file: `${kept.trimEnd() ? kept.replace(/\s*$/, '\n') : ''}${block}`, commands: [['crontab', ['-']]], runtimeCommands: []};
}

// Linux 的定时任务由安装器拥有；保留所有相邻条目，发现标记异常则拒绝重写。
export function unchangedCrontab(existing) {
  const lines = existing.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const trim = (l) => l.endsWith('\r') ? l.slice(0, -1) : l;
  const begin = lines.map(trim).filter((l) => l === CRON_BEGIN);
  const end = lines.map(trim).filter((l) => l === CRON_END);
  if (begin.length !== end.length || begin.length > 1) {
    throw new Error(`crontab 的自动同步标记不成对或被其他安装器占用；请人工合并，不覆盖现有 crontab`);
  }
  const b = lines.findIndex((l) => trim(l) === CRON_BEGIN);
  const e = lines.findIndex((l) => trim(l) === CRON_END);
  if (b >= 0) {
    if (b >= e) throw new Error('crontab 的自动同步标记顺序异常；请人工检查');
    const remaining = lines.slice(0, b).concat(lines.slice(e + 1));
    return remaining.join('\n') + (remaining.length ? '\n' : '');
  }
  return existing.replace(/\r\n?/g, '\n');
}

function callRuntime(command, args, input) {
  const r = spawnSync(command, args, {encoding: 'utf8', timeout: 15_000, windowsHide: true, ...(input === undefined ? {} : {input})});
  if (r.error) throw new Error(`${command} 执行失败：${r.error.message}`);
  if (!ok(r)) throw new Error(`${command} 退出码 ${r.status}：${reasonText(r.stderr || r.stdout)}`);
}

function installOrRemove(cfg, install) {
  const p = canonicalUserPaths(cfg);
  const repo = requireRealDir(p.repo, '仓库目录');
  let plan;
  let existing = null;
  if (install) {
    const script = abs(path.join(repo, 'scripts', NAME));
    if (!fs.existsSync(script)) throw new UsageError(`缺少同步入口：${script}`);
    const previous = p.platform === 'darwin' ? readFile(p.servicePath) : null;
    if (p.platform === 'darwin' && previous !== null) {
      // 不覆盖用户已有的实体或手中管理的其他任务；只允许幂等重写本工具的 plist。
      if (!PreviousLaunchAgent(previous, p)) throw new Error(`已有非本工具生成的任务文件，拒绝覆盖：${p.servicePath}`);
    }
    plan = planService(p, {repo, interval: cfg.interval});
  } else {
    const service = inspectService(p);
    const previous = service.contents;
    if (p.platform === 'linux') {
      const marker = readFile(p.marker);
      // 无安装记录时不猜也不改写 crontab；存在记录时才移除块并归档旧正文。
      if (marker === null) return {platform: p.platform, changed: false, state: 'not-installed', ...(cfg.dryRun ? {dryRun: true} : {})};
      const raw = spawnSync('crontab', ['-l'], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
      if (!ok(raw) && !/no crontab/i.test(`${raw.stderr}\n${raw.stdout}`)) throw new Error('无法读取 crontab，未改动现有条目');
      const text = ok(raw) ? raw.stdout : '';
      // 仍按安装记录里的仓库重新校验路径，防止卸载时 --home 指向仓库内部而绕过保护。
      canonicalUserPaths({...cfg, repo: marker.trim()});
      const keep = text.replace(/\r\n?/g, '\n');
      const next = unchangedCrontab(keep);
      plan = {path: 'user-crontab', commands: next === keep.replace(/\r\n?/g, '\n') ? [] : [['crontab', ['-']]], input: next};
      existing = text;
    } else if (p.platform === 'win32') {
      let legacy = null;
      // 旧 VBS 留在用户目录；卸载任务后单独删除它，且不改动用户其他内容。
      try { legacy = fs.lstatSync(p.legacyVbs); } catch (e) { if (!missing(e)) throw e; }
      if (!service.installed && legacy === null) return {platform: p.platform, changed: false, state: 'not-installed', ...(cfg.dryRun ? {dryRun: true} : {})};
      plan = {commands: service.installed ? [['schtasks.exe', ['/Delete', '/TN', p.taskName, '/F']]] : [], cleanLegacy: legacy !== null};
    } else {
      if (previous === null) return {platform: p.platform, changed: false, state: 'not-installed', ...(cfg.dryRun ? {dryRun: true} : {})};
      if (!service.installed) throw new Error(`任务配置仍在但系统任务未注册：${p.servicePath}；请检查后重试 uninstall`);
      plan = {path: p.servicePath, commands: [['launchctl', ['unload', '-w', p.servicePath]]]};
      existing = previous;
    }
  }
  const changed = plan.commands.length > 0 || Boolean(plan.cleanLegacy);
  if (cfg.dryRun) {
    return {platform: p.platform, dryRun: true, changed, ...(plan.path === 'user-crontab' ? {} : {path: p.path}), commands: plan.commands.map(([c, a]) => render([c, ...a]))};
  }
  // 系统任务变更与备份的失败都向上抛出；执行前先记录旧配置的归档副本。
  if (!install && p.platform !== 'win32' && existing !== null) {
    // Linux 的归档目标就在状态目录内，保护的是安装记录本身；不能把整个目录当成受保护文件。
    plan.archive = archiveOwned({name: 'uninstalled', contents: existing, protect: p.platform === 'linux' ? p.marker : p.servicePath, backupRoot: p.base});
  }
  if (install && p.platform === 'darwin') {
    if (readFile(plan.path) !== plan.file) {
      writeAtomic(plan.path, plan.file, 0o600);
      if (p.writeServicePath && p.writeServicePath !== plan.path) {
        const known = (() => { try { return fs.lstatSync(p.writeServicePath); } catch (e) { if (missing(e)) return null; throw e; } })();
        if (known && (!known.isFile() || known.nlink !== 1 || known.ino !== fs.statSync(plan.path).ino)) throw new Error(`LaunchAgent 目标与预期文件不同，拒绝覆盖：${p.writeServicePath}`);
        fs.mkdirSync(path.dirname(p.writeServicePath), {recursive: true});
        fs.writeFileSync(p.writeServicePath, plan.file, {encoding: 'utf8', mode: 0o600});
      }
    }
  }
  if (install && p.platform === 'darwin') {
    // 先停自己的旧任务；未加载时返回非零，忽略后照常加载新配置。
    const prior = inspectService(p);
    if (prior.loaded) callRuntime(plan.commands[0][0], plan.commands[0][1]);
    callRuntime(...plan.commands[1]);
  } else {
    for (const [command, args] of plan.commands) callRuntime(command, args, install && p.platform === 'linux' ? plan.file : plan.input);
  }
  if (!install && p.platform === 'win32' && plan.cleanLegacy) {
    // 只删除历史生成器的 VBS 本身，不触碰同目录或链接目标中的其他内容。
    try { fs.unlinkSync(p.legacyVbs); } catch (e) { if (!missing(e)) throw e; }
  }
  if (install && p.platform === 'linux') writeAtomic(p.marker, `${repo}\n`);
  if (!install && p.platform === 'linux') {
    try { fs.unlinkSync(p.marker); } catch (e) { if (!missing(e)) throw e; }
  }
  return {platform: p.platform, dryRun: false, changed, ...(plan.path === 'user-crontab' ? {} : {path: p.path}), service: p.platform === 'linux' ? 'user-crontab' : p.platform === 'darwin' ? OWNER : TASK, ...(plan.archive ? {archive: plan.archive} : {})};
}
function PreviousLaunchAgent(text, p) {
  // plist 是固定字段 XML；确认 Label、日志路径、脚本参数均归属本安装器，再允许更新。
  return text.includes(`<string>${OWNER}</string>`) &&
    text.includes(`<string>${p.log.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`) &&
    text.includes(`<string>${path.join(p.repo, 'scripts', NAME).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`);
}
function writeStatus(p, state, cfg) {
  if (cfg.dryRun) return;
  fs.mkdirSync(p.base, {recursive: true});
  writeAtomic(p.state, JSON.stringify(state, null, 2) + '\n');
  const line = [stamp(), state.result, state.oldSha ? `${state.oldSha.slice(0, 12)}->${state.newSha?.slice(0, 12) || state.oldSha.slice(0, 12)}` : '', reasonText(state.reason || '', REASON_LIMIT)].filter(Boolean).join(' ');
  const old = readFile(p.log);
  const lines = [...(old ?? '').split(/\r?\n/).filter(Boolean), line].slice(-LOG_KEEP);
  writeAtomic(p.log, `${lines.join('\n')}\n`);
}
function reportSync(state, quiet) {
  if (!quiet) process.stdout.write(`${JSON.stringify(state)}\n`);
}
function sync(cfg, p = pathsFor(cfg)) {
  const state = {time: stamp(), result: '', oldSha: '', newSha: '', branch: '', reason: '', ...(cfg.dryRun ? {dryRun: true} : {})};
  const done = (result, reason = '') => {
    state.result = result;
    state.reason = reason;
    try { writeStatus(p, state, cfg); } catch (e) { process.stderr.write(`${NAME}: 写入同步状态失败：${reasonText(e)}\n`); return false; }
    reportSync(state, cfg.quiet);
    return true;
  };
  let repo;
  try { repo = requireRealDir(p.repo, '仓库目录'); }
  catch (e) { return done('skipped-no-repo', e.message); }
  const probe = git(repo, ['rev-parse', '--show-toplevel'], {timeout: 5_000});
  if (!ok(probe) || path.resolve(probe.stdout.trim()).toLowerCase() !== path.resolve(repo).toLowerCase() && process.platform === 'win32') {
    return done('skipped-no-repo', '目标目录不是 git 工作树根');
  }
  if (path.resolve(probe.stdout.trim()) !== fs.realpathSync(repo)) return done('skipped-no-repo', '目标目录不是顶层工作树根');
  const head = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}'], {timeout: 5_000});
  if (!ok(head)) return done('skipped-no-upstream', gitErr(head));
  state.oldSha = head.stdout.trim();
  state.newSha = state.oldSha;
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const own = git(repo, ['rev-parse', '--absolute-git-dir']);
  if (!ok(common) || !ok(own)) return done('skipped-no-upstream', '无法定位 Git 元数据');
  const branch = git(repo, ['symbolic-ref', '-q', 'HEAD']);
  if (!ok(branch) || !branch.stdout.startsWith('refs/heads/')) return done('skipped-no-upstream', '处于 detached HEAD');
  state.branch = branch.stdout.trim().slice('refs/heads/'.length);
  const tracked = git(repo, ['rev-parse', '--verify', '@{u}^{commit}'], {timeout: 5_000});
  if (!ok(tracked)) return done('skipped-no-upstream', '当前分支未配置上游跟踪分支');
  // 原始状态供钩子拒绝或磁盘变化时作为判定依据；仓库锁与未完成操作优先。
  const rawStatus = git(repo, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!ok(rawStatus)) return done('skipped-busy', gitErr(rawStatus));
  const busyPaths = ['index.lock', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']
    .flatMap((name) => [path.join(common.stdout.trim(), name), path.join(own.stdout.trim(), name)]);
  if (busyPaths.some((file) => fs.existsSync(file))) {
    return done('skipped-busy', '仓库有锁或进行中的 Git 操作');
  }
  if (rawStatus.stdout.length !== 0) return done('skipped-dirty', '存在未提交改动或未跟踪文件');
  // 配置的 hooksPath 被拒绝时也不拉取，避免在自己的校验未启用时合并。
  const hooks = git(repo, ['rev-parse', '--git-path', 'hooks']);
  if (!ok(hooks)) return done('skipped-busy', gitErr(hooks));
  const configuredHooks = path.resolve(repo, hooks.stdout.trim()).replace(/[\\/]+$/, '');
  const expectedHooks = path.resolve(repo, '.githooks');
  const sameHooks = process.platform === 'win32' ? configuredHooks.toLowerCase() === expectedHooks.toLowerCase() : configuredHooks === expectedHooks;
  if (!fs.existsSync(path.resolve(expectedHooks, 'post-merge')) || !sameHooks) {
    return done('skipped-hooks', '未启用本仓 .githooks；请先运行 node scripts/hub-maintenance.mjs mount');
  }
  // fetch 后再复查工作区与分支，防止用户并发编辑或切分支。
  const fetch = git(repo, ['fetch', '--quiet'], {timeout: cfg.timeout});
  if (fetch.error?.code === 'ETIMEDOUT') return done('network-error', 'git fetch 超时');
  if (!ok(fetch)) return done('network-error', gitErr(fetch));
  // Fetch 期间用户可能已切分支、开始编辑或新建提交，以下每次复查失败均停在原地。
  const recheck = () => {
    const h = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}'], {timeout: 5_000});
    const b = git(repo, ['symbolic-ref', '-q', 'HEAD'], {timeout: 5_000});
    const s = git(repo, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const u = git(repo, ['rev-parse', '--verify', '@{u}^{commit}'], {timeout: 5_000});
    return ok(h) && ok(b) && b.stdout.trim() === branch.stdout.trim() && h.stdout === head.stdout &&
      ok(s) && s.stdout === rawStatus.stdout && ok(u) && busyPaths.every((file) => !fs.existsSync(file));
  };
  if (!recheck()) return done('skipped-busy', '工作区、分支或上游在 fetch 时变化');
  const count = git(repo, ['rev-list', '--left-right', '--count', 'refs/heads/' + state.branch + '...@{u}'], {timeout: 5_000});
  const counts = count.stdout.trim().split(/\s+/).filter(Boolean);
  if (!counts.length || count.status !== 0 || counts.length !== 2 || counts.some((n) => !/^[0-9]+$/.test(n))) {
    return done('skipped-diverged', `rev-list 计数不可用：status=${count.status} out=${JSON.stringify(count.stdout)} err=${reasonText(count.stderr)}`);
  }
  const ahead = Number(counts[0]);
  const behind = Number(counts[1]);
  if (ahead > 0) return done('skipped-diverged', `本地领先 ${ahead}，落后 ${behind}`);
  const remote = git(repo, ['rev-parse', '--verify', '@{u}^{commit}'], {timeout: 5_000});
  if (!ok(remote)) return done('network-error', gitErr(remote));
  if (behind === 0 && ahead === 0) {
    const countAfterFetch = git(repo, ['rev-list', '--left-right', '--count', 'refs/heads/' + state.branch + '...@{u}'], {timeout: 5_000});
    if (!ok(countAfterFetch) || countAfterFetch.stdout.trim() !== '0\t0') return done('skipped-busy', '复查时上游又前进');
    return done('up-to-date', '');
  }
  if (!recheck()) return done('skipped-busy', '计算快进前工作区发生变化');
  const branchNow = git(repo, ['symbolic-ref', '-q', 'HEAD']);
  if (!ok(branchNow) || branchNow.stdout.trim() !== branch.stdout.trim()) return done('skipped-busy', '分支在快进校验前变更');
  const ffCheck = git(repo, ['merge-base', '--is-ancestor', state.oldSha, remote.stdout.trim()]);
  if (ffCheck.status !== 0 && ffCheck.status !== 1) return done('skipped-diverged', gitErr(ffCheck));
  if (ffCheck.status === 1) return done('skipped-diverged', `不可快进：ahead=${ahead} behind=${behind} old=${state.oldSha} head=${short(head)} u=${remote.stdout.trim()} git=${ffCheck.status}/${ffCheck.error?.message || ''} ${ffCheck.stdout.trim()} ${reasonText(ffCheck.stderr)}`);
  const merged = git(repo, ['merge', '--ff-only', remote.stdout.trim()], {timeout: cfg.timeout});
  const now = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
  state.newSha = short(now) ? now.stdout.trim() : state.oldSha;
  if (!ok(merged)) {
    // git 可能已推进 HEAD 后被 post-merge 钩子/输出报错；状态如实保留当前 SHA，不推动第二次合并。
    return done('merge-failed', gitErr(merged));
  }
  if (now.stdout.trim() !== remote.stdout.trim()) return done('merge-failed', '快进完成但 HEAD 与已获取的上游不一致');
  return done('updated', '');
}

function readState(p) {
  try {
    const st = readFile(p.state);
    if (st === null) return null;
    const parsed = JSON.parse(st);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {invalid: true};
  } catch (e) { return {invalid: true, error: reasonText(e)}; }
}
function status(cfg) {
  const p = canonicalUserPaths(cfg);
  const service = inspectService(p);
  const state = readState(p);
  const result = {...service, recent: state, logPath: p.log, ...(p.platform === 'linux' && readFile(p.marker) === null ? {installed: false} : {})};
  delete result.contents;
  if (cfg.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else {
    process.stdout.write(`自动同步：${result.installed ? '已安装' : '未安装'}（${result.service}）\n`);
    if (result.path) process.stdout.write(`任务文件：${result.path}\n`);
    if (state) process.stdout.write(`最近同步：${state.time ?? '未知'} · ${state.result ?? '未知'}${state.reason ? ` · ${state.reason}` : ''}\n`);
    else process.stdout.write('最近同步：暂无记录\n');
  }
  return result;
}

export function main(argv) {
  let cfg;
  try {
    cfg = parseArgs(argv);
    if (cfg.help) { process.stdout.write(USAGE + '\n'); return 0; }
    if (cfg.command === 'sync') {
      // 路径校验失败（状态目录与仓库互相包含等）必须直接报错，不能退回 pathsFor 绕过保护。
      return sync(cfg, canonicalUserPaths(cfg)) ? 0 : 1;
    }
    const result = cfg.command === 'status' ? status(cfg) : installOrRemove(cfg, cfg.command === 'install');
    if (cfg.command !== 'status') process.stdout.write(JSON.stringify(result) + '\n');
    return 0;
  } catch (e) {
    process.stderr.write(`${NAME}: ${reasonText(e)}${e instanceof UsageError ? `\n\n${USAGE}` : ''}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT)) process.exitCode = main(process.argv.slice(2));
