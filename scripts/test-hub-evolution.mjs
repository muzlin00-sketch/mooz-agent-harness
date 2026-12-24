#!/usr/bin/env node
/**
 * hub-evolution 离线回归：store 共享库 + hub-evolution.mjs CLI。
 *
 * 所有数据放在 os.tmpdir() 下的临时沙箱：每个用例用独立临时 home，子进程的
 * HOME / USERPROFILE / AGENT_ASSET_HOME 全部指向沙箱；不读取也不写入真实用户目录、
 * DSH profile、系统计划任务或仓库数据；不联网、不调用模型。结束时清理临时沙箱。
 * 安全用例会在临时沙箱内创建目录符号链接/junction（Windows 用 junction），
 * 链接目标都位于同一临时沙箱；清理时逐项 lstat，链接本身只 unlink/rmdir，不跟随进目标。
 *
 * 用法：node scripts/test-hub-evolution.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(HERE, 'hub-evolution.mjs');
const store = await import(pathToFileURL(path.join(HERE, 'lib', 'evolution-store.mjs')).href);

// Windows CI runner 的 TEMP 可能是 8.3 短路径；生产 store/CLI 用 realpathSync.native 规范化，
// 测试也必须优先用 native 真实路径，否则所有基于 tmpRoot 的 home/dir 断言都会与 CLI 输出不一致。
const tempRootRaw = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-evolution-test-'));
const tmpRoot = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(tempRootRaw) : fs.realpathSync(tempRootRaw);
// 子进程的用户目录兜底也指向沙箱；即使实现错误地忽略 AGENT_ASSET_HOME，也不会碰到真实 home。
const sandboxHome = path.join(tmpRoot, 'os-home-guard');
let homeSeq = 0;

function freshHome(label) {
  const dir = path.join(tmpRoot, `${label}-${++homeSeq}`, 'home');
  fs.mkdirSync(dir, {recursive: true});
  return dir;
}
const evoOf = (home) => path.join(home, '.agents', 'local', 'evolution');
const inboxOf = (dir) => path.join(dir, 'inbox');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/** 创建指向目录的链接：Windows 用 junction（无需管理员权限；lstat.isSymbolicLink() 为 true），其余平台用 dir 符号链接。 */
function linkDir(target, linkPath) {
  fs.symlinkSync(path.resolve(target), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

/** 尝试创建文件符号链接；平台禁止时返回 false，由用例改用 junction 或跳过该子断言。 */
function tryLinkFile(target, linkPath) {
  try {
    fs.symlinkSync(path.resolve(target), linkPath, 'file');
    return true;
  } catch (error) {
    if (error && ['EPERM', 'EACCES', 'EINVAL', 'ENOTSUP', 'ENOSYS'].includes(error.code)) return false;
    throw error;
  }
}

/** 删除单个链接条目本身（不进入目标）。 */
function removeLinkEntry(linkPath) {
  try {
    fs.unlinkSync(linkPath);
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EISDIR')) {
      try {
        fs.rmdirSync(linkPath);
      } catch (inner) {
        if (!inner || inner.code !== 'ENOENT') throw inner;
      }
    } else if (!error || error.code !== 'ENOENT') {
      throw error;
    }
  }
}

/** 安全递归清理：lstat 识别链接/junction 时只删除链接条目，绝不递归进入链接目标。 */
function safeRemoveTree(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    removeLinkEntry(target);
    return;
  }
  if (!stat.isDirectory()) {
    fs.unlinkSync(target);
    return;
  }
  for (const name of fs.readdirSync(target)) safeRemoveTree(path.join(target, name));
  fs.rmdirSync(target);
}

/** 调 CLI：cwd 与所有 home 环境变量都在沙箱内；envHome 为空串时走 os.homedir()（= sandboxHome）。 */
function cli(args, {envHome = sandboxHome, cwd = tmpRoot} = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: {...process.env, HOME: sandboxHome, USERPROFILE: sandboxHome, AGENT_ASSET_HOME: envHome},
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
}

function parseOk(result, message = '') {
  assert.equal(result.status, 0, `${message} status=${result.status} stderr=${result.stderr}`);
  assert.equal(result.stderr, '', `${message} 不应有 stderr`);
  return JSON.parse(result.stdout);
}

function walkFiles(target) {
  const stat = fs.lstatSync(target);
  if (stat.isFile()) return [target];
  if (!stat.isDirectory()) return [];
  const out = [];
  for (const name of fs.readdirSync(target)) out.push(...walkFiles(path.join(target, name)));
  return out;
}

/** inbox 快照：文件名 → 字节内容，用于验证 triage/inbox 不修改信号文件。 */
function snapshot(dir) {
  if (!fs.existsSync(dir)) return new Map();
  return new Map(fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name))]));
}
function assertSnapshot(dir, snap, label) {
  const current = snapshot(dir);
  assert.deepEqual([...current.keys()], [...snap.keys()], `${label}：文件名集合不应变化`);
  for (const [name, bytes] of snap) {
    assert.ok(bytes.equals(current.get(name)), `${label}：文件 ${name} 内容不应变化`);
  }
}

const baseSignal = (turn = 1, extra = {}) => ({
  source: 'dsh',
  kind: 'turn',
  session: 'sess-alpha',
  turn,
  outcome: 'completed',
  sampled: false,
  priority: 'normal',
  features: {toolCalls: 0, toolFailures: 0, retries: 0},
  ...extra,
});

const headProbe = spawnSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], {encoding: 'utf8', windowsHide: true, timeout: 10_000});
const EXPECTED_HEAD = headProbe.status === 0 && /^[0-9a-f]{40,64}$/.test((headProbe.stdout || '').trim())
  ? headProbe.stdout.trim()
  : 'unknown';

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`PASS ${name}\n`);
  } catch (error) {
    failed++;
    const detail = error instanceof Error ? error.message : String(error);
    process.stdout.write(`FAIL ${name}\n  ${detail.split('\n').join('\n  ')}\n`);
  }
}

