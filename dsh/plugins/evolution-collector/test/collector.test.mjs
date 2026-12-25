/**
 * evolution-collector 离线单测（零第三方依赖）。
 *
 * 运行：node --test dsh/plugins/evolution-collector/test/collector.test.mjs
 * 写入路径全部指向系统临时目录；需要默认目录解析的用例通过 AGENT_ASSET_HOME 覆盖。
 * 直接使用真实共享演化库（scripts/lib/evolution-store.mjs）落盘，不 mock 文件格式。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addSignal,
  evolutionDirFor,
  listSignals,
} from '../../../../scripts/lib/evolution-store.mjs';
import {
  apply,
  createCollector,
  normalizeConfig,
  shouldSampleTurn,
} from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');

const T0 = '2026-01-01T00:00:00.000Z';
const SIGNAL_KEYS = ['at', 'features', 'id', 'kind', 'outcome', 'priority', 'sampled', 'session', 'source', 'turn', 'v'];
const FEATURE_KEYS = ['retries', 'toolCalls', 'toolFailures'];

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'mooz-evolution-collector-'));
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

let dirSeq = 0;
/** 每个用例独立的临时 home 与演化目录（不预先创建，由演化库按需创建）。 */
function freshDir() {
  dirSeq += 1;
  const home = path.join(tempRoot, `home-${dirSeq}`);
  return { home, dir: path.join(home, '.agents', 'local', 'evolution') };
}

/** 默认内存目录 / addSignal 之外的测试注入：dir + 固定 now，避免任何真实 home 访问。 */
function makeCollector(dir, overrides = {}) {
  return createCollector({ dir, now: T0, ...overrides });
}

function turnCall(turn, name, args, callId = `call-${turn}`) {
  return {
    type: 'tool/call',
    seq: 1,
    time: 1,
    data: {
      turn,
      step: 1,
      callId,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
    },
  };
}

function turnResult(turn, isError, extra = {}) {
  return {
    type: 'tool/result',
    seq: 2,
    time: 2,
    data: {
      turn,
      step: 1,
      message: { isError, content: 'SECRET_TOOL_OUTPUT', source: { callId: 'call-1' }, ...extra.message },
      error: { reason: 'SECRET_ERROR_REASON' },
      meta: { cwd: 'SECRET_CWD_META' },
      ...extra.data,
    },
  };
}

function turnEnd(turn, kind, extra = {}) {
  return {
    type: 'turn/end',
    seq: 9,
    time: 9,
    data: {
      turn,
      reason: { kind, ...(extra.reason ?? {}) },
      ...(extra.data ?? {}),
    },
  };
}

const session = (id) => ({ id });

/** 递归读取目录下所有普通文件的文本，用于确认磁盘上没有原文/额外字段。 */
async function rawDiskText(dir) {
  const chunks = [];
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) chunks.push(await readFile(full, 'utf8'));
    }
  }
  await walk(dir);
  return chunks.join('\n');
}

async function countSignalFiles(dir) {
  const text = await rawDiskText(dir);
  return (text.match(/"source":"dsh"/g) ?? []).length;
}

function assertNoRaw(value, forbidden) {
  const serialized = JSON.stringify(value);
  for (const needle of forbidden) {
    assert.equal(serialized.includes(needle), false, `信号中不应包含 ${needle}`);
  }
}

// ---------------------------------------------------------------------------
// 1. 正常轮次：不中途落盘、不记流水账、抽样关闭时不写
// ---------------------------------------------------------------------------

test('正常 completed 且无失败、抽样关闭：全程不落盘，多工具调用只累计', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  const s = session('sess-normal');

  collector.handle(s, { type: 'user/message', seq: 1, time: 1, data: { content: 'SECRET_USER_TEXT' } });
  collector.handle(s, turnCall(1, 'read_file', { path: 'SECRET_ARG_TOKEN' }));
  collector.handle(s, turnCall(1, 'grep', { pattern: 'SECRET_ARG_TOKEN' }));
  collector.handle(s, { type: 'assistant/message', seq: 3, time: 3, data: { content: 'SECRET_ASSISTANT_TEXT' } });
  collector.handle(s, turnResult(1, false));
  // 轮次未结束：不得有任何信号落盘
  assert.deepEqual(listSignals(dir), []);
  assert.equal(existsSync(dir), false);

  collector.handle(s, turnEnd(1, 'completed'));
  assert.deepEqual(listSignals(dir), []);
  assert.equal(await countSignalFiles(dir), 0);
  assert.equal(await rawDiskText(dir), '');
});

// ---------------------------------------------------------------------------
// 2. 工具失败 → completed 轮次记 high，字段最小化
// ---------------------------------------------------------------------------

test('工具失败：completed 轮次写一条 high 信号，features 正确且不落任何原文', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  const s = session('sess-failure');

  collector.handle(s, turnCall(5, 'SECRET_TOOL_NAME', '{"token":"SECRET_ARG_TOKEN","q":1}'));
  collector.handle(s, turnCall(5, 'SECRET_TOOL_NAME', '{"token":"SECRET_ARG_TOKEN","q":2}'));
  collector.handle(s, turnCall(5, 'other-tool', '{"q":1}'));
  // isError 为 false：非失败；content/error/meta 中的哨兵不得落盘
  collector.handle(s, turnResult(5, false));
  // 非布尔真值不算失败（唯一判据是 isError === true）
  collector.handle(s, turnResult(5, 'true'));
  collector.handle(s, turnResult(5, 1));
  // 失败 1：data.error.reason 含原文
  collector.handle(s, turnResult(5, true, { data: { error: { reason: 'SECRET_ERROR_REASON_2' } } }));
  // 失败 2：禁止读取的字段是抛错 getter，若被读取会导致失败漏计
  collector.handle(s, {
    type: 'tool/result',
    seq: 5,
    time: 5,
    data: {
      turn: 5,
      step: 2,
      message: {
        isError: true,
        get content() { throw new Error('SECRET_CONTENT_GETTER'); },
      },
      get error() { throw new Error('SECRET_ERROR_GETTER'); },
      get meta() { throw new Error('SECRET_META_GETTER'); },
    },
  });
  // 未结束时不得落盘
  assert.deepEqual(listSignals(dir), []);

  collector.handle(s, turnEnd(5, 'completed', { data: { error: { message: 'SECRET_TURN_ERROR' } } }));

  const signals = listSignals(dir);
  assert.equal(signals.length, 1);
  const [signal] = signals;
  assert.deepEqual(Object.keys(signal).sort(), SIGNAL_KEYS);
  assert.deepEqual(Object.keys(signal.features).sort(), FEATURE_KEYS);
  assert.equal(signal.v, 1);
  assert.match(signal.id, /^[0-9a-f]{24}$/);
  assert.equal(signal.at, T0);
  assert.equal(signal.source, 'dsh');
  assert.equal(signal.kind, 'turn');
  assert.equal(signal.session, 'sess-failure');
  assert.equal(signal.turn, 5);
  assert.equal(signal.outcome, 'completed');
  assert.equal(signal.priority, 'high');
  assert.equal(signal.sampled, false);
  assert.deepEqual(signal.features, { toolCalls: 3, toolFailures: 2, retries: 0 });

  const raw = await rawDiskText(dir);
  for (const secret of [
    'SECRET_TOOL_NAME',
    'SECRET_ARG_TOKEN',
    'SECRET_TOOL_OUTPUT',
    'SECRET_ERROR_REASON',
    'SECRET_ERROR_REASON_2',
    'SECRET_CWD_META',
    'SECRET_TURN_ERROR',
    'SECRET_CONTENT_GETTER',
  ]) {
    assert.equal(raw.includes(secret), false, `磁盘内容不应包含 ${secret}`);
  }
  for (const key of ['"arguments"', '"message"', '"content"', '"error"', '"meta"', '"cwd"', '"name"', '"callId"']) {
    assert.equal(raw.includes(key), false, `磁盘内容不应包含字段 ${key}`);
  }
  assert.equal(raw.includes('\u0000'), false);
  assert.equal(await countSignalFiles(dir), 1);
});

// ---------------------------------------------------------------------------
// 3. 重试识别与轮次隔离
// ---------------------------------------------------------------------------

test('重复调用识别：同 name+hash 计重试，不同 name 或不同 arguments 不计重试；结束后不串轮', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  const s = session('sess-retry');

  collector.handle(s, turnCall(1, 'grep', { q: 'a' }));
  collector.handle(s, turnCall(1, 'grep', { q: 'b' }));
  collector.handle(s, turnCall(1, 'grep', { q: 'a' })); // 重试 1（同 name 同 args）
  collector.handle(s, turnCall(1, 'edit', { q: 'a' })); // 不同 name：不计
  collector.handle(s, turnCall(1, 'grep', { pattern: 'a' })); // 不同 args：不计
  collector.handle(s, turnCall(1, 'grep', { q: 'a' })); // 重试 2
  collector.handle(s, turnCall(1, 'grep', { q: 'a' })); // 重试 3
  collector.handle(s, turnResult(1, false));
  collector.handle(s, turnEnd(1, 'completed'));

  let signals = listSignals(dir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].outcome, 'completed');
  assert.equal(signals[0].priority, 'high');
  assert.equal(signals[0].sampled, false);
  assert.deepEqual(signals[0].features, { toolCalls: 7, toolFailures: 0, retries: 3 });
  assertNoRaw(signals[0], ['SECRET', 'pattern', '"q"']);

  // 下一轮只调用一次，不得继承上一轮的 retries / 指纹
  collector.handle(s, turnCall(2, 'grep', { q: 'a' }));
  collector.handle(s, turnEnd(2, 'completed'));
  signals = listSignals(dir);
  assert.equal(signals.length, 1, 'sampleOneIn=0 时第二轮无失败不应写信号');
});

test('未收到 turn/end 而 turn 改变：丢弃旧累计并从新 turn 重新开始；更旧 turn 的迟到事件被忽略', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 1 });
  const s = session('sess-reset');

  collector.handle(s, turnCall(1, 'grep', { q: 'a' }));
  collector.handle(s, turnCall(1, 'grep', { q: 'a' })); // 旧轮次若结束会是 retries=1
  // 没有 turn/end，直接进入 turn 2
  collector.handle(s, turnCall(2, 'grep', { q: 'a' }));
  // turn 2 活跃期间收到更旧 turn 的迟到调用/失败/结束：必须忽略
  collector.handle(s, turnCall(1, 'grep', { q: 'a' }));
  collector.handle(s, turnResult(1, true)); // 迟到的旧 turn 失败同样忽略
  collector.handle(s, turnEnd(1, 'error')); // 迟到的旧 turn 结束不得用零计数写出误导性信号
  assert.deepEqual(listSignals(dir), [], '旧 turn 的迟到事件不应产生任何信号');
  collector.handle(s, turnEnd(2, 'completed'));

  let signals = listSignals(dir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].turn, 2);
  assert.equal(signals[0].outcome, 'completed');
  assert.equal(signals[0].priority, 'normal');
  assert.equal(signals[0].sampled, true);
  assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 0, retries: 0 });

  // turn/end 之后状态已清空：turn 3 同样从零开始
  collector.handle(s, turnCall(3, 'grep', { q: 'a' }));
  collector.handle(s, turnEnd(3, 'completed'));
  signals = listSignals(dir);
  assert.equal(signals.length, 2);
  const turn3 = signals.find((item) => item.turn === 3);
  assert.deepEqual(turn3.features, { toolCalls: 1, toolFailures: 0, retries: 0 });
});

// ---------------------------------------------------------------------------
// 4. 抽样与配置
// ---------------------------------------------------------------------------

test('sampleOneIn=1：普通成功轮次写 normal + sampled:true；无工具事件的轮次也按 1 记录', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 1, maxSignals: 13 });
  const s = session('sess-sample');

  collector.handle(s, turnCall(1, 'a', {}));
  collector.handle(s, turnCall(1, 'b', {}));
  collector.handle(s, turnCall(1, 'c', {}));
  collector.handle(s, turnResult(1, false));
  collector.handle(s, turnEnd(1, 'completed'));
  collector.handle(s, turnEnd(2, 'completed'));

  const signals = listSignals(dir);
  assert.equal(signals.length, 2);
  const first = signals.find((item) => item.turn === 1);
  const second = signals.find((item) => item.turn === 2);
  assert.equal(first.priority, 'normal');
  assert.equal(first.sampled, true);
  assert.equal(first.outcome, 'completed');
  assert.deepEqual(first.features, { toolCalls: 3, toolFailures: 0, retries: 0 });
  assert.equal(second.priority, 'normal');
  assert.equal(second.sampled, true);
  assert.deepEqual(second.features, { toolCalls: 0, toolFailures: 0, retries: 0 });
});

test('normalizeConfig：缺省、边界、非法值回退与 enabled 语义', () => {
  const defaults = { enabled: true, sampleOneIn: 20, maxSignals: 200 };
  for (const config of [undefined, null, {}, 0, 'x', [], true, { unknown: 1 }]) {
    assert.deepEqual(normalizeConfig(config), defaults, `配置 ${JSON.stringify(config)} 应回退默认值`);
  }
  assert.deepEqual(normalizeConfig({ enabled: false }), { enabled: false, sampleOneIn: 20, maxSignals: 200 });
  for (const enabled of [true, 0, 1, 'false', null, undefined]) {
    assert.equal(normalizeConfig({ enabled }).enabled, true, `enabled=${JSON.stringify(enabled)} 不应关闭采集`);
  }
  assert.deepEqual(Object.keys(normalizeConfig({ maxSessions: 9999, extra: true })).sort(), ['enabled', 'maxSignals', 'sampleOneIn']);

  assert.equal(normalizeConfig({ sampleOneIn: 0 }).sampleOneIn, 0);
  assert.equal(normalizeConfig({ sampleOneIn: 1 }).sampleOneIn, 1);
  assert.equal(normalizeConfig({ sampleOneIn: 100000 }).sampleOneIn, 100000);
  for (const bad of [-1, 100001, 1.5, 20.000001, Number.NaN, Number.POSITIVE_INFINITY, '20', null, true, {}, []]) {
    assert.equal(normalizeConfig({ sampleOneIn: bad }).sampleOneIn, 20, `sampleOneIn=${String(bad)} 应回退 20`);
  }

  assert.equal(normalizeConfig({ maxSignals: 1 }).maxSignals, 1);
  assert.equal(normalizeConfig({ maxSignals: 2000 }).maxSignals, 2000);
  for (const bad of [0, -5, 2001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '200', null, true, {}, []]) {
    assert.equal(normalizeConfig({ maxSignals: bad }).maxSignals, 200, `maxSignals=${String(bad)} 应回退 200`);
  }
});

test('shouldSampleTurn：确定性、约 1/20 的命中率，0 永不命中、1 必命中', () => {
  for (let turn = 0; turn < 50; turn += 1) {
    assert.equal(shouldSampleTurn('sess-rate', turn, 0), false);
    assert.equal(shouldSampleTurn('sess-rate', turn, 1), true);
  }

  let hits = 0;
  for (let turn = 0; turn < 4000; turn += 1) {
    const first = shouldSampleTurn('sess-rate', turn, 20);
    const second = shouldSampleTurn('sess-rate', turn, 20);
    assert.equal(first, second, `turn ${turn} 的抽样结果应可复现`);
    assert.equal(first, shouldSampleTurn('sess-rate', turn), '缺省分母应为 20');
    if (first) hits += 1;
  }
  // 期望 200 次；区间 [120, 280] 约为 ±5.8 个标准差，给不同哈希实现留足余量且排除“全不抽/全抽”。
  assert.ok(hits >= 120 && hits <= 280, `4000 轮中命中 ${hits} 次，不符合约 5% 的抽样率`);
  // 非法分母按默认 20 处理
  assert.equal(shouldSampleTurn('sess-rate', 7, 'bogus'), shouldSampleTurn('sess-rate', 7, 20));
  assert.equal(shouldSampleTurn('sess-rate', 7, 0.5), shouldSampleTurn('sess-rate', 7, 20));
});