try {
  // ───────────────────────── store 共享库 ─────────────────────────
  check('01 evolutionDirFor：AGENT_ASSET_HOME 缺省、显式 home 优先、只拼路径不建目录', () => {
    const envHome = freshHome('dir-env');
    const explicitHome = freshHome('dir-explicit');
    const saved = process.env.AGENT_ASSET_HOME;
    try {
      process.env.AGENT_ASSET_HOME = envHome;
      assert.equal(store.evolutionDirFor(), path.join(envHome, '.agents', 'local', 'evolution'));
      assert.equal(store.evolutionDirFor(explicitHome), path.join(explicitHome, '.agents', 'local', 'evolution'));
      assert.equal(fs.existsSync(path.join(explicitHome, '.agents')), false);
    } finally {
      if (saved === undefined) delete process.env.AGENT_ASSET_HOME;
      else process.env.AGENT_ASSET_HOME = saved;
    }
    assert.throws(() => store.evolutionDirFor(''), Error);
  });

  check('02 addSignal：最小输入默认值、字段集合、规范化 JSON 与稳定 id', () => {
    const dir = evoOf(freshHome('minimal'));
    const now = new Date('2026-01-02T03:04:05.678Z');
    const result = store.addSignal(dir, {source: 'dsh', kind: 'turn', session: 'sess-min'}, {now});
    assert.equal(result.added, true);
    assert.match(result.id, /^[0-9a-f]{24}$/);
    assert.equal(result.path, path.join(inboxOf(dir), `${result.id}.json`));
    assert.equal(result.pruned, 0);
    const saved = readJson(result.path);
    assert.deepEqual(Object.keys(saved), [
      'v', 'id', 'at', 'source', 'kind', 'session', 'turn', 'outcome', 'sampled', 'priority', 'features',
    ]);
    assert.deepEqual(saved, {
      v: 1,
      id: result.id,
      at: '2026-01-02T03:04:05.678Z',
      source: 'dsh',
      kind: 'turn',
      session: 'sess-min',
      turn: null,
      outcome: 'unknown',
      sampled: false,
      priority: 'normal',
      features: {toolCalls: 0, toolFailures: 0, retries: 0},
    });
    assert.deepEqual(fs.readdirSync(inboxOf(dir)), [`${result.id}.json`], '不应残留临时文件');
    assert.equal(result.id, store.signalIdFor({source: 'dsh', kind: 'turn', session: 'sess-min', turn: null}));
    assert.notEqual(result.id, store.signalIdFor({source: 'dsh', kind: 'turn', session: 'sess-min', turn: 1, sampled: true}));
  });

  check('03 addSignal：显式 at 规范化，枚举/抽样/优先级/features 全量写入，id 不依赖时间与结果', () => {
    const dir = evoOf(freshHome('full'));
    const input = {
      source: 'manual',
      kind: 'subagent',
      session: 'sess.full:1@x_y-z',
      turn: 7,
      outcome: 'error',
      sampled: true,
      priority: 'high',
      at: '2026-03-04T12:30:00+08:00',
      features: {toolCalls: 5, toolFailures: 2, retries: 1},
    };
    const result = store.addSignal(dir, input, {now: new Date('2030-01-01T00:00:00Z')});
    const saved = readJson(result.path);
    assert.deepEqual(saved, {
      v: 1,
      id: result.id,
      at: '2026-03-04T04:30:00.000Z',
      source: 'manual',
      kind: 'subagent',
      session: 'sess.full:1@x_y-z',
      turn: 7,
      outcome: 'error',
      sampled: true,
      priority: 'high',
      features: {toolCalls: 5, toolFailures: 2, retries: 1},
    });
    const sameId = store.signalIdFor({
      ...input, at: '2031-05-05T05:05:05.005Z', outcome: 'completed', sampled: false, priority: 'normal',
      features: {toolCalls: 99},
    });
    assert.equal(sameId, result.id);
    assert.deepEqual(input.features, {toolCalls: 5, toolFailures: 2, retries: 1}, '规范化不应改写入参对象');
    // 其余 kind/source 组合可用
    const workflow = store.addSignal(dir, {source: 'dsh', kind: 'workflow', session: 'sess-wf', turn: 0});
    assert.equal(readJson(workflow.path).kind, 'workflow');
  });

  check('04 addSignal：同会话同 turn 同 kind 幂等并保留首次内容；不同 turn 生成新文件', () => {
    const dir = evoOf(freshHome('idem'));
    const first = store.addSignal(dir, baseSignal(3, {at: '2026-05-01T00:00:00Z'}));
    const firstText = fs.readFileSync(first.path, 'utf8');
    const again = store.addSignal(dir, baseSignal(3, {
      at: '2026-05-02T00:00:00Z', outcome: 'error', priority: 'high', sampled: true, features: {toolCalls: 9},
    }));
    assert.equal(again.added, false);
    assert.equal(again.id, first.id);
    assert.equal(again.path, first.path);
    assert.equal(again.pruned, 0);
    assert.equal(fs.readFileSync(first.path, 'utf8'), firstText, '重复投递不应改写已有信号');
    assert.equal(fs.readdirSync(inboxOf(dir)).length, 1);

    const other = store.addSignal(dir, baseSignal(4));
    assert.equal(other.added, true);
    assert.notEqual(other.id, first.id);
    assert.equal(fs.readdirSync(inboxOf(dir)).length, 2);

    const ids = new Set([
      first.id,
      other.id,
      store.signalIdFor(baseSignal(3, {source: 'manual'})),
      store.signalIdFor(baseSignal(3, {kind: 'workflow'})),
      store.signalIdFor(baseSignal(3, {session: 'sess-beta'})),
    ]);
    assert.equal(ids.size, 5, 'source/kind/session/turn 任一不同都应改变 id');
  });

  check('05 addSignal：调用方传入的 id 被计算值覆盖，v=1 可显式传入', () => {
    const dir = evoOf(freshHome('override-id'));
    const input = {...baseSignal(5), v: 1, id: 'f'.repeat(24)};
    const result = store.addSignal(dir, input);
    assert.equal(result.added, true);
    assert.equal(result.id, store.signalIdFor(input));
    assert.notEqual(result.id, 'f'.repeat(24));
    assert.equal(readJson(result.path).id, result.id);
    assert.equal(fs.existsSync(path.join(inboxOf(dir), `${'f'.repeat(24)}.json`)), false);
  });

  check('06 addSignal：额外顶层字段（含 text/args/output/path/message 等）被拒绝且不落盘、不回显值', () => {
    const home = freshHome('extra');
    const dir = evoOf(home);
    const marker = 'CHAT_SECRET_9f3b2c';
    for (const key of ['text', 'args', 'output', 'prompt', 'transcript', 'cwd', 'path', 'message', 'extra']) {
      let caught = null;
      try {
        store.addSignal(dir, {...baseSignal(1), [key]: marker});
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof Error, `额外字段 ${key} 应抛错`);
      assert.equal(caught.message.includes(marker), false, '错误消息不得回显字段值');
      assert.equal(caught.message.includes(key), false, '错误消息不必也不应回显额外字段名');
    }
    assert.throws(() => store.signalIdFor({...baseSignal(1), text: marker}), Error);
    assert.equal(fs.existsSync(dir), false, '校验失败不应创建 evolution 目录');

    const first = store.addSignal(dir, baseSignal(1));
    const namesBefore = fs.readdirSync(inboxOf(dir)).sort();
    assert.throws(() => store.addSignal(dir, {...baseSignal(2), output: marker}), Error);
    assert.deepEqual(fs.readdirSync(inboxOf(dir)).sort(), namesBefore);
    assert.equal(walkFiles(home).some((file) => fs.readFileSync(file).includes(marker)), false);
    assert.ok(fs.existsSync(first.path));
  });

  check('07 addSignal：非法枚举、类型、范围、features、时间与选项全部拒绝且不创建目录', () => {
    const dir = evoOf(freshHome('invalid'));
    const base = baseSignal(2);
    const bad = [
      ['source 非白名单', {...base, source: 'web'}],
      ['source 缺失', {...base, source: undefined}],
      ['kind 非白名单', {...base, kind: 'chat'}],
      ['outcome 非白名单', {...base, outcome: 'ok'}],
      ['outcome null', {...base, outcome: null}],
      ['priority 非白名单', {...base, priority: 'low'}],
      ['sampled 字符串', {...base, sampled: 'yes'}],
      ['turn 负数', {...base, turn: -1}],
      ['turn 小数', {...base, turn: 1.5}],
      ['turn 字符串', {...base, turn: '1'}],
      ['turn NaN', {...base, turn: Number.NaN}],
      ['turn 无穷', {...base, turn: Number.POSITIVE_INFINITY}],
      ['session 空', {...base, session: ''}],
      ['session 空格', {...base, session: 'sess alpha'}],
      ['session 正斜杠', {...base, session: 'a/b'}],
      ['session 反斜杠', {...base, session: 'a\\b'}],
      ['session 换行', {...base, session: 'a\nb'}],
      ['session 控制字符', {...base, session: 'a\u0000b'}],
      ['session 超长', {...base, session: 's'.repeat(129)}],
      ['session 非字符串', {...base, session: 123}],
      ['at 非时间串', {...base, at: 'not-a-date'}],
      ['at 不存在的日期', {...base, at: '2026-02-30T00:00:00Z'}],
      ['at 缺时区', {...base, at: '2026-01-01T00:00:00'}],
      ['at 数字', {...base, at: 1767225600000}],
      ['v=2', {...base, v: 2}],
      ['v 字符串', {...base, v: '1'}],
      ['features null', {...base, features: null}],
      ['features 数组', {...base, features: []}],
      ['features 字符串', {...base, features: 'x'}],
      ['features 额外键', {...base, features: {toolCalls: 1, text: 'x'}}],
      ['features 嵌套对象', {...base, features: {toolCalls: {n: 1}}}],
      ['features 负数', {...base, features: {retries: -1}}],
      ['features 小数', {...base, features: {toolCalls: 1.5}}],
      ['features 字符串值', {...base, features: {toolFailures: '2'}}],
      ['features 超安全整数', {...base, features: {toolCalls: Number.MAX_SAFE_INTEGER + 1}}],
      ['features null 值', {...base, features: {retries: null}}],
      ['features undefined 值', {...base, features: {toolCalls: undefined}}],
      ['输入为数组', [base]],
      ['输入为 null', null],
      ['输入为字符串', 'x'],
    ];
    for (const [label, input] of bad) {
      assert.throws(() => store.addSignal(dir, input), Error, label);
    }
    assert.equal(fs.existsSync(dir), false, '校验失败不应留下目录');

    for (const maxSignals of [0, -1, 1.5, '2', Number.NaN]) {
      assert.throws(() => store.addSignal(dir, base, {maxSignals}), Error, `maxSignals=${String(maxSignals)}`);
    }
    assert.throws(() => store.addSignal(dir, base, {now: 'bad'}), Error, 'now 非法且 at 缺省');
    assert.throws(() => store.addSignal(dir, {...base, at: 'garbage'}, {now: 'bad'}), Error, 'at 非法');
    assert.throws(() => store.addSignal(dir, base, {now: new Date('invalid')}), Error, 'now 为 Invalid Date');
    assert.equal(fs.existsSync(dir), false);
  });

  check('08 listSignals：at 倒序、同 at 按 id 升序、limit；坏文件跳过；inboxSummary 计数准确', () => {
    const dir = evoOf(freshHome('list'));
    const seeds = [
      {session: 'sess-1', turn: 1, at: '2026-06-01T00:00:00Z', outcome: 'completed', sampled: false, priority: 'normal', kind: 'turn'},
      {session: 'sess-2', turn: 2, at: '2026-06-03T00:00:00Z', outcome: 'error', sampled: true, priority: 'high', kind: 'turn',
        features: {toolCalls: 3, toolFailures: 1, retries: 2}},
      {session: 'sess-3', turn: 3, at: '2026-06-02T00:00:00Z', outcome: 'completed', sampled: true, priority: 'normal', kind: 'subagent'},
      {session: 'sess-4', turn: 4, at: '2026-06-03T00:00:00Z', outcome: 'max-tokens', sampled: false, priority: 'high', kind: 'workflow'},
      {session: 'sess-5', turn: 0, at: '2026-05-01T00:00:00Z', outcome: 'blocked', sampled: true, priority: 'high', kind: 'turn'},
      {session: 'sess-6', turn: 9, at: '2026-06-03T00:00:00Z', outcome: 'unknown', sampled: false, priority: 'normal', kind: 'subagent'},
    ];
    const added = seeds.map((seed) => store.addSignal(dir, baseSignal(seed.turn, seed), {now: '2026-01-01T00:00:00Z'}));
    const inbox = inboxOf(dir);
    const marker = 'BAD_FILE_RAW_MARKER_44d0';

    fs.writeFileSync(path.join(inbox, 'broken.json'), `{oops ${marker}`);
    fs.writeFileSync(path.join(inbox, 'extra.json'), JSON.stringify({...readJson(added[0].path), text: marker}));
    const missing = readJson(added[1].path);
    delete missing.features;
    fs.writeFileSync(path.join(inbox, 'missing.json'), JSON.stringify(missing));
    fs.writeFileSync(path.join(inbox, 'wrong-name.json'), fs.readFileSync(added[2].path));
    fs.writeFileSync(path.join(inbox, 'array.json'), '[]');
    fs.writeFileSync(path.join(inbox, 'scalar.json'), '"hello"');
    fs.writeFileSync(path.join(inbox, 'tampered.json'), JSON.stringify({...readJson(added[3].path), id: '0'.repeat(24)}));
    fs.writeFileSync(path.join(inbox, 'not-json.txt'), marker);
    fs.mkdirSync(path.join(inbox, 'dir.json'));

    const namesBefore = fs.readdirSync(inbox).sort();
    const all = store.listSignals(dir);
    assert.equal(all.length, 6);
    const idSet = new Set(added.map((item) => item.id));
    assert.deepEqual(new Set(all.map((signal) => signal.id)), idSet);
    for (let i = 1; i < all.length; i++) {
      assert.ok(all[i - 1].at >= all[i].at, '应按 at 倒序');
      if (all[i - 1].at === all[i].at) assert.ok(all[i - 1].id <= all[i].id, '同 at 应按 id 升序');
    }
    assert.equal(all[0].at, '2026-06-03T00:00:00.000Z');
    assert.equal(all[all.length - 1].at, '2026-05-01T00:00:00.000Z');
    assert.deepEqual(store.listSignals(dir, {limit: 2}), all.slice(0, 2));
    assert.deepEqual(store.listSignals(dir, {limit: 0}), []);
    assert.deepEqual(store.listSignals(dir, {limit: 100}), all);
    assert.throws(() => store.listSignals(dir, {limit: -1}), Error);
    assert.throws(() => store.listSignals(dir, {limit: 1.5}), Error);
    assert.deepEqual(fs.readdirSync(inbox).sort(), namesBefore, 'listSignals 不应改写 inbox');

    const summary = store.inboxSummary(dir);
    assert.deepEqual(summary, {
      total: 13,
      valid: 6,
      invalid: 7,
      oldestAt: '2026-05-01T00:00:00.000Z',
      newestAt: '2026-06-03T00:00:00.000Z',
      byKind: {turn: 3, subagent: 2, workflow: 1},
      byOutcome: {completed: 2, error: 1, aborted: 0, blocked: 1, 'max-tokens': 1, interrupted: 0, unknown: 1, cancelled: 0},
      byPriority: {normal: 3, high: 3},
      sampled: 3,
    });
    assert.equal(JSON.stringify(summary).includes(marker), false, '摘要不应带出坏文件内容');

    const missingDir = evoOf(freshHome('list-missing'));
    assert.deepEqual(store.listSignals(missingDir), []);
    assert.deepEqual(store.inboxSummary(missingDir), {
      total: 0, valid: 0, invalid: 0, oldestAt: null, newestAt: null,
      byKind: {turn: 0, subagent: 0, workflow: 0},
      byOutcome: {completed: 0, error: 0, aborted: 0, blocked: 0, 'max-tokens': 0, interrupted: 0, unknown: 0, cancelled: 0},
      byPriority: {normal: 0, high: 0},
      sampled: 0,
    });
  });

  check('09 addSignal：maxSignals 只淘汰 inbox 内最旧合法信号；损坏/未知/外部文件不动；边界与同 at 排序', () => {
    const home = freshHome('prune');
    const dir = evoOf(home);
    const inbox = inboxOf(dir);
    fs.mkdirSync(inbox, {recursive: true});
    fs.writeFileSync(path.join(dir, 'outside.json'), 'KEEP_OUTSIDE');
    fs.writeFileSync(path.join(inbox, 'keep.txt'), 'KEEP_NOTES');
    fs.writeFileSync(path.join(inbox, 'corrupt.json'), '{"broken":');

    const mk = (session, at) => baseSignal(1, {session, at});
    const a = store.addSignal(dir, mk('sess-a', '2026-01-01T01:00:00Z'), {maxSignals: 3});
    const b = store.addSignal(dir, mk('sess-b', '2026-01-01T02:00:00Z'), {maxSignals: 3});
    const c = store.addSignal(dir, mk('sess-c', '2026-01-01T03:00:00Z'), {maxSignals: 3});
    assert.equal(a.pruned + b.pruned + c.pruned, 0, '未超过容量不应淘汰');
    const d = store.addSignal(dir, mk('sess-d', '2026-01-01T04:00:00Z'), {maxSignals: 3});
    assert.equal(d.pruned, 1);
    assert.equal(fs.existsSync(a.path), false, '最旧信号应被淘汰');
    assert.deepEqual(store.listSignals(dir).map((signal) => signal.id), [d.id, c.id, b.id]);
    assert.equal(fs.readFileSync(path.join(dir, 'outside.json'), 'utf8'), 'KEEP_OUTSIDE');
    assert.equal(fs.readFileSync(path.join(inbox, 'keep.txt'), 'utf8'), 'KEEP_NOTES');
    assert.equal(fs.readFileSync(path.join(inbox, 'corrupt.json'), 'utf8'), '{"broken":');
    const summary = store.inboxSummary(dir);
    assert.equal(summary.valid, 3);
    assert.equal(summary.invalid, 1);
    assert.equal(summary.total, 4);
    assert.equal(fs.readdirSync(inbox).filter((name) => name.endsWith('.tmp')).length, 0);

    // 同一 at：淘汰 id 升序最小者；并列的两个新信号中只删 x，保留 y 与更新的 z。
    const tieDir = evoOf(freshHome('prune-tie'));
    const tieAt = '2026-08-01T00:00:00.000Z';
    const tie = [baseSignal(1, {session: 'sess-tie-a'}), baseSignal(1, {session: 'sess-tie-b'})]
      .map((input) => ({...input, id: store.signalIdFor(input)}))
      .sort((left, right) => left.id.localeCompare(right.id));
    const [x, y] = tie;
    store.addSignal(tieDir, {...x, at: tieAt}, {maxSignals: 2});
    store.addSignal(tieDir, {...y, at: tieAt}, {maxSignals: 2});
    const z = store.addSignal(tieDir, baseSignal(1, {session: 'sess-tie-z', at: '2026-08-02T00:00:00.000Z'}), {maxSignals: 2});
    assert.equal(z.pruned, 1);
    assert.deepEqual(store.listSignals(tieDir).map((signal) => signal.id), [z.id, y.id]);
    assert.equal(fs.existsSync(path.join(inboxOf(tieDir), `${x.id}.json`)), false);

    // 新信号若 at 最旧，按规则它自己也在淘汰范围内；只有 inbox 内合法信号会被删除。
    const selfDir = evoOf(freshHome('prune-self'));
    store.addSignal(selfDir, baseSignal(1, {session: 'sess-newer', at: '2026-09-02T00:00:00Z'}), {maxSignals: 1});
    const old = store.addSignal(selfDir, baseSignal(1, {session: 'sess-older', at: '2026-09-01T00:00:00Z'}), {maxSignals: 1});
    assert.equal(old.added, true);
    assert.equal(old.pruned, 1);
    assert.equal(fs.existsSync(old.path), false);

    // 恰好等量不淘汰
    const exactDir = evoOf(freshHome('prune-exact'));
    const box = inboxOf(exactDir);
    fs.mkdirSync(box, {recursive: true});
    fs.writeFileSync(path.join(box, 'stray.tmp'), 'keep');
    assert.equal(store.addSignal(exactDir, mk('sess-exact-1', '2026-02-01T00:00:00Z'), {maxSignals: 2}).pruned, 0);
    assert.equal(store.addSignal(exactDir, mk('sess-exact-2', '2026-02-02T00:00:00Z'), {maxSignals: 2}).pruned, 0);
    assert.equal(store.listSignals(exactDir).length, 2);
    assert.equal(fs.existsSync(path.join(box, 'stray.tmp')), true);
  });

  // ───────────────────────── CLI ─────────────────────────
  check('10 CLI：--help 与用法错误退出码、输出通道', () => {
    for (const args of [['--help'], ['-h'], ['inbox', '--help'], ['triage', '-h']]) {
      const result = cli(args);
      assert.equal(result.status, 0, `${args.join(' ')} 应退出 0`);
      assert.equal(result.stderr, '');
      assert.match(result.stdout, /inbox/);
      assert.match(result.stdout, /triage/);
      assert.match(result.stdout, /--max-signals/);
      assert.match(result.stdout, /AGENT_ASSET_HOME/);
      assert.match(result.stdout, /不联网/);
      assert.match(result.stdout, /不调用模型|不调用任何模型/);
      assert.match(result.stdout, /不保存聊天/);
    }
    const badCalls = [
      [], ['bogus'], ['inbox', '--force'], ['triage', '--limit', '1'], ['inbox', '--limit', 'abc'],
      ['inbox', '--limit', '-1'], ['inbox', '--limit', '1.5'], ['triage', '--max-signals', '0'],
      ['triage', '--max-signals'], ['triage', '--max-signals', '--json'], ['inbox', '--home'],
      ['inbox', '--home='], ['inbox', '--json', '--json'], ['inbox', 'extra'], ['inbox', 'triage'],
      ['inbox', '--json=yes'],
    ];
    for (const args of badCalls) {
      const result = cli(args);
      assert.equal(result.status, 1, `${JSON.stringify(args)} 应退出 1，stderr=${result.stderr}`);
      assert.equal(result.stdout, '', `${JSON.stringify(args)} 出错时不应写 stdout`);
      assert.match(result.stderr, /hub-evolution/);
      assert.equal(result.stderr.includes('    at '), false, '不应输出堆栈');
    }
  });

  check('11 CLI：空收件箱 inbox/triage（含 --force）退出 0、不创建目录、JSON 合法', () => {
    const home = freshHome('cli-empty');
    const dir = evoOf(home);

    const inboxJson = parseOk(cli(['inbox', '--json'], {envHome: home}), 'inbox --json 空');
    assert.deepEqual(inboxJson, {
      version: 1,
      dir,
      summary: {
        total: 0, valid: 0, invalid: 0, oldestAt: null, newestAt: null,
        byKind: {turn: 0, subagent: 0, workflow: 0},
        byOutcome: {completed: 0, error: 0, aborted: 0, blocked: 0, 'max-tokens': 0, interrupted: 0, unknown: 0, cancelled: 0},
        byPriority: {normal: 0, high: 0},
        sampled: 0,
      },
      signals: [],
    });
    assert.equal(fs.existsSync(dir), false, 'inbox 读取不应创建数据目录');

    const inboxHuman = cli(['inbox'], {envHome: home});
    assert.equal(inboxHuman.status, 0);
    assert.equal(inboxHuman.stderr, '');
    assert.match(inboxHuman.stdout, /信号文件 0（有效 0，无效 0）/);
    assert.match(inboxHuman.stdout, /最近信号：无/);
    assert.equal(fs.existsSync(dir), false);

    const triageJson = parseOk(cli(['triage', '--json'], {envHome: home}), 'triage --json 空');
    assert.deepEqual(triageJson, {created: false, signalCount: 0, reason: 'empty-inbox'});
    assert.equal(fs.existsSync(dir), false, '空收件箱 triage 不应创建 triage/state');

    const triageHuman = cli(['triage'], {envHome: home});
    assert.equal(triageHuman.status, 0);
    assert.equal(triageHuman.stderr, '');
    assert.match(triageHuman.stdout, /收件箱为空/);
    assert.equal(fs.existsSync(dir), false);

    const forcedEmpty = parseOk(cli(['triage', '--force', '--json'], {envHome: home}), 'triage --force 空');
    assert.deepEqual(forcedEmpty, {created: false, signalCount: 0, reason: 'empty-inbox'});
    assert.equal(fs.existsSync(dir), false);
  });

  check('12 CLI：无 AGENT_ASSET_HOME 时回退到用户目录（沙箱 HOME/USERPROFILE），不触碰真实 home', () => {
    const result = parseOk(cli(['inbox', '--json'], {envHome: ''}), '回退 os.homedir');
    assert.equal(result.dir, path.join(sandboxHome, '.agents', 'local', 'evolution'));
    assert.equal(result.summary.valid, 0);
    assert.equal(fs.existsSync(path.join(sandboxHome, '.agents')), false);
  });

  check('13 CLI：inbox 摘要/limit/人类输出正确，坏文件标记不出现在任何 stdout', () => {
    const home = freshHome('cli-inbox');
    const dir = evoOf(home);
    const inbox = inboxOf(dir);
    const marker = 'INBOX_RAW_MARKER_5a1c';
    const s1 = store.addSignal(dir, baseSignal(1, {session: 'sess-i1', at: '2026-06-01T00:00:00Z', outcome: 'completed'}));
    const s2 = store.addSignal(dir, baseSignal(2, {
      session: 'sess-i2', at: '2026-06-03T00:00:00Z', outcome: 'error', sampled: true, priority: 'high',
      features: {toolCalls: 4, toolFailures: 2, retries: 1},
    }));
    const s3 = store.addSignal(dir, baseSignal(3, {
      session: 'sess-i3', at: '2026-06-02T00:00:00Z', outcome: 'max-tokens', sampled: true, priority: 'high', kind: 'subagent',
    }));
    const s4 = store.addSignal(dir, baseSignal(4, {
      session: 'sess-i4', at: '2026-06-04T00:00:00Z', outcome: 'cancelled', sampled: false, priority: 'normal', kind: 'workflow',
    }));
    fs.writeFileSync(path.join(inbox, 'junk.json'), JSON.stringify({v: 1, text: marker}));
    const before = snapshot(inbox);

    const json = parseOk(cli(['inbox', '--json', '--limit', '2'], {envHome: home}), 'inbox --json 有数据');
    assert.equal(json.version, 1);
    assert.equal(json.dir, dir);
    assert.deepEqual(json.signals.map((signal) => signal.id), [s4.id, s2.id]);
    assert.deepEqual(json.signals[1].features, {toolCalls: 4, toolFailures: 2, retries: 1});
    assert.deepEqual(json.summary, {
      total: 5, valid: 4, invalid: 1,
      oldestAt: '2026-06-01T00:00:00.000Z', newestAt: '2026-06-04T00:00:00.000Z',
      byKind: {turn: 2, subagent: 1, workflow: 1},
      byOutcome: {completed: 1, error: 1, aborted: 0, blocked: 0, 'max-tokens': 1, interrupted: 0, unknown: 0, cancelled: 1},
      byPriority: {normal: 2, high: 2},
      sampled: 2,
    });
    assert.equal(JSON.stringify(json).includes(marker), false);

    const human = cli(['inbox', '--limit', '2'], {envHome: home});
    assert.equal(human.status, 0);
    assert.equal(human.stderr, '');
    assert.equal(human.stdout.includes(marker), false, '人类摘要不得带出坏文件原文');
    assert.match(human.stdout, /信号文件 5（有效 4，无效 1）/);
    assert.match(human.stdout, /抽样 2/);
    assert.match(human.stdout, /高优先 2/);
    assert.match(human.stdout, /最早 2026-06-01T00:00:00\.000Z ～ 最新 2026-06-04T00:00:00\.000Z/);
    assert.match(human.stdout, /completed=1/);
    assert.match(human.stdout, /error=1/);
    assert.match(human.stdout, /max-tokens=1/);
    assert.match(human.stdout, /cancelled=1/);
    assert.match(human.stdout, new RegExp(s4.id));
    assert.match(human.stdout, new RegExp(s2.id));
    assert.equal(human.stdout.includes(s1.id), false, 'limit=2 不应显示更旧信号');
    assert.equal(human.stdout.includes(s3.id), false, 'limit=2 不应显示更旧信号');
    assert.throws(() => JSON.parse(human.stdout), SyntaxError);

    const zero = cli(['inbox', '--limit', '0'], {envHome: home});
    assert.equal(zero.status, 0);
    assert.equal(zero.stderr, '');
    assert.match(zero.stdout, /--limit 0/);
    for (const signal of [s1, s2, s3, s4]) assert.equal(zero.stdout.includes(signal.id), false);
    assert.match(zero.stdout, /信号文件 5（有效 4，无效 1）/);

    const all = parseOk(cli(['inbox', '--json', '--limit=10'], {envHome: home}), 'inbox --limit=10');
    assert.deepEqual(all.signals.map((signal) => signal.id), [s4.id, s2.id, s3.id, s1.id]);
    assertSnapshot(inbox, before, 'inbox 命令');
  });

  check('14 CLI：--home 优先于 AGENT_ASSET_HOME；两种来源各自隔离', () => {
    const homeA = freshHome('home-env');
    const homeB = freshHome('home-flag');
    const dirA = evoOf(homeA);
    const dirB = evoOf(homeB);
    const sigA = store.addSignal(dirA, baseSignal(1, {session: 'sess-env', at: '2026-07-01T00:00:00Z'}));
    const sigB = store.addSignal(dirB, baseSignal(2, {session: 'sess-flag', at: '2026-07-02T00:00:00Z'}));
    const inboxA = snapshot(inboxOf(dirA));

    const envOnly = parseOk(cli(['inbox', '--json'], {envHome: homeA}), 'env home');
    assert.equal(envOnly.dir, dirA);
    assert.deepEqual(envOnly.signals.map((signal) => signal.id), [sigA.id]);

    const flagged = parseOk(cli(['inbox', '--json', '--home', homeB], {envHome: homeA}), '--home 优先');
    assert.equal(flagged.dir, dirB);
    assert.deepEqual(flagged.signals.map((signal) => signal.id), [sigB.id]);
    assert.equal(flagged.summary.valid, 1);

    const inline = parseOk(cli(['inbox', '--json', `--home=${homeB}`], {envHome: homeA}), '--home= 形式');
    assert.equal(inline.dir, dirB);
    assert.deepEqual(inline.signals.map((signal) => signal.id), [sigB.id]);

    const made = parseOk(cli(['triage', '--json', '--home', homeB], {envHome: homeA}), 'triage --home');
    assert.equal(made.created, true);
    assert.equal(made.path, path.join(dirB, 'triage', made.batchId));
    assert.equal(fs.existsSync(path.join(dirB, 'state.json')), true);
    assert.equal(fs.existsSync(path.join(dirA, 'triage')), false, 'AGENT_ASSET_HOME 目录不应被 --home 运行写入');
    assert.equal(fs.existsSync(path.join(dirA, 'state.json')), false);
    assertSnapshot(inboxOf(dirA), inboxA, 'homeA inbox');
    assert.equal(fs.existsSync(path.join(sandboxHome, '.agents')), false);
  });

  check('15 CLI：triage 生成 manifest/pack/state，按最新 N 选取，inbox 只读且坏文件不泄漏', () => {
    const home = freshHome('cli-triage');
    const dir = evoOf(home);
    const inbox = inboxOf(dir);
    const marker = 'CORRUPT_SECRET_77b1';
    const a = store.addSignal(dir, baseSignal(1, {
      session: 'sess-ta', at: '2026-07-01T00:00:00Z', outcome: 'completed', sampled: false, priority: 'normal', kind: 'turn',
    }));
    const b = store.addSignal(dir, baseSignal(2, {
      session: 'sess-tb', at: '2026-07-02T00:00:00Z', outcome: 'error', sampled: true, priority: 'high', kind: 'turn',
      features: {toolCalls: 3, toolFailures: 2, retries: 1},
    }));
    const c = store.addSignal(dir, baseSignal(3, {
      session: 'sess-tc', at: '2026-07-03T00:00:00Z', outcome: 'aborted', sampled: false, priority: 'high', kind: 'subagent',
    }));
    const d = store.addSignal(dir, baseSignal(4, {
      session: 'sess-td', at: '2026-07-04T00:00:00Z', outcome: 'blocked', sampled: true, priority: 'normal', kind: 'subagent',
      features: {toolCalls: 6, toolFailures: 0, retries: 2},
    }));
    const e = store.addSignal(dir, baseSignal(5, {
      session: 'sess-te', at: '2026-07-05T00:00:00Z', outcome: 'completed', sampled: true, priority: 'normal', kind: 'workflow',
    }));
    fs.writeFileSync(path.join(inbox, 'zzz-corrupt.json'), JSON.stringify({v: 1, session: 'sess-zzz', text: marker}));
    const inboxBefore = snapshot(inbox);

    const result = cli(['triage', '--json', '--max-signals', '3'], {envHome: home});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.includes(marker), false);
    const out = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(out).sort(), ['batchId', 'created', 'manifestPath', 'packPath', 'path', 'signalCount']);
    assert.equal(out.created, true);
    assert.equal(out.signalCount, 3);
    assert.match(out.batchId, /^\d{8}-\d{6}(?:-\d+)?$/);
    const triageRoot = path.join(dir, 'triage');
    assert.equal(fs.readdirSync(triageRoot).length, 1);
    assert.equal(out.path, path.join(triageRoot, out.batchId));
    assert.equal(out.manifestPath, path.join(out.path, 'manifest.json'));
    assert.equal(out.packPath, path.join(out.path, 'pack.md'));
    assert.equal(fs.existsSync(out.manifestPath), true);
    assert.equal(fs.existsSync(out.packPath), true);
    assert.equal(fs.existsSync(path.join(out.path, 'state.json')), false);

    const manifest = readJson(out.manifestPath);
    assert.deepEqual(Object.keys(manifest), ['v', 'createdAt', 'batchId', 'signalCount', 'signalIds', 'head', 'maxSignals']);
    assert.equal(manifest.v, 1);
    assert.equal(new Date(manifest.createdAt).toISOString(), manifest.createdAt);
    assert.equal(manifest.batchId, out.batchId);
    assert.equal(manifest.signalCount, 3);
    assert.deepEqual(manifest.signalIds, [e.id, d.id, c.id], '应取 at 最新的 3 条并按 at 倒序');
    assert.equal(manifest.maxSignals, 3);
    assert.equal(manifest.head, EXPECTED_HEAD);

    const pack = fs.readFileSync(out.packPath, 'utf8');
    assert.match(pack, /脱敏系统事实/);
    assert.match(pack, /只读分析/);
    assert.match(pack, /最多给出 3 个高价值候选/);
    assert.match(pack, /proposals/);
    assert.match(pack, /不直接修改正式库/);
    assert.match(pack, /高影响改动必须由人审核/);
    assert.match(pack, /不能代表全部/);
    assert.match(pack, /session/);
    assert.match(pack, /turn/);
    assert.equal(pack.includes(out.batchId), true);
    for (const [signal, session] of [[c, 'sess-tc'], [d, 'sess-td'], [e, 'sess-te']]) {
      assert.equal(pack.includes(signal.id), true, `pack 应包含 ${signal.id}`);
      assert.equal(pack.includes(session), true, `pack 应包含 ${session}`);
    }
    for (const signal of [a, b]) {
      assert.equal(pack.includes(signal.id), false, '窗口外信号不应进入本批证据包');
    }
    assert.equal(pack.includes('sess-ta'), false, '窗口外信号不应进入本批证据包');
    assert.equal(pack.includes('sess-tb'), false, '窗口外信号不应进入本批证据包');
    assert.equal(pack.includes(marker), false, '坏文件内容不得进入证据包');
    assert.equal(pack.includes('sess-zzz'), false);
    assert.equal(pack.includes(home), false, '证据包不应包含本机绝对路径');
    assert.equal((pack.match(/^\| \d+ \|/gm) || []).length, 3, '信号表应恰好 3 行');
    assert.equal(pack.includes(`| 6 | 0 | 2 |`), true, 'features 应逐列展示');

    const statePath = path.join(dir, 'state.json');
    const stateText = fs.readFileSync(statePath, 'utf8');
    const state = JSON.parse(stateText);
    assert.deepEqual(Object.keys(state).sort(), ['lastTriage', 'v']);
    assert.deepEqual(Object.keys(state.lastTriage).sort(), ['at', 'batchId', 'signalIds']);
    assert.equal(state.lastTriage.at, manifest.createdAt);
    assert.equal(state.lastTriage.batchId, out.batchId);
    assert.deepEqual(state.lastTriage.signalIds, manifest.signalIds);
    for (const signal of [c, d, e]) {
      assert.equal(stateText.includes(signal.id), true, 'state 应记录本批信号 ID');
    }
    for (const signal of [a, b]) {
      assert.equal(stateText.includes(signal.id), false, 'state 不应记录不在本批的信号 ID');
    }
    for (const session of ['sess-ta', 'sess-tb', 'sess-tc', 'sess-td', 'sess-te']) {
      assert.equal(stateText.includes(session), false, 'state 不应保存 session');
    }
    assert.equal(stateText.includes(marker), false);
    assertSnapshot(inbox, inboxBefore, 'triage 后 inbox');
  });

  check('16 CLI：triage 默认不重复；窗口外旧信号不触发；新增后新建；--force 强制且同秒批次不撞名', () => {
    const home = freshHome('cli-repeat');
    const dir = evoOf(home);
    const triageRoot = path.join(dir, 'triage');
    const statePath = path.join(dir, 'state.json');
    const a = store.addSignal(dir, baseSignal(1, {session: 'sess-ra', at: '2026-08-01T00:00:00Z'}));
    const b = store.addSignal(dir, baseSignal(2, {session: 'sess-rb', at: '2026-08-02T00:00:00Z'}));
    const c = store.addSignal(dir, baseSignal(3, {session: 'sess-rc', at: '2026-08-03T00:00:00Z'}));
    let inboxBefore = snapshot(inboxOf(dir));

    // 首轮窗口 2：只纳入 c、b；a 在窗口外。
    const first = parseOk(cli(['triage', '--json', '--max-signals', '2'], {envHome: home}), '首次 triage');
    assert.equal(first.created, true);
    assert.equal(first.signalCount, 2);
    assert.deepEqual(readJson(first.manifestPath).signalIds, [c.id, b.id]);
    assert.deepEqual(readJson(statePath).lastTriage.signalIds, [c.id, b.id]);
    const stateAfterFirst = fs.readFileSync(statePath, 'utf8');
    const batchesAfterFirst = fs.readdirSync(triageRoot).sort();
    assert.deepEqual(batchesAfterFirst, [first.batchId]);

    // 同一窗口再次运行：窗口内 c、b 都记录过 → 无新信号；窗口外 a 不触发、不重复建批次。
    const second = parseOk(cli(['triage', '--json', '--max-signals', '2'], {envHome: home}), '重复 triage');
    assert.deepEqual(second, {created: false, signalCount: 0, reason: 'no-new-signals'});
    assert.deepEqual(fs.readdirSync(triageRoot).sort(), batchesAfterFirst);
    assert.equal(fs.readFileSync(statePath, 'utf8'), stateAfterFirst, '无新信号时 state 不应改写');

    const humanNoNew = cli(['triage', '--max-signals', '2'], {envHome: home});
    assert.equal(humanNoNew.status, 0);
    assert.equal(humanNoNew.stderr, '');
    assert.match(humanNoNew.stdout, /未发现新信号/);
    assert.deepEqual(fs.readdirSync(triageRoot).sort(), batchesAfterFirst);
    assertSnapshot(inboxOf(dir), inboxBefore, '新增信号前 inbox');

    // 新增信号后新建批次（同一秒内连续创建，验证 batchId 防撞后缀）。
    const d = store.addSignal(dir, baseSignal(4, {session: 'sess-rd', at: '2026-08-04T00:00:00Z'}));
    inboxBefore = snapshot(inboxOf(dir));
    const third = parseOk(cli(['triage', '--json', '--max-signals', '2'], {envHome: home}), '新增后 triage');
    assert.equal(third.created, true);
    assert.equal(third.signalCount, 2);
    assert.notEqual(third.batchId, first.batchId);
    assert.deepEqual(readJson(third.manifestPath).signalIds, [d.id, c.id]);
    assert.deepEqual(readJson(statePath).lastTriage.signalIds, [d.id, c.id]);
    assert.equal(fs.readdirSync(triageRoot).length, 2);

    // --force 忽略「无新信号」；即使与上一批同一秒也生成不同的 batchId。
    const fourth = parseOk(cli(['triage', '--json', '--force', '--max-signals', '2'], {envHome: home}), '强制 triage');
    assert.equal(fourth.created, true);
    assert.equal(fourth.signalCount, 2);
    assert.notEqual(fourth.batchId, third.batchId);
    assert.notEqual(fourth.batchId, first.batchId);
    assert.deepEqual(readJson(fourth.manifestPath).signalIds, [d.id, c.id]);
    assert.equal(fs.readdirSync(triageRoot).length, 3);
    assert.deepEqual(readJson(statePath).lastTriage.signalIds, [d.id, c.id]);

    // 强制后同一窗口仍判定为无新信号。
    const fifth = parseOk(cli(['triage', '--json', '--max-signals', '2'], {envHome: home}), '强制后 no-new');
    assert.equal(fifth.created, false);
    assert.equal(fifth.reason, 'no-new-signals');
    assert.equal(fs.readdirSync(triageRoot).length, 3);

    // 扩大窗口到默认 50：之前窗口外的 a、b 进入窗口且不在上次批次里 → 按窗口规则新建一批，之后稳定。
    const widened = parseOk(cli(['triage', '--json'], {envHome: home}), '扩大窗口');
    assert.equal(widened.created, true);
    assert.equal(widened.signalCount, 4);
    assert.deepEqual(readJson(widened.manifestPath).signalIds, [d.id, c.id, b.id, a.id]);
    const widenedAgain = parseOk(cli(['triage', '--json'], {envHome: home}), '扩大窗口后重复');
    assert.equal(widenedAgain.created, false);
    assert.equal(fs.readdirSync(triageRoot).length, 4);

    // 人类可读的成功输出含路径、批次与数量。
    const humanForced = cli(['triage', '--force'], {envHome: home});
    assert.equal(humanForced.status, 0);
    assert.equal(humanForced.stderr, '');
    assert.match(humanForced.stdout, /已生成脱敏复盘证据包/);
    assert.match(humanForced.stdout, /triage/);
    assert.match(humanForced.stdout, /批次：/);
    assert.match(humanForced.stdout, /信号：4 条/);
    assert.equal(fs.readdirSync(triageRoot).length, 5);

    assertSnapshot(inboxOf(dir), inboxBefore, '多轮 triage 后 inbox');
  });

  check('17 CLI：坏 state（非法 JSON / 错误形状）按无记录处理，可自愈且不回显内容', () => {
    const home = freshHome('cli-bad-state');
    const dir = evoOf(home);
    const triageRoot = path.join(dir, 'triage');
    const statePath = path.join(dir, 'state.json');
    const marker = 'STATE_SECRET_2d7e';
    store.addSignal(dir, baseSignal(1, {session: 'sess-sa', at: '2026-09-01T00:00:00Z'}));
    store.addSignal(dir, baseSignal(2, {session: 'sess-sb', at: '2026-09-02T00:00:00Z'}));

    const first = parseOk(cli(['triage', '--json'], {envHome: home}), '首次 triage');
    assert.equal(first.created, true);
    assert.equal(readJson(statePath).lastTriage.batchId, first.batchId);

    fs.writeFileSync(statePath, `{not-json ${marker}`);
    const badJson = cli(['triage', '--json'], {envHome: home});
    assert.equal(badJson.status, 0, badJson.stderr);
    assert.equal(badJson.stderr, '');
    assert.equal(badJson.stdout.includes(marker), false, '坏 state 内容不得回显');
    const recovered = JSON.parse(badJson.stdout);
    assert.equal(recovered.created, true);
    assert.equal(recovered.signalCount, 2);
    assert.notEqual(recovered.batchId, first.batchId);
    assert.equal(readJson(statePath).lastTriage.batchId, recovered.batchId, '坏 JSON state 应被新 state 覆盖为合法内容');

    fs.writeFileSync(statePath, JSON.stringify({v: 1, lastTriage: {at: 'x', batchId: 'y', signalIds: 'not-array', text: marker}}));
    const badShape = cli(['triage', '--json'], {envHome: home});
    assert.equal(badShape.status, 0, badShape.stderr);
    assert.equal(badShape.stderr, '');
    assert.equal(badShape.stdout.includes(marker), false);
    const recoveredAgain = JSON.parse(badShape.stdout);
    assert.equal(recoveredAgain.created, true);
    assert.notEqual(recoveredAgain.batchId, recovered.batchId);
    assert.deepEqual(Object.keys(readJson(statePath)).sort(), ['lastTriage', 'v']);
    assert.equal(fs.readFileSync(statePath, 'utf8').includes(marker), false);

    const settled = parseOk(cli(['triage', '--json'], {envHome: home}), '自愈后稳定');
    assert.equal(settled.created, false);
    assert.equal(settled.reason, 'no-new-signals');
    assert.equal(fs.readdirSync(triageRoot).length, 3);
  });

  check('18 CLI：写文件失败（triage 路径被占）退出 1、stderr 单行、不建 state、不改 inbox/占位文件', () => {
    const home = freshHome('cli-fail-triage');
    const dir = evoOf(home);
    store.addSignal(dir, baseSignal(1, {session: 'sess-fail1', at: '2026-10-01T00:00:00Z'}));
    const inboxBefore = snapshot(inboxOf(dir));
    const triagePath = path.join(dir, 'triage');
    fs.writeFileSync(triagePath, 'SENTINEL_TRIAGE_FILE');

    const result = cli(['triage', '--json'], {envHome: home});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '', '失败时不应输出成功 JSON');
    assert.match(result.stderr, /^hub-evolution：/);
    assert.equal(result.stderr.trim().split('\n').length, 1, 'stderr 应为单行错误，不含堆栈');
    assert.equal(fs.readFileSync(triagePath, 'utf8'), 'SENTINEL_TRIAGE_FILE', '占位文件不应被删除或改写');
    assert.equal(fs.existsSync(path.join(dir, 'state.json')), false, '失败时不应写入 state');
    assertSnapshot(inboxOf(dir), inboxBefore, 'triage 失败后 inbox');

    const human = cli(['triage'], {envHome: home});
    assert.equal(human.status, 1);
    assert.equal(human.stdout, '');
    assert.match(human.stderr, /^hub-evolution：/);
    assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);
  });

  check('19 CLI：state 写入失败退出 1、已有批次与 state 原目标不动；修复后恢复成功', () => {
    const home = freshHome('cli-fail-state');
    const dir = evoOf(home);
    const statePath = path.join(dir, 'state.json');
    const triageRoot = path.join(dir, 'triage');
    store.addSignal(dir, baseSignal(1, {session: 'sess-fail2', at: '2026-11-01T00:00:00Z'}));
    const inboxBefore = snapshot(inboxOf(dir));
    // 预先存在的成功批次（哨兵），失败时不得删除。
    const sentinel = path.join(triageRoot, '20200101-000000');
    fs.mkdirSync(sentinel, {recursive: true});
    fs.writeFileSync(path.join(sentinel, 'manifest.json'), 'SENTINEL_BATCH');
    // 让 state.json 成为不可被 rename 覆盖的目录；读取时也会失败 → 按坏 state 处理。
    fs.mkdirSync(statePath, {recursive: true});
    fs.writeFileSync(path.join(statePath, 'keep.txt'), 'KEEP_STATE_DIR');

    const result = cli(['triage', '--json'], {envHome: home});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '', 'state 未写成时不应报告成功');
    assert.match(result.stderr, /^hub-evolution：/);
    assert.equal(result.stderr.trim().split('\n').length, 1, 'stderr 不含堆栈');
    assert.equal(fs.lstatSync(statePath).isDirectory(), true, 'state 原目标不应被替换');
    assert.equal(fs.readFileSync(path.join(statePath, 'keep.txt'), 'utf8'), 'KEEP_STATE_DIR');
    assert.equal(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), false, '失败后不应残留临时文件');
    assert.equal(fs.readFileSync(path.join(sentinel, 'manifest.json'), 'utf8'), 'SENTINEL_BATCH', '已有批次不得删除');
    const triageNames = fs.readdirSync(triageRoot).sort();
    assert.equal(triageNames.includes('20200101-000000'), true);
    assert.equal(triageNames.length, 2, '本次已创建的批次保留，不删除已有批次');
    assertSnapshot(inboxOf(dir), inboxBefore, 'state 写失败后 inbox');

    // 修复坏 state 目标后可继续：新批次成功、state 原子落地、旧批次完好。
    fs.rmSync(statePath, {recursive: true});
    const retry = parseOk(cli(['triage', '--json'], {envHome: home}), '修复后 triage');
    assert.equal(retry.created, true);
    assert.equal(retry.signalCount, 1);
    assert.equal(fs.lstatSync(statePath).isFile(), true);
    const state = readJson(statePath);
    assert.equal(state.lastTriage.batchId, retry.batchId);
    assert.equal(state.lastTriage.signalIds.length, 1);
    assert.equal(fs.readFileSync(path.join(sentinel, 'manifest.json'), 'utf8'), 'SENTINEL_BATCH');
    assert.equal(fs.readdirSync(triageRoot).length, 3);
    assertSnapshot(inboxOf(dir), inboxBefore, '重试 triage 后 inbox');
  });

  check('20 CLI：只有坏信号文件时视为空收件箱，不创建批次、不泄漏标记', () => {
    const home = freshHome('cli-only-bad');
    const dir = evoOf(home);
    const inbox = inboxOf(dir);
    const marker = 'ONLY_BAD_MARKER_c3f8';
    fs.mkdirSync(inbox, {recursive: true});
    fs.writeFileSync(path.join(inbox, 'bad-json.json'), `not json ${marker}`);
    fs.writeFileSync(path.join(inbox, 'bad-schema.json'), JSON.stringify({...baseSignal(1), text: marker}));
    const before = snapshot(inbox);

    const triage = cli(['triage', '--json'], {envHome: home});
    assert.equal(triage.status, 0, triage.stderr);
    assert.equal(triage.stderr, '');
    assert.equal(triage.stdout.includes(marker), false);
    assert.deepEqual(JSON.parse(triage.stdout), {created: false, signalCount: 0, reason: 'empty-inbox'});
    assert.equal(fs.existsSync(path.join(dir, 'triage')), false);
    assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);

    const inboxJson = parseOk(cli(['inbox', '--json'], {envHome: home}), '仅坏文件 inbox');
    assert.equal(inboxJson.summary.total, 2);
    assert.equal(inboxJson.summary.valid, 0);
    assert.equal(inboxJson.summary.invalid, 2);
    assert.deepEqual(inboxJson.signals, []);
    assert.equal(JSON.stringify(inboxJson).includes(marker), false);
    const inboxHuman = cli(['inbox'], {envHome: home});
    assert.equal(inboxHuman.status, 0);
    assert.equal(inboxHuman.stdout.includes(marker), false);
    assert.match(inboxHuman.stdout, /最近信号：无/);
    assertSnapshot(inbox, before, '仅坏文件 inbox');
  });

  check('21 CLI：可选 doctor 摘要只保留白名单事实；损坏/形状不符忽略；不改写 doctor 状态', () => {
    const home = freshHome('cli-doctor');
    const dir = evoOf(home);
    const doctorFile = path.join(home, '.agents', 'local', 'hub-doctor.state.json');
    const marker = 'DOCTOR_CHECK_SUMMARY_SECRET_1e9';
    store.addSignal(dir, baseSignal(1, {session: 'sess-doctor', at: '2026-12-01T00:00:00Z'}));

    // 没有 doctor 状态文件：manifest 不带 doctor 字段。
    const plain = parseOk(cli(['triage', '--json'], {envHome: home}), '无 doctor 状态');
    assert.equal(Object.hasOwn(readJson(plain.manifestPath), 'doctor'), false);
    assert.equal(fs.readFileSync(plain.packPath, 'utf8').includes('hub-doctor'), false);

    fs.mkdirSync(path.dirname(doctorFile), {recursive: true});
    fs.writeFileSync(doctorFile, JSON.stringify({
      script: 'hub-doctor', version: 1, at: '2026-12-01T01:02:03.004Z', ok: false, strict: false, exitCode: 1,
      status: 'fail', counts: {total: 8, ok: 5, warn: 1, fail: 2, unknown: 0},
      checks: [{id: 'git', status: 'fail', summary: marker}], lastVerify: {summary: marker},
      state: {written: true, skipped: false}, secret: marker,
    }));
    const doctorBefore = fs.readFileSync(doctorFile);

    const withDoctor = parseOk(cli(['triage', '--json', '--force'], {envHome: home}), '有 doctor 状态');
    const manifest = readJson(withDoctor.manifestPath);
    assert.deepEqual(manifest.doctor, {
      version: 1, ok: false, at: '2026-12-01T01:02:03.004Z', status: 'fail',
      counts: {total: 8, ok: 5, warn: 1, fail: 2, unknown: 0},
    });
    const pack = fs.readFileSync(withDoctor.packPath, 'utf8');
    assert.equal(JSON.stringify(manifest).includes(marker), false, 'manifest 不应带出 doctor 的 checks 摘要');
    assert.equal(pack.includes(marker), false, 'pack 不应带出 doctor 的 checks 摘要');
    assert.match(pack, /hub-doctor/);
    assert.match(pack, /fail=2/);
    assert.equal(fs.readFileSync(doctorFile).equals(doctorBefore), true, 'triage 不应改写 doctor 状态文件');

    // 损坏 JSON：整体忽略，不回显内容。
    fs.writeFileSync(doctorFile, `{bad json ${marker}`);
    const broken = cli(['triage', '--json', '--force'], {envHome: home});
    assert.equal(broken.status, 0, broken.stderr);
    assert.equal(broken.stderr, '');
    assert.equal(broken.stdout.includes(marker), false);
    const brokenOut = JSON.parse(broken.stdout);
    assert.equal(Object.hasOwn(readJson(brokenOut.manifestPath), 'doctor'), false);

    // 合法 JSON 但无可识别白名单字段：忽略；不合法的 at/status/counts 不入 manifest。
    fs.writeFileSync(doctorFile, JSON.stringify({
      checks: [{summary: marker}], at: marker, status: 'other', version: '1', ok: 'no', counts: {total: 'x'},
    }));
    const wrongShape = cli(['triage', '--json', '--force'], {envHome: home});
    assert.equal(wrongShape.status, 0, wrongShape.stderr);
    assert.equal(wrongShape.stdout.includes(marker), false);
    const wrongOut = JSON.parse(wrongShape.stdout);
    assert.equal(Object.hasOwn(readJson(wrongOut.manifestPath), 'doctor'), false);
    assert.equal(fs.readFileSync(wrongOut.packPath, 'utf8').includes(marker), false);
  });

  check('22 沙箱：测试全程没有向 os-home-guard（子进程用户目录兜底）写入任何数据', () => {
    assert.equal(fs.existsSync(path.join(sandboxHome, '.agents')), false);
    assert.equal(fs.existsSync(path.join(sandboxHome, '.dsh')), false);
  });

  // ───────────────────────── 安全边界（仓库/链接）与读取尺寸上限 ─────────────────────────
  check('23 store：直接传 dir=仓库或仓库内路径一律拒绝；addSignal/listSignals/inboxSummary 不在仓库创建或读取', () => {
    const agentsBefore = fs.existsSync(path.join(ROOT, '.agents'));
    const evoBefore = fs.existsSync(path.join(ROOT, '.agents', 'local', 'evolution'));
    const inboxBefore = fs.existsSync(path.join(ROOT, 'inbox'));
    const candidates = [
      ROOT,
      path.join(ROOT, 'scripts'),
      path.join(ROOT, '.agents', 'local', 'evolution'),
      path.join(ROOT, 'evo-must-not-be-created-23'),
    ];
    for (const dir of candidates) {
      assert.throws(() => store.addSignal(dir, baseSignal(1, {session: 'sess-repo-dir-23'})), /仓库/, `addSignal ${dir}`);
      assert.throws(() => store.listSignals(dir), /仓库/, `listSignals ${dir}`);
      assert.throws(() => store.inboxSummary(dir), /仓库/, `inboxSummary ${dir}`);
    }
    assert.equal(fs.existsSync(path.join(ROOT, '.agents')), agentsBefore, '不得在仓库创建 .agents');
    assert.equal(fs.existsSync(path.join(ROOT, '.agents', 'local', 'evolution')), evoBefore, '不得在仓库创建 evolution');
    assert.equal(fs.existsSync(path.join(ROOT, 'inbox')), inboxBefore, '不得在仓库创建 inbox');
    assert.equal(fs.existsSync(path.join(ROOT, 'evo-must-not-be-created-23')), false);
  });

  check('24 store：dir/inbox 为链接时拒绝且外部不动；inbox 内链接信号文件被跳过且不被淘汰；写入不覆盖链接目标', () => {
    // (a) dir 本身是指向外部的 junction/符号链接（非标准布局）
    const extDir = path.join(tmpRoot, 'link-ext-dir-24', 'evolution');
    fs.mkdirSync(path.join(extDir, 'inbox'), {recursive: true});
    const extSentinel = path.join(extDir, 'inbox', 'sentinel.txt');
    fs.writeFileSync(extSentinel, 'KEEP_DIR_TARGET');
    const linkParent = path.join(tmpRoot, 'link-wrap-24');
    fs.mkdirSync(linkParent);
    const dirLink = path.join(linkParent, 'evo-link');
    linkDir(extDir, dirLink);
    assert.throws(() => store.addSignal(dirLink, baseSignal(1, {session: 'sess-dir-link-24'})), /链接|junction/, 'addSignal dir 链接');
    assert.throws(() => store.listSignals(dirLink), /链接|junction/, 'listSignals dir 链接');
    assert.throws(() => store.inboxSummary(dirLink), /链接|junction/, 'inboxSummary dir 链接');
    assert.deepEqual(fs.readdirSync(path.join(extDir, 'inbox')), ['sentinel.txt']);
    assert.equal(fs.readFileSync(extSentinel, 'utf8'), 'KEEP_DIR_TARGET');

    // (b) inbox 是指向外部 evolution/inbox 的 junction：外部已有合法信号，绝不能被读到或改写
    const outsideHome = freshHome('outside-inbox-target-24');
    const outsideDir = evoOf(outsideHome);
    store.addSignal(outsideDir, baseSignal(1, {session: 'sess-outside-inbox-24', at: '2026-10-01T00:00:00Z'}));
    const outsideInbox = inboxOf(outsideDir);
    const targetSnap = snapshot(outsideInbox);
    const home = freshHome('home-inbox-link-24');
    const dir = evoOf(home);
    fs.mkdirSync(dir, {recursive: true});
    linkDir(outsideInbox, path.join(dir, 'inbox'));
    assert.throws(() => store.listSignals(dir), /inbox|链接|junction/, 'listSignals inbox 链接');
    assert.throws(() => store.inboxSummary(dir), /inbox|链接|junction/, 'inboxSummary inbox 链接');
    assert.throws(() => store.addSignal(dir, baseSignal(2, {session: 'sess-attempt-inbox-link-24'})), /inbox|链接|junction/, 'addSignal inbox 链接');
    assert.throws(() => store.addSignal(dir, baseSignal(1, {
      session: 'sess-outside-inbox-24', at: '2026-10-01T00:00:00Z',
    })), /inbox|链接|junction/, '已有同 id 也不能穿过 inbox 链接');
    assertSnapshot(outsideInbox, targetSnap, 'inbox 链接目标');
    assert.equal(fs.existsSync(path.join(outsideDir, 'state.json')), false);
    assert.equal(fs.existsSync(path.join(outsideDir, 'triage')), false);
    assert.equal(fs.existsSync(path.join(dir, 'triage')), false);
    assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);

    // (c) 正常 inbox 内的 *.json 文件链接到外部合法信号：不统计、不返回、不被淘汰；外部文件不变
    const home2 = freshHome('home-inbox-filelink-24');
    const dir2 = evoOf(home2);
    const inbox2 = inboxOf(dir2);
    const local = store.addSignal(dir2, baseSignal(1, {session: 'sess-local-24', at: '2026-11-01T00:00:00Z'}));
    const extSeedDir = evoOf(freshHome('ext-signal-seed-24'));
    const extSig = store.addSignal(extSeedDir, baseSignal(2, {session: 'sess-ext-file-24', at: '2026-11-02T00:00:00Z'}));
    const outsideFile = path.join(tmpRoot, 'outside-valid-signal-24.json');
    fs.copyFileSync(extSig.path, outsideFile);
    const outsideBytes = fs.readFileSync(outsideFile);
    const linkedName = 'eeeeeeeeeeeeeeeeeeeeeeee.json';
    const fileLinkMade = tryLinkFile(outsideFile, path.join(inbox2, linkedName));
    if (fileLinkMade) {
      assert.deepEqual(store.listSignals(dir2).map((signal) => signal.id), [local.id]);
      const sum = store.inboxSummary(dir2);
      assert.equal(sum.valid, 1);
      assert.equal(sum.total, 1);
      assert.equal(sum.invalid, 0);
      const added2 = store.addSignal(dir2, baseSignal(3, {session: 'sess-local2-24', at: '2026-11-03T00:00:00Z'}), {maxSignals: 1});
      assert.equal(added2.added, true);
      assert.equal(added2.pruned, 1);
      assert.equal(lstatOrNull(path.join(inbox2, linkedName)).isSymbolicLink(), true, 'inbox 内链接文件不应被删除');
      assert.ok(fs.readFileSync(outsideFile).equals(outsideBytes), '外部信号文件不应被改写');
      assert.deepEqual(store.listSignals(dir2).map((signal) => signal.id), [added2.id]);
      assert.equal(fs.existsSync(local.path), false, '只淘汰最旧的合法普通信号');
    }

    // (d) 原子写辅助：目标文件是链接时拒绝覆盖，外部目标不变
    const atomicTarget = path.join(tmpRoot, 'atomic-target-24.txt');
    fs.writeFileSync(atomicTarget, 'ORIGINAL');
    const atomicLink = path.join(tmpRoot, 'atomic-link-24.txt');
    if (tryLinkFile(atomicTarget, atomicLink)) {
      assert.throws(() => store.writeJsonAtomic(atomicLink, {replace: true}), /链接|junction/, '目标链接不得被覆盖');
      assert.equal(fs.readFileSync(atomicTarget, 'utf8'), 'ORIGINAL');
      assert.equal(lstatOrNull(atomicLink).isSymbolicLink(), true);
    }
  });

  check('25 store/CLI：home 下 .agents/local/evolution 任一重定向均拒绝（含插件 addSignal 路径）；home 本身是链接但内部真实时允许', () => {
    for (const level of [1, 2, 3]) {
      const home = freshHome(`home-ancestor-link-${level}-25`);
      const outsideRoot = path.join(tmpRoot, `ancestor-target-${level}-25`, 'agents');
      const outsideEvo = path.join(outsideRoot, 'local', 'evolution');
      const outsideInbox = path.join(outsideEvo, 'inbox');
      fs.mkdirSync(outsideInbox, {recursive: true});
      const extSig = store.addSignal(outsideEvo, baseSignal(1, {
        session: `sess-ancestor-${level}-25`, at: '2026-11-01T00:00:00Z',
      }));
      const extSnap = snapshot(outsideInbox);
      if (level === 1) {
        linkDir(outsideRoot, path.join(home, '.agents'));
      } else if (level === 2) {
        fs.mkdirSync(path.join(home, '.agents'));
        linkDir(path.join(outsideRoot, 'local'), path.join(home, '.agents', 'local'));
      } else {
        fs.mkdirSync(path.join(home, '.agents', 'local'), {recursive: true});
        linkDir(outsideEvo, path.join(home, '.agents', 'local', 'evolution'));
      }
      const dir = evoOf(home);
      assert.throws(() => store.resolveEvolutionPaths(home), /链接|junction|重定向/, `resolveEvolutionPaths level ${level}`);
      assert.throws(() => store.addSignal(dir, baseSignal(2, {session: `sess-ancestor-new-${level}-25`})), /链接|junction|重定向/, `addSignal level ${level}`);
      assert.throws(() => store.listSignals(dir), /链接|junction|重定向/, `listSignals level ${level}`);
      assert.throws(() => store.inboxSummary(dir), /链接|junction|重定向/, `inboxSummary level ${level}`);
      assertSnapshot(outsideInbox, extSnap, `祖先链接目标 level ${level}（store）`);
      assert.equal(extSig.added, true);

      const rInbox = cli(['inbox', '--json', '--home', home]);
      assert.equal(rInbox.status, 1, `CLI inbox level ${level}: ${rInbox.stderr}`);
      assert.equal(rInbox.stdout, '');
      assert.match(rInbox.stderr, /链接|junction|重定向/);
      assert.equal(rInbox.stderr.trim().split('\n').length, 1, '错误应为单行且不含堆栈');
      const rTriage = cli(['triage', '--json', '--home', home]);
      assert.equal(rTriage.status, 1, `CLI triage level ${level}: ${rTriage.stderr}`);
      assert.equal(rTriage.stdout, '');
      assert.match(rTriage.stderr, /链接|junction|重定向/);
      assertSnapshot(outsideInbox, extSnap, `祖先链接目标 level ${level}（CLI）`);
      assert.equal(fs.existsSync(path.join(outsideEvo, 'state.json')), false);
      assert.equal(fs.existsSync(path.join(outsideEvo, 'triage')), false);
    }

    // home 自身是 junction/符号链接（如 /tmp、/var 的别名），其下目录真实：允许并写入真实 home
    const realHome = freshHome('real-home-link-25');
    const linkHome = path.join(tmpRoot, 'linked-home-25');
    linkDir(realHome, linkHome);
    const linkedDir = evoOf(linkHome);
    const res = store.addSignal(linkedDir, baseSignal(1, {session: 'sess-linked-home-25', at: '2026-12-01T00:00:00Z'}));
    assert.equal(res.added, true);
    assert.equal(fs.existsSync(path.join(evoOf(realHome), 'inbox', `${res.id}.json`)), true, '写入应落在真实 home 内');
    assert.deepEqual(store.listSignals(linkedDir).map((signal) => signal.id), [res.id]);
    const viaCli = parseOk(cli(['inbox', '--json', '--home', linkHome]), 'home 链接但内部真实');
    assert.equal(viaCli.dir, evoOf(realHome), '输出目录应为校验后的真实路径');
    assert.equal(viaCli.summary.valid, 1);
    assert.deepEqual(viaCli.signals.map((signal) => signal.id), [res.id]);
  });

  check('26 store/CLI：单条信号超过 8 KiB（含本可解析的合法信号）及数 MB 坏 JSON 均不整读、按无效跳过，正常小信号与统计不受影响', () => {
    const home = freshHome('size-store-26');
    const dir = evoOf(home);
    const inbox = inboxOf(dir);
    const a = store.addSignal(dir, baseSignal(1, {session: 'sess-small-a-26', at: '2026-12-01T00:00:00Z'}));
    const b = store.addSignal(dir, baseSignal(2, {session: 'sess-small-b-26', at: '2026-12-02T00:00:00Z'}));
    const hugePath = path.join(inbox, 'aaaaaaaaaaaaaaaaaaaaaaaa.json');
    fs.writeFileSync(hugePath, `{"broken":"${'x'.repeat(3 * 1024 * 1024)}`);
    const padSeedDir = evoOf(freshHome('size-seed-26'));
    const paddedSig = store.addSignal(padSeedDir, baseSignal(3, {session: 'sess-padded-26', at: '2026-12-03T00:00:00Z'}));
    const compact = fs.readFileSync(paddedSig.path, 'utf8').trimEnd();
    const paddedName = `${paddedSig.id}.json`;
    fs.writeFileSync(path.join(inbox, paddedName), compact + ' '.repeat(store.SIGNAL_MAX_BYTES + 512));
    assert.ok(fs.statSync(path.join(inbox, paddedName)).size > store.SIGNAL_MAX_BYTES);
    assert.ok(JSON.parse(fs.readFileSync(path.join(inbox, paddedName), 'utf8')).id === paddedSig.id, '夹具：完整读取时它本可解析为合法信号');
    assert.ok(fs.statSync(a.path).size < 1024, '正常信号远小于上限');

    const list = store.listSignals(dir);
    assert.deepEqual(list.map((signal) => signal.id), [b.id, a.id]);
    const summary = store.inboxSummary(dir);
    assert.equal(summary.total, 4);
    assert.equal(summary.valid, 2);
    assert.equal(summary.invalid, 2);
    assert.equal(summary.oldestAt, '2026-12-01T00:00:00.000Z');
    assert.equal(summary.newestAt, '2026-12-02T00:00:00.000Z');
    assert.equal(list.some((signal) => signal.id === paddedSig.id), false, '超限的合法信号也不得被读取');

    // 清理触发时只淘汰合法普通信号；超限/损坏文件不参与、不删除
    const c = store.addSignal(dir, baseSignal(4, {session: 'sess-small-c-26', at: '2026-12-04T00:00:00Z'}), {maxSignals: 1});
    assert.equal(c.added, true);
    assert.equal(c.pruned, 2);
    assert.deepEqual(store.listSignals(dir).map((signal) => signal.id), [c.id]);
    assert.equal(fs.existsSync(hugePath), true);
    assert.equal(fs.existsSync(path.join(inbox, paddedName)), true);
    assert.equal(fs.existsSync(a.path), false);
    assert.equal(fs.existsSync(b.path), false);

    const d = store.addSignal(dir, baseSignal(5, {session: 'sess-small-d-26', at: '2026-12-05T00:00:00Z'}), {maxSignals: 5});
    assert.equal(d.added, true);
    const viaCli = cli(['inbox', '--json', '--home', home]);
    assert.equal(viaCli.status, 0, viaCli.stderr);
    assert.equal(viaCli.stderr, '');
    assert.ok(viaCli.stdout.length < 4096, 'CLI 输出不应因大文件变大');
    const parsed = JSON.parse(viaCli.stdout);
    assert.equal(parsed.summary.total, 4);
    assert.equal(parsed.summary.valid, 2);
    assert.equal(parsed.summary.invalid, 2);
    assert.deepEqual(parsed.signals.map((signal) => signal.id), [d.id, c.id]);
    assert.equal(viaCli.stdout.includes('xxxxxxxx'), false);
    assert.equal(viaCli.stdout.includes(paddedSig.id), false);

    if (tryLinkFile(hugePath, path.join(inbox, 'link-check-26.json'))) {
      assert.deepEqual(store.readSmallFileNoFollow(path.join(inbox, 'link-check-26.json'), 4096), {ok: false, reason: 'link'});
    }
    assert.deepEqual(store.readSmallFileNoFollow(hugePath, 4096), {ok: false, reason: 'too-large'});
    assert.deepEqual(store.readSmallFileNoFollow(inbox, 4096), {ok: false, reason: 'not-file'});
    assert.deepEqual(store.readSmallFileNoFollow(path.join(inbox, 'no-such-26'), 4096), {ok: false, reason: 'missing'});
  });

  check('27 CLI：--home/AGENT_ASSET_HOME 指向本仓库、--home . 在仓库内、home 链接指向仓库均拒绝，仓库无新增文件', () => {
    const agentsBefore = fs.existsSync(path.join(ROOT, '.agents'));
    const inboxBefore = fs.existsSync(path.join(ROOT, 'inbox'));
    for (const args of [['inbox', '--json', '--home', ROOT], ['triage', '--json', '--home', ROOT]]) {
      const result = cli(args);
      assert.equal(result.status, 1, `${args.join(' ')}: ${result.stderr}`);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /仓库/);
      assert.equal(result.stderr.trim().split('\n').length, 1, '错误应为单行且不含堆栈');
    }
    for (const args of [['inbox', '--json'], ['triage', '--json']]) {
      const result = cli(args, {envHome: ROOT});
      assert.equal(result.status, 1, `env repo ${args.join(' ')}: ${result.stderr}`);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /仓库/);
    }
    for (const args of [['inbox', '--json', '--home', '.'], ['triage', '--json', '--home', '.']]) {
      const result = cli(args, {cwd: ROOT});
      assert.equal(result.status, 1, `cwd repo ${args.join(' ')}: ${result.stderr}`);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /仓库/);
    }
    // 不存在的 home 只要其受管目标会落在仓库内，同样必须在创建任何目录前拒绝
    const homeInsideRepo = path.join(ROOT, 'evo-home-must-not-exist-27');
    for (const cmd of ['inbox', 'triage']) {
      const result = cli([cmd, '--json', '--home', homeInsideRepo]);
      assert.equal(result.status, 1, `${cmd} home 在仓库内: ${result.stderr}`);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /仓库/);
    }
    assert.equal(fs.existsSync(homeInsideRepo), false, '仓库内不得创建该 home/evolution 目录');
    const linkToRepo = path.join(tmpRoot, 'home-link-to-repo-27');
    linkDir(ROOT, linkToRepo);
    for (const cmd of ['inbox', 'triage']) {
      const result = cli([cmd, '--json', '--home', linkToRepo]);
      assert.equal(result.status, 1, `${cmd} via home 链接到仓库: ${result.stderr}`);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /仓库/);
    }
    assert.equal(fs.existsSync(path.join(ROOT, '.agents')), agentsBefore, '仓库 .agents 状态不应变化');
    assert.equal(fs.existsSync(path.join(ROOT, 'inbox')), inboxBefore, '仓库内不得出现 inbox');
  });

  check('28 CLI：inbox 为 junction/符号链接时 inbox 与 triage 均退出 1，不读取外部合法信号、不写入外部或 home', () => {
    const outsideHome = freshHome('cli-outside-inbox-28');
    const outsideDir = evoOf(outsideHome);
    store.addSignal(outsideDir, baseSignal(1, {session: 'sess-outside-cli-28', at: '2026-10-01T00:00:00Z'}));
    const outsideInbox = inboxOf(outsideDir);
    const outsideSnap = snapshot(outsideInbox);
    const home = freshHome('cli-home-inbox-link-28');
    const dir = evoOf(home);
    fs.mkdirSync(dir, {recursive: true});
    linkDir(outsideInbox, path.join(dir, 'inbox'));
    const entriesBefore = fs.readdirSync(dir).sort();

    const r1 = cli(['inbox', '--json', '--home', home]);
    assert.equal(r1.status, 1, r1.stderr);
    assert.equal(r1.stdout, '');
    assert.match(r1.stderr, /inbox/);
    assert.match(r1.stderr, /链接|junction/);
    const r2 = cli(['triage', '--json', '--home', home]);
    assert.equal(r2.status, 1, r2.stderr);
    assert.equal(r2.stdout, '');
    assert.match(r2.stderr, /inbox/);
    assert.match(r2.stderr, /链接|junction/);
    const r3 = cli(['inbox', '--json'], {envHome: home});
    assert.equal(r3.status, 1, r3.stderr);
    assert.equal(r3.stdout, '');
    const rHuman = cli(['inbox', '--home', home]);
    assert.equal(rHuman.status, 1);
    assert.equal(rHuman.stdout, '');
    assert.match(rHuman.stderr, /^hub-evolution：/);
    assert.equal(rHuman.stderr.trim().split('\n').length, 1);

    assertSnapshot(outsideInbox, outsideSnap, 'CLI inbox 链接目标');
    assert.equal(fs.existsSync(path.join(outsideDir, 'triage')), false);
    assert.equal(fs.existsSync(path.join(outsideDir, 'state.json')), false);
    assert.deepEqual(fs.readdirSync(dir).sort(), entriesBefore, 'home 内不得新增 triage/state');
  });

  check('29 CLI：triage 根、批次候选、state.json 为链接/junction 时拒绝；不跟随、不覆盖外部目标、不写 state', () => {
    // (a) triage 根是 junction
    const homeA = freshHome('cli-triage-link-29');
    const dirA = evoOf(homeA);
    store.addSignal(dirA, baseSignal(1, {session: 'sess-triage-link-29', at: '2026-12-01T00:00:00Z'}));
    const extTriage = path.join(tmpRoot, 'outside-triage-29');
    fs.mkdirSync(extTriage);
    fs.writeFileSync(path.join(extTriage, 'keep.txt'), 'KEEP_TRIAGE_TARGET');
    linkDir(extTriage, path.join(dirA, 'triage'));
    const entriesA = fs.readdirSync(dirA).sort();
    const rA = cli(['triage', '--json', '--home', homeA]);
    assert.equal(rA.status, 1, rA.stderr);
    assert.equal(rA.stdout, '');
    assert.match(rA.stderr, /triage/);
    assert.match(rA.stderr, /链接|junction/);
    assert.equal(rA.stderr.trim().split('\n').length, 1);
    assert.deepEqual(fs.readdirSync(extTriage), ['keep.txt']);
    assert.equal(fs.readFileSync(path.join(extTriage, 'keep.txt'), 'utf8'), 'KEEP_TRIAGE_TARGET');
    assert.equal(fs.existsSync(path.join(dirA, 'state.json')), false);
    assert.deepEqual(fs.readdirSync(dirA).sort(), entriesA, 'home 内不得新增 state 等其他文件');

    // 空 inbox + triage 链接同样拒绝，不沿用外部目录
    const homeA2 = freshHome('cli-empty-triage-link-29');
    const dirA2 = evoOf(homeA2);
    fs.mkdirSync(dirA2, {recursive: true});
    const extEmpty = path.join(tmpRoot, 'outside-triage-empty-29');
    fs.mkdirSync(extEmpty);
    linkDir(extEmpty, path.join(dirA2, 'triage'));
    const rA2 = cli(['triage', '--json', '--home', homeA2]);
    assert.equal(rA2.status, 1, rA2.stderr);
    assert.equal(rA2.stdout, '');
    assert.match(rA2.stderr, /triage/);
    assert.deepEqual(fs.readdirSync(extEmpty), []);
    assert.equal(fs.existsSync(path.join(dirA2, 'state.json')), false);

    // (b) triage 根真实，但当前时间附近的批次候选路径是 junction：命中即拒绝，不写外部
    const homeB = freshHome('cli-batch-link-29');
    const dirB = evoOf(homeB);
    store.addSignal(dirB, baseSignal(1, {session: 'sess-batch-link-29', at: '2026-12-02T00:00:00Z'}));
    const triageB = path.join(dirB, 'triage');
    fs.mkdirSync(triageB);
    const extBatch = path.join(tmpRoot, 'outside-batch-29');
    fs.mkdirSync(extBatch);
    fs.writeFileSync(path.join(extBatch, 'keep.txt'), 'KEEP_BATCH_TARGET');
    const baseMs = Date.now();
    for (let delta = -3; delta <= 20; delta++) {
      const iso = new Date(baseMs + delta * 1000).toISOString();
      const stamp = iso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
      for (const suffix of ['', '-2', '-3', '-4', '-5']) {
        linkDir(extBatch, path.join(triageB, `${stamp}${suffix}`));
      }
    }
    const rB = cli(['triage', '--json', '--home', homeB]);
    assert.equal(rB.status, 1, `batch link: status=${rB.status} stdout=${rB.stdout} stderr=${rB.stderr}`);
    assert.equal(rB.stdout, '');
    assert.match(rB.stderr, /批次路径是符号链接或 junction/);
    assert.deepEqual(fs.readdirSync(extBatch), ['keep.txt']);
    assert.equal(fs.readFileSync(path.join(extBatch, 'keep.txt'), 'utf8'), 'KEEP_BATCH_TARGET');
    assert.equal(fs.existsSync(path.join(dirB, 'state.json')), false);
    assert.equal(fs.readdirSync(triageB).every((name) => lstatOrNull(path.join(triageB, name)).isSymbolicLink()), true, 'triage 根下只应有预建链接');

    // (c) state.json 是链接（优先文件链接；平台不允许时用目录 junction）：在任何批次创建前拒绝，外部 state 不变
    const homeC = freshHome('cli-state-link-29');
    const dirC = evoOf(homeC);
    const sigC = store.addSignal(dirC, baseSignal(1, {session: 'sess-state-link-29', at: '2026-12-03T00:00:00Z'}));
    const outsideState = path.join(tmpRoot, 'outside-state-29.json');
    fs.writeFileSync(outsideState, JSON.stringify({
      v: 1, lastTriage: {at: '2026-12-03T01:00:00.000Z', batchId: 'external', signalIds: [sigC.id]},
    }));
    const outsideStateBefore = fs.readFileSync(outsideState);
    const stateLink = path.join(dirC, 'state.json');
    let fallbackDir = null;
    if (!tryLinkFile(outsideState, stateLink)) {
      fallbackDir = path.join(tmpRoot, 'outside-state-dir-29');
      fs.mkdirSync(fallbackDir);
      fs.writeFileSync(path.join(fallbackDir, 'keep.txt'), 'KEEP_STATE_LINK');
      linkDir(fallbackDir, stateLink);
    }
    const entriesC = fs.readdirSync(dirC).sort();
    const rC = cli(['triage', '--json', '--home', homeC]);
    assert.equal(rC.status, 1, `state link: ${rC.stderr}`);
    assert.equal(rC.stdout, '');
    assert.match(rC.stderr, /state\.json/);
    assert.match(rC.stderr, /链接|junction/);
    assert.equal(fs.existsSync(path.join(dirC, 'triage')), false, 'state 链接应在创建批次前被拒绝');
    assert.deepEqual(fs.readdirSync(dirC).sort(), entriesC);
    assert.equal(fs.readFileSync(outsideState).equals(outsideStateBefore), true);
    assert.equal(lstatOrNull(stateLink).isSymbolicLink(), true);
    if (fallbackDir !== null) {
      assert.deepEqual(fs.readdirSync(fallbackDir), ['keep.txt']);
      assert.equal(fs.readFileSync(path.join(fallbackDir, 'keep.txt'), 'utf8'), 'KEEP_STATE_LINK');
    }
  });

  check('30 CLI：state 超过 256 KiB（含本可解析且声称已处理的合法 JSON）与数 MB 坏 state 按坏 state 忽略；超大 doctor 状态忽略', () => {
    const home = freshHome('cli-big-state-30');
    const dir = evoOf(home);
    const a = store.addSignal(dir, baseSignal(1, {session: 'sess-big-state-30', at: '2026-12-01T00:00:00Z'}));
    const statePath = path.join(dir, 'state.json');
    const paddedState = JSON.stringify({
      v: 1, lastTriage: {at: '2026-12-01T01:00:00.000Z', batchId: 'oversized', signalIds: [a.id]},
    }) + ' '.repeat(300 * 1024);
    fs.writeFileSync(statePath, paddedState);
    assert.ok(fs.statSync(statePath).size > 256 * 1024);
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).lastTriage.batchId, 'oversized', '夹具：完整读取时它是合法 state');

    const r1 = cli(['triage', '--json', '--home', home]);
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r1.stderr, '');
    const out1 = JSON.parse(r1.stdout);
    assert.equal(out1.created, true, '超限 state 应被忽略，不能当作已处理记录');
    assert.equal(out1.signalCount, 1);
    const stateAfter = readJson(statePath);
    assert.equal(stateAfter.lastTriage.batchId, out1.batchId);
    assert.ok(fs.statSync(statePath).size < 4096, '成功后 state 应为小型合法 JSON');

    fs.writeFileSync(statePath, `{"broken": "${'y'.repeat(3 * 1024 * 1024)}`);
    const r2 = cli(['triage', '--json', '--home', home]);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.stderr, '');
    const out2 = JSON.parse(r2.stdout);
    assert.equal(out2.created, true);
    assert.notEqual(out2.batchId, out1.batchId);
    assert.equal(readJson(statePath).lastTriage.batchId, out2.batchId);
    const r3 = cli(['triage', '--json', '--home', home]);
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(JSON.parse(r3.stdout).created, false);

    const doctorPath = path.join(home, '.agents', 'local', 'hub-doctor.state.json');
    fs.writeFileSync(doctorPath, JSON.stringify({
      version: 1, ok: true, at: '2026-12-01T00:00:00.000Z', status: 'ok', counts: {total: 1, ok: 1, warn: 0, fail: 0, unknown: 0},
    }) + ' '.repeat(300 * 1024));
    const r4 = cli(['triage', '--json', '--force', '--home', home]);
    assert.equal(r4.status, 0, r4.stderr);
    assert.equal(r4.stderr, '');
    const out4 = JSON.parse(r4.stdout);
    assert.equal(out4.created, true);
    assert.equal(Object.hasOwn(readJson(out4.manifestPath), 'doctor'), false, '超过 256 KiB 的 doctor 状态应被忽略');
    assert.equal(fs.readFileSync(out4.packPath, 'utf8').includes('hub-doctor'), false);
    assert.ok(r4.stdout.length < 4096, '超大 doctor 文件内容不得出现在 stdout');
  });

  check('31 沙箱：安全用例结束后 os-home-guard 仍未被写入', () => {
    assert.equal(fs.existsSync(path.join(sandboxHome, '.agents')), false);
    assert.equal(fs.existsSync(path.join(sandboxHome, '.dsh')), false);
  });
} finally {
  process.stdout.write(`\n结果：${passed} 通过 / ${failed} 失败\n`);
  process.exitCode = failed ? 1 : 0;
  try {
    safeRemoveTree(tmpRoot);
  } catch { /* 临时清理失败不改变测试结论 */ }
}