test('默认/非法抽样率回退 20：命中轮次写 normal 信号，未命中轮次不写；不同会话互不影响', async () => {
  // 找同一会话在一批轮次中的命中与未命中样本
  let hitTurn = -1;
  let missTurn = -1;
  for (let turn = 0; turn < 1000 && (hitTurn < 0 || missTurn < 0); turn += 1) {
    const hit = shouldSampleTurn('sess-default', turn, 20);
    if (hit && hitTurn < 0) hitTurn = turn;
    if (!hit && missTurn < 0) missTurn = turn;
  }
  assert.ok(hitTurn >= 0 && missTurn >= 0, '1000 个轮次内应同时存在命中与未命中');

  // 默认配置（不传 sampleOneIn）
  const { dir: defaultDir } = freshDir();
  const defaultCollector = makeCollector(defaultDir);
  defaultCollector.handle(session('sess-default'), turnCall(missTurn, 'a', { k: missTurn }));
  defaultCollector.handle(session('sess-default'), turnEnd(missTurn, 'completed'));
  assert.deepEqual(listSignals(defaultDir), [], '默认抽样率下未命中的普通轮次不应写信号');
  defaultCollector.handle(session('sess-default'), turnCall(hitTurn, 'a', { k: hitTurn }));
  defaultCollector.handle(session('sess-default'), turnEnd(hitTurn, 'completed'));
  let signals = listSignals(defaultDir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].turn, hitTurn);
  assert.equal(signals[0].priority, 'normal');
  assert.equal(signals[0].sampled, true);
  assert.equal(signals[0].outcome, 'completed');
  assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 0, retries: 0 });

  // 非法 sampleOneIn 回退到 20（与默认行为一致）
  const { dir: fallbackDir } = freshDir();
  const fallbackCollector = makeCollector(fallbackDir, { sampleOneIn: 'not-a-number', maxSignals: 9999 });
  fallbackCollector.handle(session('sess-default'), turnCall(missTurn, 'a', { k: missTurn }));
  fallbackCollector.handle(session('sess-default'), turnEnd(missTurn, 'completed'));
  fallbackCollector.handle(session('sess-default'), turnCall(hitTurn, 'a', { k: hitTurn }));
  fallbackCollector.handle(session('sess-default'), turnEnd(hitTurn, 'completed'));
  signals = listSignals(fallbackDir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].turn, hitTurn);
  assert.equal(signals[0].priority, 'normal');
  assert.equal(signals[0].sampled, true);
});

// ---------------------------------------------------------------------------
// 5. outcome 映射
// ---------------------------------------------------------------------------

test('error / blocked / max-tokens / interrupted：一律写 high 信号，outcome 为对应枚举值', async () => {
  for (const kind of ['error', 'blocked', 'max-tokens', 'interrupted']) {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 1 });
    const s = session(`sess-${kind}`);
    collector.handle(s, turnCall(1, 'shell', { cmd: 'SECRET_ARG_TOKEN' }));
    collector.handle(s, turnEnd(1, kind, {
      reason: { message: 'SECRET_REASON_TEXT', code: 42 },
      data: { error: { message: 'SECRET_ERROR_PAYLOAD' } },
    }));
    const signals = listSignals(dir);
    assert.equal(signals.length, 1, `${kind} 应写一条信号`);
    assert.equal(signals[0].outcome, kind);
    assert.equal(signals[0].priority, 'high');
    assert.equal(signals[0].sampled, false, `${kind} 不应标记为抽样`);
    assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 0, retries: 0 });
    assertNoRaw(signals[0], ['SECRET']);
    const raw = await rawDiskText(dir);
    assert.equal(raw.includes('SECRET'), false, `${kind} 的磁盘内容不应包含原因原文`);
  }

  // 没有任何工具事件时，异常结束仍记录（features 全 0）
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  collector.handle(session('sess-error-zero'), turnEnd(0, 'error'));
  const signals = listSignals(dir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].turn, 0);
  assert.equal(signals[0].outcome, 'error');
  assert.equal(signals[0].priority, 'high');
  assert.equal(signals[0].sampled, false);
  assert.deepEqual(signals[0].features, { toolCalls: 0, toolFailures: 0, retries: 0 });
});

test('aborted / forked：无失败无重试不写；有失败或重试按 high 写并映射 outcome', async () => {
  // aborted，无失败：即使抽样率为 1 且有工具调用也不写
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 1 });
    const s = session('sess-aborted-clean');
    collector.handle(s, turnCall(1, 'a', {}));
    collector.handle(s, turnResult(1, false));
    collector.handle(s, turnEnd(1, 'aborted', { reason: { kind: 'aborted', subkind: 'user' } }));
    assert.deepEqual(listSignals(dir), []);
  }
  // forked，无失败：不写
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 1 });
    const s = session('sess-forked-clean');
    collector.handle(s, turnCall(1, 'a', {}));
    collector.handle(s, turnEnd(1, 'forked'));
    assert.deepEqual(listSignals(dir), []);
  }
  // aborted + 工具失败 → aborted / high
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 1 });
    const s = session('sess-aborted-fail');
    collector.handle(s, turnCall(1, 'a', {}));
    collector.handle(s, turnResult(1, true));
    collector.handle(s, turnEnd(1, 'aborted'));
    const signals = listSignals(dir);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].outcome, 'aborted');
    assert.equal(signals[0].priority, 'high');
    assert.equal(signals[0].sampled, false);
    assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 1, retries: 0 });
  }
  // aborted + 仅重试 → aborted / high
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 0 });
    const s = session('sess-aborted-retry');
    collector.handle(s, turnCall(1, 'a', { x: 1 }));
    collector.handle(s, turnCall(1, 'a', { x: 1 }));
    collector.handle(s, turnEnd(1, 'aborted'));
    const signals = listSignals(dir);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].outcome, 'aborted');
    assert.equal(signals[0].priority, 'high');
    assert.deepEqual(signals[0].features, { toolCalls: 2, toolFailures: 0, retries: 1 });
  }
  // forked + 工具失败 → unknown / high
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 1 });
    const s = session('sess-forked-fail');
    collector.handle(s, turnCall(1, 'a', {}));
    collector.handle(s, turnResult(1, true));
    collector.handle(s, turnEnd(1, 'forked'));
    const signals = listSignals(dir);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].outcome, 'unknown');
    assert.equal(signals[0].priority, 'high');
    assert.equal(signals[0].sampled, false);
    assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 1, retries: 0 });
  }
  // forked + 仅重试 → unknown / high
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 0 });
    const s = session('sess-forked-retry');
    collector.handle(s, turnCall(1, 'a', {}));
    collector.handle(s, turnCall(1, 'a', {}));
    collector.handle(s, turnEnd(1, 'forked'));
    const signals = listSignals(dir);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].outcome, 'unknown');
    assert.equal(signals[0].priority, 'high');
    assert.deepEqual(signals[0].features, { toolCalls: 2, toolFailures: 0, retries: 1 });
  }
});

test('未知 kind 与非法字段：一律跳过、不落盘、不抛错；后续合法轮次仍正常处理', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 1 });
  const s = session('sess-unknown');

  collector.handle(s, turnCall(1, 'a', {}));
  for (const bad of [
    turnEnd(1, 'exploded'),
    turnEnd(1, 'Completed'),
    turnEnd(1, 'cancelled'),
    turnEnd(1, ''),
    { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 42 } } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: {} } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: null } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: 'completed' } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: -1, reason: { kind: 'error' } } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: '1', reason: { kind: 'error' } } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: 1.5, reason: { kind: 'error' } } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: Number.NaN, reason: { kind: 'error' } } },
    { type: 'turn/end', seq: 1, time: 1, data: { turn: Number.MAX_SAFE_INTEGER + 1, reason: { kind: 'error' } } },
    { type: 'turn/end', seq: 1, time: 1, data: { reason: { kind: 'error' } } },
  ]) {
    assert.doesNotThrow(() => collector.handle(s, bad));
  }
  assert.deepEqual(listSignals(dir), [], '未知/非法 turn/end 不应写任何信号');

  // 下一轮合法事件仍可处理
  collector.handle(s, turnCall(2, 'a', {}));
  collector.handle(s, turnEnd(2, 'completed'));
  const signals = listSignals(dir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].turn, 2);
  assert.equal(signals[0].priority, 'normal');
  assert.equal(signals[0].sampled, true);
  assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 0, retries: 0 });
});

// ---------------------------------------------------------------------------
// 6. 防御性与容量边界
// ---------------------------------------------------------------------------

test('损坏/缺失 session、非对象事件与恶意 getter：不抛到外层，后续事件仍可处理', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 1 });
  const good = session('sess-robust');
  const validEvents = [turnCall(1, 'a', {}), turnEnd(1, 'completed')];

  const badSessions = [null, undefined, {}, { id: '' }, { id: 123 }, { id: null }, 'sess-string', 42, []];
  for (const badSession of badSessions) {
    for (const event of validEvents) {
      assert.doesNotThrow(() => collector.handle(badSession, event));
    }
  }
  const badEvents = [
    null, undefined, 'event', 42, [], {}, { type: 123, data: {} },
    { type: 'tool/call' }, { type: 'tool/call', data: null }, { type: 'tool/call', data: 'x' },
    { type: 'tool/call', data: { turn: '1', name: 'a', arguments: '{}' } },
    { type: 'tool/call', data: { turn: -1, name: 'a', arguments: '{}' } },
    { type: 'tool/call', data: { turn: 1.5, name: 'a', arguments: '{}' } },
    { type: 'tool/call', data: { turn: 1 } }, // 缺 name/arguments：按空值处理，不写原文
    { type: 'tool/result' }, { type: 'tool/result', data: null },
    { type: 'tool/result', data: { turn: 1 } },
    { type: 'tool/result', data: { turn: 1, message: null } },
    { type: 'turn/end' }, { type: 'turn/end', data: null },
    { type: 'turn/end', data: { turn: 1 } },
  ];
  for (const badEvent of badEvents) {
    assert.doesNotThrow(() => collector.handle(good, badEvent));
  }

  // 禁止读取的字段是抛错 getter：回调内部已吞掉，且不能影响后续事件
  const throwingTurn = { type: 'tool/call', data: {} };
  Object.defineProperty(throwingTurn.data, 'turn', { get() { throw new Error('SECRET_GETTER'); }, enumerable: true });
  assert.doesNotThrow(() => collector.handle(good, throwingTurn));
  assert.doesNotThrow(() => collector.handle(good, {
    type: 'turn/end',
    data: {
      turn: 1,
      reason: { kind: 'completed' },
      get error() { throw new Error('SECRET_TURN_END_ERROR_GETTER'); },
    },
  }));

  // 使用新会话验证采集器仍然可用（上面 turn 1 的零散事件不影响新会话）
  const fresh = session('sess-robust-after');
  collector.handle(fresh, turnCall(4, 'a', { ok: true }));
  collector.handle(fresh, turnEnd(4, 'completed'));
  const signals = listSignals(dir).filter((item) => item.session === 'sess-robust-after');
  assert.equal(signals.length, 1);
  assert.equal(signals[0].turn, 4);
  assert.equal(signals[0].priority, 'normal');
  assert.equal(signals[0].sampled, true);
  assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 0, retries: 0 });
  assert.equal((await rawDiskText(dir)).includes('SECRET'), false);
});

test('addSignal 抛错 / 返回已拒绝 Promise / 目录解析失败：静默丢弃，不抛错，状态仍重置', async () => {
  // 1) 第一次写入抛错：被吞掉；第二次正常写入，features 不继承失败轮次
  const calls = [];
  let attempts = 0;
  const fakeAdd = (dir, input, options) => {
    attempts += 1;
    if (attempts === 1) throw new Error('SECRET_STORE_FAILURE');
    calls.push({ dir, input: structuredClone(input), options: { ...options } });
    return { added: true, id: '0'.repeat(24), path: '', pruned: 0 };
  };
  const collector = createCollector({
    dir: 'C:/virtual/evolution',
    addSignal: fakeAdd,
    sampleOneIn: 1,
    maxSignals: 77,
    now: T0,
  });
  const s = session('sess-fake');
  collector.handle(s, turnCall(1, 'a', { secret: 'SECRET_ARG_TOKEN' }));
  assert.doesNotThrow(() => collector.handle(s, turnEnd(1, 'completed')));
  assert.equal(attempts, 1);
  assert.equal(calls.length, 0);

  collector.handle(s, turnCall(2, 'a', { secret: 'SECRET_ARG_TOKEN' }));
  collector.handle(s, turnEnd(2, 'completed'));
  assert.equal(attempts, 2);
  assert.equal(calls.length, 1);
  const [{ dir, input, options }] = calls;
  assert.equal(dir, 'C:/virtual/evolution');
  assert.deepEqual(options, { maxSignals: 77, now: T0 });
  // 只允许白名单字段；v/id/at 由演化库填；features 不含其他内容
  assert.deepEqual(Object.keys(input).sort(), [
    'features', 'kind', 'outcome', 'priority', 'sampled', 'session', 'source', 'turn',
  ]);
  assert.deepEqual(input, {
    source: 'dsh',
    kind: 'turn',
    session: 'sess-fake',
    turn: 2,
    outcome: 'completed',
    sampled: true,
    priority: 'normal',
    features: { toolCalls: 1, toolFailures: 0, retries: 0 },
  });
  assert.equal(JSON.stringify(input).includes('SECRET'), false);
  assert.equal('now' in options, true);

  // 2) 不传 now 时 options 里不出现 now 键
  const seenOptions = [];
  const collectorNoNow = createCollector({
    dir: 'C:/virtual/evolution',
    addSignal: (_dir, _input, options) => { seenOptions.push({ ...options }); return { added: true }; },
    sampleOneIn: 0,
    maxSignals: 5,
  });
  collectorNoNow.handle(session('sess-no-now'), turnEnd(1, 'error'));
  assert.deepEqual(seenOptions, [{ maxSignals: 5 }]);

  // 3) addSignal 返回已拒绝 Promise：不产生未处理拒绝
  let rejected = 0;
  const onUnhandled = () => { rejected += 1; };
  process.on('unhandledRejection', onUnhandled);
  const rejecting = createCollector({
    dir: 'C:/virtual/evolution',
    addSignal: () => Promise.reject(new Error('SECRET_REJECT')),
    sampleOneIn: 0,
  });
  assert.doesNotThrow(() => rejecting.handle(session('sess-reject'), turnEnd(1, 'error')));
  await new Promise((resolve) => setImmediate(resolve));
  process.removeListener('unhandledRejection', onUnhandled);
  assert.equal(rejected, 0, '已拒绝的写入 Promise 不应成为未处理拒绝');

  // 4) 目录解析抛错 / 返回空串：静默丢弃
  const throwingDir = createCollector({
    resolveDir: () => { throw new Error('SECRET_DIR_FAILURE'); },
    sampleOneIn: 0,
  });
  assert.doesNotThrow(() => throwingDir.handle(session('sess-dir'), turnEnd(1, 'error')));
  const emptyDir = createCollector({ resolveDir: () => '', addSignal: () => { throw new Error('不应调用'); }, sampleOneIn: 0 });
  assert.doesNotThrow(() => emptyDir.handle(session('sess-dir-empty'), turnEnd(1, 'error')));
});

test('会话状态有界（默认 256）：被淘汰的会话不再保留累计，后续写入仍正常', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  // 257 个会话各记录一次工具调用且都不结束
  for (let index = 1; index <= 257; index += 1) {
    collector.handle(session(`sess-lru-${index}`), turnCall(1, 'tool', { index }));
  }
  // sess-lru-2 仍在 256 个容量内：先结束它，计数保留
  collector.handle(session('sess-lru-2'), turnEnd(1, 'error'));
  // sess-lru-1 最先写入，已随 LRU 淘汰：计数归零
  collector.handle(session('sess-lru-1'), turnEnd(1, 'error'));

  const signals = listSignals(dir);
  assert.equal(signals.length, 2);
  const evicted = signals.find((item) => item.session === 'sess-lru-1');
  const retained = signals.find((item) => item.session === 'sess-lru-2');
  assert.deepEqual(evicted.features, { toolCalls: 0, toolFailures: 0, retries: 0 });
  assert.deepEqual(retained.features, { toolCalls: 1, toolFailures: 0, retries: 0 });
});

test('每轮调用指纹集合有界（128）：保留最近指纹、淘汰最早指纹', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  const s = session('sess-calls-cap');
  for (let index = 0; index < 150; index += 1) {
    collector.handle(s, turnCall(1, 'tool', { index }));
  }
  collector.handle(s, turnCall(1, 'tool', { index: 149 })); // 最近的指纹仍在 → 重试 1
  collector.handle(s, turnCall(1, 'tool', { index: 0 })); // 最早的指纹已被淘汰 → 不算重试，计为新调用
  collector.handle(s, turnEnd(1, 'completed'));

  const signals = listSignals(dir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].priority, 'high');
  assert.deepEqual(signals[0].features, { toolCalls: 152, toolFailures: 0, retries: 1 });
});

// ---------------------------------------------------------------------------
// 6b. 坏事件不得改动已有累计（独立审查回归）
// ---------------------------------------------------------------------------

test('坏 tool/call 整体跳过：缺失/非法 name 与 arguments、抛错 getter 不虚增计数或重试，也不替换当前轮', async () => {
  const rawCall = (data) => ({ type: 'tool/call', seq: 1, time: 1, data });
  const throwingName = rawCall({ turn: 1, arguments: '{}' });
  Object.defineProperty(throwingName.data, 'name', { get() { throw new Error('SECRET_NAME_GETTER'); }, enumerable: true });
  const throwingArgs = rawCall({ turn: 1, name: 'grep' });
  Object.defineProperty(throwingArgs.data, 'arguments', { get() { throw new Error('SECRET_ARG_GETTER'); }, enumerable: true });
  const throwingTurn = rawCall({ name: 'grep', arguments: '{}' });
  Object.defineProperty(throwingTurn.data, 'turn', { get() { throw new Error('SECRET_TURN_GETTER'); }, enumerable: true });
  const badCalls = [
    rawCall({ turn: 1 }), // 缺 name 与 arguments
    rawCall({ turn: 1, name: 'grep' }), // 缺 arguments
    rawCall({ turn: 1, arguments: '{}' }), // 缺 name
    rawCall({ turn: 1, name: 'grep', arguments: undefined }),
    rawCall({ turn: 1, name: 'grep', arguments: null }),
    rawCall({ turn: 1, name: 'grep', arguments: 123 }),
    rawCall({ turn: 1, name: 'grep', arguments: {} }),
    rawCall({ turn: 1, name: 'grep', arguments: ['{}'] }),
    rawCall({ turn: 1, name: 123, arguments: '{}' }),
    rawCall({ turn: 1, name: null, arguments: '{}' }),
    rawCall({ turn: 1, name: '', arguments: '{}' }),
    rawCall({ turn: 1, name: '   ', arguments: '{}' }),
    rawCall({ turn: 1, name: 'x'.repeat(257), arguments: '{}' }), // 超过 256 字符上限
    rawCall({ turn: 9, name: '', arguments: '{}' }), // 其他 turn 的坏调用同样不得切换当前轮
    rawCall({ turn: 9 }), // 其他 turn 的坏调用同样不得切换当前轮
    throwingName,
    throwingArgs,
    throwingTurn,
  ];

  // 1) 没有任何合法累计时：两个坏调用（如都缺 name/arguments）不能被当成两次相同指纹的重试
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 0 });
    const s = session('sess-bad-call');
    for (const bad of badCalls) assert.doesNotThrow(() => collector.handle(s, bad));
    // 若坏调用被计入（例如空指纹累计成 retries），这里会写出 high 信号；正确行为是不写。
    collector.handle(s, turnEnd(1, 'completed'));
    assert.deepEqual(listSignals(dir), [], '坏调用后合法完成的轮次不应出现虚增的重试/调用信号');
    // 后续合法事件仍正常：新一轮只含自己的 1 次调用
    collector.handle(s, turnCall(2, 'grep', { q: 1 }));
    collector.handle(s, turnEnd(2, 'error'));
    const signals = listSignals(dir);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].turn, 2);
    assert.equal(signals[0].outcome, 'error');
    assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 0, retries: 0 });
  }

  // 2) 抽样率为 1 时直接观察 features：坏调用不贡献 toolCalls/retries
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 1 });
    const s = session('sess-bad-call-sampled');
    for (const bad of badCalls) collector.handle(s, bad);
    collector.handle(s, turnEnd(1, 'completed'));
    const signals = listSignals(dir);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].priority, 'normal');
    assert.equal(signals[0].sampled, true);
    assert.deepEqual(signals[0].features, { toolCalls: 0, toolFailures: 0, retries: 0 });
  }

  // 3) 已有合法累计时：坏调用不增加 toolCalls、不污染 seenCalls，合法重复调用仍只计 1 次重试
  {
    const { dir } = freshDir();
    const collector = makeCollector(dir, { sampleOneIn: 0 });
    const s = session('sess-bad-call-existing');
    collector.handle(s, turnCall(1, 'grep', { q: 1 }));
    collector.handle(s, turnCall(1, 'grep', { q: 2 }));
    for (const bad of badCalls) collector.handle(s, bad);
    collector.handle(s, turnCall(1, 'grep', { q: 1 })); // 合法重复 → 恰好 1 次重试
    collector.handle(s, turnEnd(1, 'completed'));
    const signals = listSignals(dir);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].turn, 1);
    assert.equal(signals[0].priority, 'high');
    assert.equal(signals[0].sampled, false);
    assert.equal(signals[0].outcome, 'completed');
    assert.deepEqual(signals[0].features, { toolCalls: 3, toolFailures: 0, retries: 1 });
  }
});

test('工具名校验边界：1–256 字符的非空白字符串有效，257 字符整体跳过；arguments 空串是合法字符串', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  const s = session('sess-name-bound');
  collector.handle(s, turnCall(1, 'a', '{}')); // 合法 1 字符
  collector.handle(s, turnCall(1, 'x'.repeat(256), '{}')); // 合法 256 字符
  collector.handle(s, turnCall(1, 'a', '{}')); // 合法重复 → 重试 1
  collector.handle(s, turnCall(1, 'x'.repeat(257), '{}')); // 超长 → 整体跳过
  collector.handle(s, turnCall(1, 'x'.repeat(256), '{}')); // 合法重复 → 重试 2
  collector.handle(s, turnCall(1, 'a', '')); // 合法空字符串 arguments（与 '{}' 不同）→ 新调用
  collector.handle(s, turnCall(1, 'a', '')); // 合法重复 → 重试 3
  collector.handle(s, turnEnd(1, 'completed'));
  const signals = listSignals(dir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].priority, 'high');
  assert.deepEqual(signals[0].features, { toolCalls: 6, toolFailures: 0, retries: 3 });
  assert.equal(JSON.stringify(signals[0]).includes('xxx'), false, '工具名不落盘');
  assert.equal((await rawDiskText(dir)).includes('xxx'), false, '工具名不落盘');
});

test('坏 tool/result 不触碰状态：message 缺失/非法/抛错 getter 不清零已有累计、不切换当前轮', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  const s = session('sess-bad-result');
  collector.handle(s, turnCall(1, 'grep', { q: 1 }));

  const rawResult = (data) => ({ type: 'tool/result', seq: 2, time: 2, data });
  const throwingMessage = rawResult({ turn: 1 });
  Object.defineProperty(throwingMessage.data, 'message', { get() { throw new Error('SECRET_MESSAGE_GETTER'); }, enumerable: true });
  const throwingMessageOtherTurn = rawResult({ turn: 9 });
  Object.defineProperty(throwingMessageOtherTurn.data, 'message', { get() { throw new Error('SECRET_MESSAGE_GETTER'); }, enumerable: true });
  const throwingIsError = rawResult({ turn: 9, message: {} });
  Object.defineProperty(throwingIsError.data.message, 'isError', { get() { throw new Error('SECRET_ISERROR_GETTER'); }, enumerable: true });
  const badResults = [
    rawResult({ turn: 1 }), // 缺 message
    rawResult({ turn: 1, message: undefined }),
    rawResult({ turn: 1, message: null }),
    rawResult({ turn: 1, message: 'x' }),
    rawResult({ turn: 1, message: 42 }),
    rawResult({ turn: 1, message: ['isError'] }),
    // 换轮的坏 result：若在校验前切换轮次，会把当前 turn 1 替换成 turn 9（甚至带失败）
    rawResult({ turn: 9 }),
    rawResult({ turn: 9, message: null }),
    rawResult({ turn: 9, message: [] }),
    throwingMessage,
    throwingMessageOtherTurn,
    throwingIsError,
  ];
  for (const bad of badResults) assert.doesNotThrow(() => collector.handle(s, bad));
  assert.deepEqual(listSignals(dir), [], '未结束的轮次不落盘');

  // 已有累计（turn 1：toolCalls=1）未被清零、未被切轮：重复调用仍被识别
  collector.handle(s, turnCall(1, 'grep', { q: 1 })); // 重试 1，toolCalls=2
  // 合法失败结果在坏事件之后仍正常计数
  collector.handle(s, turnResult(1, true)); // toolFailures=1
  collector.handle(s, turnEnd(1, 'completed'));
  const signals = listSignals(dir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].turn, 1);
  assert.equal(signals[0].outcome, 'completed');
  assert.equal(signals[0].priority, 'high');
  assert.equal(signals[0].sampled, false);
  assert.deepEqual(signals[0].features, { toolCalls: 2, toolFailures: 1, retries: 1 });
  assert.equal((await rawDiskText(dir)).includes('SECRET'), false);
});

test('未知 kind / 非法 reason 的 turn/end 整体跳过：不清已有累计、不写信号，随后合法结束仍带原计数', async () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  const s = session('sess-unknown-keeps');
  collector.handle(s, turnCall(1, 'grep', { q: 1 }));
  collector.handle(s, turnResult(1, false));

  const rawEnd = (data) => ({ type: 'turn/end', seq: 9, time: 9, data });
  const throwingKind = rawEnd({ turn: 1, reason: {} });
  Object.defineProperty(throwingKind.data.reason, 'kind', { get() { throw new Error('SECRET_KIND_GETTER'); }, enumerable: true });
  const throwingKindOtherTurn = rawEnd({ turn: 7, reason: {} });
  Object.defineProperty(throwingKindOtherTurn.data.reason, 'kind', { get() { throw new Error('SECRET_KIND_GETTER'); }, enumerable: true });
  const throwingReason = rawEnd({ turn: 1 });
  Object.defineProperty(throwingReason.data, 'reason', { get() { throw new Error('SECRET_REASON_GETTER'); }, enumerable: true });
  const badEnds = [
    turnEnd(1, 'exploded'),
    turnEnd(1, 'cancelled'),
    turnEnd(1, 'Completed'),
    turnEnd(1, ''),
    rawEnd({ turn: 1, reason: { kind: 42 } }),
    rawEnd({ turn: 1, reason: { kind: null } }),
    rawEnd({ turn: 1, reason: {} }),
    rawEnd({ turn: 1, reason: null }),
    rawEnd({ turn: 1, reason: 'completed' }),
    rawEnd({ turn: 1, reason: ['completed'] }),
    rawEnd({ turn: 1 }),
    // 其他 turn 的未知/非法结束事件同样不得切换或重置 turn 1 的累计
    turnEnd(7, 'exploded'),
    turnEnd(7, 'cancelled'),
    rawEnd({ turn: 7, reason: {} }),
    rawEnd({ turn: 7, reason: null }),
    rawEnd({ turn: -1, reason: { kind: 'error' } }),
    rawEnd({ turn: '1', reason: { kind: 'error' } }),
    throwingKind,
    throwingKindOtherTurn,
    throwingReason,
  ];
  for (const bad of badEnds) assert.doesNotThrow(() => collector.handle(s, bad));
  assert.deepEqual(listSignals(dir), [], '未知或非法 turn/end 不应写出任何信号');

  // 已有累计仍在：turn 1 的重复调用仍被识别为重试
  collector.handle(s, turnCall(1, 'grep', { q: 1 })); // toolCalls=2, retries=1
  // 随后合法 error 结束：应带着保留的计数写出 high 信号，而不是零计数
  collector.handle(s, turnEnd(1, 'error'));
  let signals = listSignals(dir);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].turn, 1);
  assert.equal(signals[0].outcome, 'error');
  assert.equal(signals[0].priority, 'high');
  assert.equal(signals[0].sampled, false);
  assert.deepEqual(signals[0].features, { toolCalls: 2, toolFailures: 0, retries: 1 });

  // 合法结束之后状态已清空，后续轮次不受污染
  collector.handle(s, turnEnd(2, 'error'));
  signals = listSignals(dir);
  assert.equal(signals.length, 2);
  const next = signals.find((item) => item.turn === 2);
  assert.deepEqual(next.features, { toolCalls: 0, toolFailures: 0, retries: 0 });
});

test('坏 tool/call、坏 tool/result 与未知 turn/end 不触达 LRU：不会挤掉容量已满时的其他会话累计', () => {
  const { dir } = freshDir();
  const collector = makeCollector(dir, { sampleOneIn: 0 });
  for (let index = 1; index <= 256; index += 1) {
    collector.handle(session(`sess-fill-${index}`), turnCall(1, 'tool', { index }));
  }
  // 容量已满后，对一个新会话只投递坏事件（字段非法，不涉及 stale 判定）
  const intruder = session('sess-intruder');
  collector.handle(intruder, { type: 'tool/call', data: { turn: 1, name: '', arguments: '{}' } });
  collector.handle(intruder, { type: 'tool/call', data: { turn: 1, name: 'tool' } });
  collector.handle(intruder, { type: 'tool/result', data: { turn: 1, message: null } });
  collector.handle(intruder, { type: 'tool/result', data: { turn: 1 } });
  collector.handle(intruder, turnEnd(1, 'exploded'));
  collector.handle(intruder, { type: 'turn/end', data: { turn: 1, reason: { kind: 7 } } });

  // 若坏事件曾调用 touchSession，最旧的 sess-fill-1 已被挤出，这里会得到零计数；正确行为是保留原计数。
  collector.handle(session('sess-fill-1'), turnEnd(1, 'error'));
  collector.handle(session('sess-fill-2'), turnEnd(1, 'error'));
  const signals = listSignals(dir);
  assert.equal(signals.length, 2);
  assert.deepEqual(
    signals.find((item) => item.session === 'sess-fill-1').features,
    { toolCalls: 1, toolFailures: 0, retries: 0 },
    '容量已满时坏事件不应挤出最旧会话',
  );
  assert.deepEqual(
    signals.find((item) => item.session === 'sess-fill-2').features,
    { toolCalls: 1, toolFailures: 0, retries: 0 },
  );
  assert.equal(signals.some((item) => item.session === 'sess-intruder'), false);
});

// ---------------------------------------------------------------------------
// 7. Host 入口 apply 与监听器注册
// ---------------------------------------------------------------------------

function fakeCtx() {
  const listeners = new Map();
  return {
    listeners,
    on(name, listener) {
      const list = listeners.get(name) ?? [];
      list.push(listener);
      listeners.set(name, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
  };
}

function withAssetHome(home, fn) {
  const previous = process.env.AGENT_ASSET_HOME;
  process.env.AGENT_ASSET_HOME = home;
  let result;
  try {
    result = fn();
  } catch (error) {
    if (previous === undefined) delete process.env.AGENT_ASSET_HOME;
    else process.env.AGENT_ASSET_HOME = previous;
    throw error;
  }
  if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
    return result.finally(() => {
      if (previous === undefined) delete process.env.AGENT_ASSET_HOME;
      else process.env.AGENT_ASSET_HOME = previous;
    });
  }
  if (previous === undefined) delete process.env.AGENT_ASSET_HOME;
  else process.env.AGENT_ASSET_HOME = previous;
  return result;
}

test('apply：enabled:false 不注册；配置缺失安全；只注册 session/event 且返回 undefined', () => {
  for (const config of [{ enabled: false }, { enabled: false, sampleOneIn: 1, maxSignals: 5 }]) {
    const ctx = fakeCtx();
    assert.equal(apply(ctx, config), undefined);
    assert.equal(ctx.listeners.size, 0, 'enabled:false 不应调用 ctx.on');
  }
  for (const config of [undefined, null, {}, { sampleOneIn: 3 }, { enabled: true }]) {
    const ctx = fakeCtx();
    assert.equal(apply(ctx, config), undefined);
    assert.deepEqual([...ctx.listeners.keys()], ['session/event']);
    assert.equal(ctx.listeners.get('session/event').length, 1);
    // apply 不自行注销：监听器在 apply 返回后仍保持注册，交由宿主 fiber 清理
    assert.equal(ctx.listeners.get('session/event').length, 1);
  }
});

test('apply + AGENT_ASSET_HOME：按当前环境解析演化目录、默认抽样、禁用不写', async () => {
  const homeA = path.join(tempRoot, 'apply-home-a');
  const homeB = path.join(tempRoot, 'apply-home-b');
  const dirA = path.join(homeA, '.agents', 'local', 'evolution');
  const dirB = path.join(homeB, '.agents', 'local', 'evolution');
  assert.equal(evolutionDirFor(homeA), dirA);

  await withAssetHome(homeA, async () => {
    assert.equal(evolutionDirFor(), dirA);

    // 禁用上下文：不注册监听器，即使触发高优先级事件也不写
    const disabledCtx = fakeCtx();
    apply(disabledCtx, { enabled: false });
    assert.equal(disabledCtx.listeners.size, 0);

    // 默认配置（抽样 20）
    const ctx = fakeCtx();
    apply(ctx, undefined);
    const [listener] = ctx.listeners.get('session/event');

    let hitTurn = -1;
    let missTurn = -1;
    for (let turn = 0; turn < 1000 && (hitTurn < 0 || missTurn < 0); turn += 1) {
      const hit = shouldSampleTurn('sess-apply', turn, 20);
      if (hit && hitTurn < 0) hitTurn = turn;
      if (!hit && missTurn < 0) missTurn = turn;
    }
    assert.ok(hitTurn >= 0 && missTurn >= 0);

    const s = session('sess-apply');
    listener(s, turnCall(missTurn, 'read', { x: 1 }));
    listener(s, turnResult(missTurn, false));
    listener(s, turnEnd(missTurn, 'completed'));
    assert.deepEqual(listSignals(dirA), [], '未命中的普通轮次不写');

    listener(s, turnCall(hitTurn, 'read', { x: 1 }));
    listener(s, turnEnd(hitTurn, 'completed'));
    let signals = listSignals(dirA);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].session, 'sess-apply');
    assert.equal(signals[0].turn, hitTurn);
    assert.equal(signals[0].priority, 'normal');
    assert.equal(signals[0].sampled, true);
    assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 0, retries: 0 });

    // 切换 AGENT_ASSET_HOME 后，同一监听器写入新目录（不缓存目录）
    await withAssetHome(homeB, async () => {
      assert.equal(evolutionDirFor(), dirB);
      listener(session('sess-apply-b'), turnEnd(1, 'error'));
    });
    assert.equal(listSignals(dirB).length, 1, '切换环境后应写入新的演化目录');
    assert.equal(listSignals(dirB)[0].session, 'sess-apply-b');
    assert.equal(listSignals(dirA).length, 1, '原目录不应因环境切换而新增信号');

    // 真实 addSignal 的 options.now 透传：工厂显式 now 决定 at
    const fixed = '2026-05-05T05:05:05.000Z';
    const fixedCollector = createCollector({ dir: dirB, sampleOneIn: 0, now: fixed });
    fixedCollector.handle(session('sess-now'), turnEnd(1, 'error'));
    // 共享库把 options.now（Date 或带时区 ISO 字符串）用作缺省 at
    const nowSignal = listSignals(dirB).find((item) => item.session === 'sess-now');
    assert.equal(nowSignal.at, fixed);
  });
});

test('重复 turn/end：store 按 session+turn 幂等，不产生第二条信号', async () => {
  const home = path.join(tempRoot, 'apply-home-dup');
  const dir = path.join(home, '.agents', 'local', 'evolution');
  await withAssetHome(home, async () => {
    const ctx = fakeCtx();
    apply(ctx, { sampleOneIn: 1 });
    const [listener] = ctx.listeners.get('session/event');
    const s = session('sess-dup');
    listener(s, turnCall(3, 'tool', { a: 1 }));
    listener(s, turnResult(3, true));
    listener(s, turnEnd(3, 'error'));
    listener(s, turnEnd(3, 'error')); // 重复投递
    listener(s, turnEnd(3, 'error')); // 再来一次
    const signals = listSignals(dir);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].outcome, 'error');
    assert.equal(signals[0].priority, 'high');
    assert.equal(signals[0].sampled, false);
    assert.deepEqual(signals[0].features, { toolCalls: 1, toolFailures: 1, retries: 0 }, '首次写入的内容不应被重复事件覆盖');
    // 直接调用真实 addSignal 同一输入也返回 added:false（共享库幂等）
    const again = addSignal(dir, {
      source: 'dsh', kind: 'turn', session: 'sess-dup', turn: 3, outcome: 'error', sampled: false, priority: 'high',
      features: { toolCalls: 0, toolFailures: 0, retries: 0 },
    });
    assert.equal(again.added, false);
    assert.equal(again.id, signals[0].id);
    assert.equal(listSignals(dir).length, 1);
  });
});

// ---------------------------------------------------------------------------
// 8. 包结构与元数据
// ---------------------------------------------------------------------------

test('包结构：manifest、locale、docs、icon、patch 与 README 元数据完整且一致', async () => {
  const manifest = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'mooz-evolution-collector');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(manifest.private, true);
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.exports['.'], './index.js');
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json');
  assert.equal(manifest.exports['./icon'], './icon.svg');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.dependencies, undefined, '不应有第三方依赖');
  for (const entry of ['index.js', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg', 'README.md']) {
    assert.ok(manifest.files.includes(entry), `files 应包含 ${entry}`);
  }
  assert.ok(manifest.description.length > 20);
  // 定位：实验性故障索引、默认停用、只做计数
  assert.ok(manifest.description.includes('实验性'), 'package.json 描述应标明实验性');
  assert.ok(manifest.description.includes('默认停用'), 'package.json 描述应标明默认停用');
  assert.ok(manifest.description.includes('不含技能'), 'package.json 描述应说明不含技能/任务等额外信息');

  // locale：JSON 可解析、meta 完整；声明了 meta.detail 时文件必须存在
  for (const lang of ['en', 'zh']) {
    const locale = JSON.parse(await readFile(path.join(packageRoot, 'locale', `${lang}.json`), 'utf8'));
    assert.equal(typeof locale.meta.title, 'string');
    assert.equal(typeof locale.meta.description, 'string');
    assert.ok(locale.meta.title.trim().length > 0);
    assert.ok(locale.meta.description.trim().length > 10);
    if (locale.meta.detail !== undefined) {
      assert.match(locale.meta.detail, /\.md$/);
      assert.equal(existsSync(path.join(packageRoot, locale.meta.detail)), true, 'meta.detail 指向的文档必须存在');
    }
  }
  const en = JSON.parse(await readFile(path.join(packageRoot, 'locale', 'en.json'), 'utf8'));
  assert.equal(en.meta.title[0], en.meta.title[0].toUpperCase());
  // 英文标题句首大写（其余单词不应全大写，专有名词排除）
  const words = en.meta.title.split(/\s+/).slice(1).filter((word) => !['DSH', 'AI'].includes(word));
  for (const word of words) assert.notEqual(word, word.toUpperCase(), '英文标题应为句首大写');
  // 中英文标题/描述与「实验性、默认停用、只做计数」口径一致
  const zh = JSON.parse(await readFile(path.join(packageRoot, 'locale', 'zh.json'), 'utf8'));
  assert.ok(zh.meta.title.includes('实验性') && zh.meta.title.includes('默认停用'), '中文标题应标明实验性与默认停用');
  for (const needle of ['默认停用', '不能证明', '不会自动改进技能', '不含技能/任务标识、用户反馈或原文']) {
    assert.ok(zh.meta.description.includes(needle), `中文描述应包含：${needle}`);
  }
  assert.ok(en.meta.title.includes('Experimental') && en.meta.title.includes('off by default'), '英文标题应标明实验性与默认停用');
  for (const needle of [
    'off by default',
    'no skill or task identifiers, user feedback, or raw text',
    'cannot prove',
    'do not improve skills automatically',
  ]) {
    assert.ok(en.meta.description.includes(needle), `英文描述应包含：${needle}`);
  }

  const detail = await readFile(path.join(packageRoot, 'docs', 'DETAIL.md'), 'utf8');
  assert.ok(detail.length > 200);
  for (const needle of ['实验性', '默认停用', 'config.enabled', '不能证明', '不会自动改进技能']) {
    assert.ok(detail.includes(needle), `DETAIL 应说明：${needle}`);
  }

  const icon = await readFile(path.join(packageRoot, 'icon.svg'), 'utf8');
  assert.ok(Buffer.byteLength(icon, 'utf8') < 256 * 1024);
  assert.match(icon.trim(), /^<svg\b/);
  assert.ok(icon.includes('viewBox="0 0 64 64"'));
  assert.equal(/<script\b/i.test(icon), false);
  assert.equal(/\b(?:href|src)\s*=\s*["']https?:/i.test(icon), false);
  assert.equal(/\son\w+\s*=/i.test(icon), false, 'SVG 不应含事件处理器');

  const patch = await readFile(path.join(packageRoot, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /^\s*-\s*insert:\s*$/m);
  assert.match(patch, /^\s*-\s*id:\s*mooz-evolution-collector\s*$/m);
  assert.match(patch, /^\s*name:\s*mooz-evolution-collector\s*$/m);
  // 随包默认停用：enabled 必须为 false；sampleOneIn / maxSignals 数值保持不变
  const shippedEnabled = /^\s*enabled:\s*(true|false)\s*$/m.exec(patch);
  assert.ok(shippedEnabled, 'cordis.patch.yml 必须显式包含 enabled');
  assert.equal(shippedEnabled[1], 'false', '随包补丁必须默认停用（config.enabled: false）');
  assert.equal(/^\s*enabled:\s*true\s*$/m.test(patch), false, 'cordis.patch.yml 不应出现 enabled: true');
  assert.match(patch, /^\s*sampleOneIn:\s*20\s*$/m);
  assert.match(patch, /^\s*maxSignals:\s*200\s*$/m);
  for (const needle of ['实验性', '默认关闭', '故障索引', '不是技能质量证据', '自动进化']) {
    assert.ok(patch.includes(needle), `patch 注释应说明：${needle}`);
  }
  // 用随包配置值驱动 apply：默认停用 = 不注册监听器、不采集
  const shippedCtx = fakeCtx();
  apply(shippedCtx, { enabled: shippedEnabled[1] === 'true', sampleOneIn: 20, maxSignals: 200 });
  assert.equal(shippedCtx.listeners.size, 0, '随包默认配置不应注册 session/event 监听器');

  const readme = await readFile(path.join(packageRoot, 'README.md'), 'utf8');
  for (const needle of ['只有三个字段', 'turn/end', 'sampleOneIn', 'enabled: false', '回滚', '验证', '不调用 AI', '幂等']) {
    assert.ok(readme.includes(needle), `README 应说明：${needle}`);
  }
  assert.ok(readme.includes('当前验证边界'), 'README 应如实写明验证边界');
  // 新口径：实验性、默认停用、只做故障索引，不是技能质量证据，也不代表自动改进
  for (const needle of [
    '实验性轮次故障索引',
    '默认停用',
    '不是技能质量证据',
    '不能证明某个技能有效',
    '不会自动改进技能',
    '不会生成经验或复盘条目',
    '用户反馈',
    '**不包含**：技能或任务标识、用户反馈',
    '`toolCalls` / `toolFailures` / `retries` 三个计数',
    '安装不会开始采集',
    '显式设为 `true`',
    '0.3.0-rc.4',
    '当前本机',
  ]) {
    assert.ok(readme.includes(needle), `README 应说明：${needle}`);
  }
  assert.equal(readme.includes('默认 `enabled: true`'), false, 'README 不应再声称随包默认启用');
  assert.equal(/默认\s*enabled:\s*true/.test(readme), false, 'README 不应出现默认启用配置');
  // 回滚说明必须区分：set_plugin 只能按 target/enabled 停用整个插件，不能修改 config；改 config 走 DSH 配置/补丁流程
  for (const needle of [
    'set_plugin(target=<entryId>, enabled=false)',
    '不能修改 `config`',
    'list_plugins',
    'list_bundles',
    'remove_bundle',
    'application` / `nextStep`',
  ]) {
    assert.ok(readme.includes(needle), `README 回滚说明应包含：${needle}`);
  }
  assert.equal(
    readme.includes('保存/重载插件行（`plugin_manager` 的 `set_plugin`）'),
    false,
    'README 不应声称 set_plugin 能修改 config',
  );

  // 入口源码边界守卫：零第三方依赖、不直接做文件/网络/子进程操作、不重入 append
  const source = await readFile(path.join(packageRoot, 'index.js'), 'utf8');
  assert.ok(source.includes("'../../../scripts/lib/evolution-store.mjs'"), '入口应引用约定的共享演化库相对路径');
  assert.ok(source.includes('export function apply(ctx, config)'));
  assert.ok(source.includes('export function createCollector'));
  assert.equal(/from\s+['"](?!node:crypto|\.\.\/\.\.\/\.\.\/scripts\/lib\/evolution-store\.mjs)/.test(source), false, '入口不应引入其他依赖');
  assert.equal(/\bnode:(?:fs|http|https|net|tls|child_process|worker_threads)\b/.test(source), false);
  assert.equal(/\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(/.test(source), false);
  assert.equal(/\.append\s*\(/.test(source), false, '入口不应调用任何 append');
  assert.ok(source.includes('writeSignal(dir, input, writeOptions)'), '入口只应通过注入的写入函数（缺省委托共享库）写入');
});
