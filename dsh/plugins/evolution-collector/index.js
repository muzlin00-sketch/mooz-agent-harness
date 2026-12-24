/**
 * mooz-evolution-collector —— DSH 轮次级结果采集器（Host-only 插件）。
 *
 * 职责：在内存中按 session + turn 累计工具调用次数、工具失败次数与重复调用次数；
 * 只在 `turn/end` 时向共享演化库提交一条最小化的结果信号。普通成功轮次按
 * `sampleOneIn` 做确定性抽样，异常轮次与带失败/重试的轮次直接记为高优先级。
 *
 * 数据边界：
 *   - 只读取事件里的 turn / tool name / 工具调用 arguments（仅用于哈希）、
 *     message.isError、reason.kind；绝不读取消息 content、工具输出、error 文本、meta、cwd。
 *   - 不落盘 arguments、错误信息、会话内容、路径或时间戳原文；内存里只保留哈希指纹与计数。
 *   - 不调用任何模型或网络服务，不修改会话，不调用 session.append，不新增事件类型。
 *   - 写入失败、字段缺失或结构异常一律静默丢弃，异常绝不冒泡到 `session/event` 总线。
 *
 * 共享演化库：
 *   - 契约来源：`../../../scripts/lib/evolution-store.mjs` 导出 `evolutionDirFor` 与 `addSignal`。
 *   - 该模块缺失或加载失败时，本插件仍可被加载，只是不会写入任何信号。
 */
import { createHash } from 'node:crypto';

/** 默认抽样分母：约 5% 的正常成功轮次被记录。 */
const DEFAULT_SAMPLE_ONE_IN = 20;
/** `sampleOneIn` 允许上限（含 0 表示关闭抽样）。 */
const MAX_SAMPLE_ONE_IN = 100000;
/** 默认保留的信号条数上限（交给演化库裁剪）。 */
const DEFAULT_MAX_SIGNALS = 200;
/** `maxSignals` 允许上限。 */
const MAX_SIGNALS_LIMIT = 2000;
/** 每个会话最多持有的轮次累计状态数（LRU）。 */
const DEFAULT_MAX_SESSIONS = 256;
const MAX_SESSIONS_LIMIT = 4096;
/** 每轮最多记忆的不同调用指纹数量，超出后淘汰最早的指纹。 */
const MAX_CALL_KEYS = 128;
/** 合法的工具名长度上限（字符）；空串、纯空白或超长 name 都视为坏 tool/call，整体跳过。 */
const MAX_TOOL_NAME_LENGTH = 256;
/** 采集白名单内的轮次结束原因；白名单之外的 kind 一律视为未知事件，不清累计、不触 LRU、不写信号。 */
const KNOWN_TURN_END_KINDS = new Set([
  'completed', 'error', 'blocked', 'max-tokens', 'interrupted', 'aborted', 'forked',
]);
/** 抽样时每段取出 6 字节（48 位）作为无符号整数；32 字节摘要共 5 段。 */
const SAMPLE_CHUNK_BYTES = 6;
const TWO_POW_48 = 2 ** 48;
/** 拒绝采样的最大重试轮数；rate ≤ 100000 时单轮接受概率 > 0.99999999，实际不会用尽。 */
const SAMPLE_MAX_ROUNDS = 8;

// ---------------------------------------------------------------------------
// 共享演化库：按契约路径延迟加载；缺失或故障时退化为空实现。
// ---------------------------------------------------------------------------

let store = null;
try {
  store = await import('../../../scripts/lib/evolution-store.mjs');
} catch {
  store = null;
}

/** 默认演化目录：交给共享库按当前环境（AGENT_ASSET_HOME / home）解析。 */
function defaultResolveDir() {
  if (store === null || typeof store.evolutionDirFor !== 'function') return null;
  return store.evolutionDirFor();
}

/** 默认写入：直接委托共享库的 addSignal。 */
function defaultAddSignal(dir, input, options) {
  if (store === null || typeof store.addSignal !== 'function') return null;
  return store.addSignal(dir, input, options);
}

// ---------------------------------------------------------------------------
// 配置与抽样辅助
// ---------------------------------------------------------------------------

/** 取 [min, max] 内的安全整数，否则回退默认值（字符串、小数、NaN、Infinity 均视为非法）。 */
function boundedInt(value, fallback, min, max) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

/**
 * 规范化插件配置。缺失或非对象配置按默认值处理；
 * `enabled` 仅当显式等于 `false` 时关闭；`sampleOneIn` / `maxSignals` 非法或越界时回退默认值。
 */
export function normalizeConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {};
  return {
    enabled: raw.enabled !== false,
    sampleOneIn: boundedInt(raw.sampleOneIn, DEFAULT_SAMPLE_ONE_IN, 0, MAX_SAMPLE_ONE_IN),
    maxSignals: boundedInt(raw.maxSignals, DEFAULT_MAX_SIGNALS, 1, MAX_SIGNALS_LIMIT),
  };
}

/**
 * 确定性抽样：对 `${sessionId}:${turn}` 做 sha256，取 48 位无符号整数并用拒绝采样消除取模偏置。
 * 同一 session + turn 在任何进程、任何时刻的结果一致；sampleOneIn 为 0 时永不命中，为 1 时必命中。
 */
export function shouldSampleTurn(sessionId, turn, sampleOneIn = DEFAULT_SAMPLE_ONE_IN) {
  const rate = boundedInt(sampleOneIn, DEFAULT_SAMPLE_ONE_IN, 0, MAX_SAMPLE_ONE_IN);
  if (rate === 0) return false;
  if (rate === 1) return true;

  const seed = `${String(sessionId)}:${String(turn)}`;
  // 只接受 [0, span) 内的值：每个余数出现的次数完全相同。
  const span = Math.floor(TWO_POW_48 / rate) * rate;
  for (let round = 0; round < SAMPLE_MAX_ROUNDS; round += 1) {
    const digest = createHash('sha256').update(round === 0 ? seed : `${seed}#${round}`).digest();
    for (let offset = 0; offset + SAMPLE_CHUNK_BYTES <= digest.length; offset += SAMPLE_CHUNK_BYTES) {
      const value = digest.readUIntBE(offset, SAMPLE_CHUNK_BYTES);
      if (value < span) return value % rate === 0;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 事件解析辅助
// ---------------------------------------------------------------------------

/** 读取合法 turn：必须是 ≥ 0 的安全整数；否则返回 null（调用方跳过该事件）。 */
function readTurn(data) {
  const turn = data.turn;
  return typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0 ? turn : null;
}

/**
 * 严格读取并校验一次 tool/call，全部通过后才计算内存指纹并返回 { turn, key }：
 *   - turn 为 ≥ 0 的安全整数；
 *   - name 为 1–256 字符的非空白字符串；
 *   - arguments 为字符串（真实无参调用为 '{}'，也允许空串，但 null / undefined / 对象一律非法）。
 * 任何一项缺失或不符都返回 null，调用方据此在触碰会话状态/LRU 之前整体跳过该事件。
 * 指纹 = sha256(JSON.stringify([name, arguments]))；arguments 原文与工具名都不会写入状态或磁盘。
 */
function readToolCall(data) {
  const turn = readTurn(data);
  if (turn === null) return null;
  const name = data.name;
  if (typeof name !== 'string') return null;
  if (name.length === 0 || name.length > MAX_TOOL_NAME_LENGTH) return null;
  if (name.trim().length === 0) return null;
  const args = data.arguments;
  if (typeof args !== 'string') return null;
  const key = createHash('sha256').update(JSON.stringify([name, args])).digest('hex');
  return { turn, key };
}

/**
 * 严格读取并校验一次 tool/result，全部通过后才返回 { turn, failed }：
 *   - turn 为 ≥ 0 的安全整数；
 *   - message 为非 null、非数组的对象；缺失/null/非对象/数组都视为坏事件，整体跳过；
 *   - 失败判据只有 message.isError === true；缺省或其他值都只是「非失败结果」，不是 bad result。
 * 在触碰会话状态之前就读出 isError，因此读取抛错（getter）或非法 message 都不会重置/切换轮次。
 */
function readToolResult(data) {
  const turn = readTurn(data);
  if (turn === null) return null;
  const message = data.message;
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return null;
  const failed = message.isError === true;
  return { turn, failed };
}

/**
 * 严格读取并校验一次 turn/end，全部通过后才返回 { turn, kind }：
 *   - turn 为 ≥ 0 的安全整数；
 *   - reason 为非 null、非数组的对象；
 *   - reason.kind 必须是白名单内的已知结束原因（completed / error / blocked / max-tokens /
 *     interrupted / aborted / forked）。
 * 未知 kind、缺失字段或类型不符时返回 null，调用方在触碰状态之前整体跳过：
 * 不清空已有累计、不访问 LRU、不写任何信号，后续合法 turn/end 仍按保留的计数处理。
 */
function readTurnEnd(data) {
  const turn = readTurn(data);
  if (turn === null) return null;
  const reason = data.reason;
  if (reason === null || typeof reason !== 'object' || Array.isArray(reason)) return null;
  const kind = reason.kind;
  if (typeof kind !== 'string' || !KNOWN_TURN_END_KINDS.has(kind)) return null;
  return { turn, kind };
}

/**
 * 根据 turn 结束原因决定是否写入以及写入什么。
 * 返回 null 表示本轮不写任何信号。outcome 只可能是演化库白名单中的值。
 */
function decideOutcome(kind, features, sessionId, turn, sampleOneIn) {
  const hasFailure = features.toolFailures > 0 || features.retries > 0;
  switch (kind) {
    case 'completed':
      // 正常完成且无失败/重试：只按抽样写 normal 信号，未命中则什么都不写。
      if (hasFailure) return { outcome: 'completed', priority: 'high', sampled: false };
      return shouldSampleTurn(sessionId, turn, sampleOneIn)
        ? { outcome: 'completed', priority: 'normal', sampled: true }
        : null;
    case 'error':
    case 'blocked':
    case 'max-tokens':
    case 'interrupted':
      // 异常结束一律记高优先级，与工具计数无关。
      return { outcome: kind, priority: 'high', sampled: false };
    case 'aborted':
      // 主动取消 / 父级取消 / 释放等不视为缺陷，只有伴随失败或重试才记录。
      return hasFailure ? { outcome: 'aborted', priority: 'high', sampled: false } : null;
    case 'forked':
      // 分叉本身不是缺陷；有失败或重试时按 unknown 记高优先级。
      return hasFailure ? { outcome: 'unknown', priority: 'high', sampled: false } : null;
    default:
      // 未知原因不猜、不落盘。
      return null;
  }
}

// ---------------------------------------------------------------------------
// 采集器工厂
// ---------------------------------------------------------------------------

/**
 * 创建采集器。默认供 `apply` 使用；测试可注入 `dir` / `addSignal` / `now`。
 *
 * @param {object} [options]
 * @param {string} [options.dir] 演化目录；缺省时每次写入前调用 `evolutionDirFor()` 解析。
 * @param {() => string} [options.resolveDir] 目录解析函数（未提供 `dir` 时生效；缺省委托 `evolutionDirFor()`）。
 * @param {(dir: string, input: object, opts: object) => unknown} [options.addSignal] 写入函数，缺省为共享库实现。
 * @param {number|Function} [options.now] 透传给演化库的 `now`（缺省不传，由演化库取当前时间）。
 * @param {number} [options.sampleOneIn] 正常轮次抽样分母，0..100000，非法回退 20。
 * @param {number} [options.maxSignals] 演化库保留上限，1..2000，非法回退 200。
 * @param {number} [options.maxSessions] 内存中会话状态上限，默认 256（仅测试/调优用，不经插件配置暴露）。
 * @returns {{ handle: (session: unknown, event: unknown) => void }}
 */
export function createCollector(options = {}) {
  const raw = options !== null && typeof options === 'object' ? options : {};
  const { sampleOneIn, maxSignals } = normalizeConfig(raw);
  const maxSessions = boundedInt(raw.maxSessions, DEFAULT_MAX_SESSIONS, 1, MAX_SESSIONS_LIMIT);
  const resolveDir = typeof raw.dir === 'string' && raw.dir.length > 0
    ? () => raw.dir
    : typeof raw.resolveDir === 'function'
      ? raw.resolveDir
      : defaultResolveDir;
  const writeSignal = typeof raw.addSignal === 'function' ? raw.addSignal : defaultAddSignal;
  const hasNow = raw.now !== undefined;
  const now = raw.now;

  /** sessionId -> { current: null | { turn, toolCalls, toolFailures, retries, seenCalls: Set<string> } } */
  const sessions = new Map();

  /** 取会话状态并刷新 LRU 次序；超出上限时淘汰最久未活动的会话。 */
  function touchSession(sessionId) {
    let state = sessions.get(sessionId);
    if (state !== undefined) {
      sessions.delete(sessionId);
    } else {
      state = { current: null };
    }
    sessions.set(sessionId, state);
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    return state;
  }

  /** 取当前轮次累计；turn 改变（或尚无累计）时丢弃旧累计并重新开始。 */
  function currentTurn(state, turn) {
    if (state.current === null || state.current.turn !== turn) {
      state.current = { turn, toolCalls: 0, toolFailures: 0, retries: 0, seenCalls: new Set() };
    }
    return state.current;
  }

  /** 提交一条信号；任何异常或缺失依赖都在此吞掉，不影响调用方。 */
  function emit(sessionId, turn, decision, features) {
    try {
      const dir = resolveDir();
      if (typeof dir !== 'string' || dir.length === 0) return;
      // 仅传递演化库白名单内的字段；at / id / v 由演化库填充。
      const input = {
        source: 'dsh',
        kind: 'turn',
        session: sessionId,
        turn,
        outcome: decision.outcome,
        sampled: decision.sampled,
        priority: decision.priority,
        features: {
          toolCalls: features.toolCalls,
          toolFailures: features.toolFailures,
          retries: features.retries,
        },
      };
      const writeOptions = hasNow ? { maxSignals, now } : { maxSignals };
      const result = writeSignal(dir, input, writeOptions);
      // 共享库是同步函数；若注入的写入函数返回 Promise，只静默吞掉其拒绝，不阻塞事件回调。
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        result.then(undefined, () => {});
      }
    } catch {
      // 写入失败静默丢弃：不记录原始数据、不输出日志、不向会话总线冒泡。
    }
  }

  /**
   * 处理一条 `session/event`。同步返回，绝不抛出。
   * 只关心 tool/call、tool/result、turn/end 三类事件；其余事件（含 user/assistant 消息）直接忽略。
   */
  function handle(session, event) {
    try {
      const sessionId = session !== null && typeof session === 'object' ? session.id : undefined;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      if (event === null || typeof event !== 'object') return;
      const type = event.type;
      const data = event.data;
      if (data === null || typeof data !== 'object') return;

      if (type === 'tool/call') {
        // 先完成全部读取/校验/指纹计算，再触碰任何状态：坏调用不会虚增计数、不会污染 seenCalls，
        // 也不会刷新 LRU 或替换当前轮次；字段 getter 抛错时由外层 catch 丢弃且不留下半更新。
        const call = readToolCall(data);
        if (call === null) return;
        const state = touchSession(sessionId);
        // 当前轮次之后又收到更旧 turn 的迟到事件：忽略，避免回退累计。
        if (state.current !== null && call.turn < state.current.turn) return;
        const current = currentTurn(state, call.turn);
        current.toolCalls += 1;
        if (current.seenCalls.has(call.key)) {
          // 同 name + 同 arguments 再次出现：记一次重试，只保留计数。
          current.retries += 1;
          return;
        }
        current.seenCalls.add(call.key);
        if (current.seenCalls.size > MAX_CALL_KEYS) {
          // 有界集合：淘汰最早的指纹，只保留最近调用，内存不随轮次长度增长。
          const oldest = current.seenCalls.values().next().value;
          current.seenCalls.delete(oldest);
        }
        return;
      }

      if (type === 'tool/result') {
        // 与 tool/call 相同：先校验并读出失败位，再触碰状态；坏 result 不影响已有累计与当前轮次。
        const result = readToolResult(data);
        if (result === null) return;
        const state = touchSession(sessionId);
        if (state.current !== null && result.turn < state.current.turn) return;
        const current = currentTurn(state, result.turn);
        if (result.failed) current.toolFailures += 1;
        return;
      }

      if (type === 'turn/end') {
        // 先校验 turn/reason 与 kind 白名单，再触碰状态：未知或非法结束事件不清累计、不触 LRU、不写信号。
        const end = readTurnEnd(data);
        if (end === null) return;
        const state = touchSession(sessionId);
        // 比当前活跃轮次更旧的结束事件属于迟到事件：忽略，避免用零计数写出误导性信号。
        if (state.current !== null && end.turn < state.current.turn) return;
        const matched = state.current !== null && state.current.turn === end.turn ? state.current : null;
        const features = matched !== null
          ? { toolCalls: matched.toolCalls, toolFailures: matched.toolFailures, retries: matched.retries }
          : { toolCalls: 0, toolFailures: 0, retries: 0 };

        // 先结束并清空本轮累计，再尝试写入：写入失败或跳过也不会把计数带入下一轮。
        if (state.current !== null && state.current.turn <= end.turn) state.current = null;

        const decision = decideOutcome(end.kind, features, sessionId, end.turn, sampleOneIn);
        if (decision === null) return;
        emit(sessionId, end.turn, decision, features);
      }
      // 其他事件类型（user/message、assistant/message 等）不读取、不处理。
    } catch {
      // 字段缺失、类型异常或内部错误一律静默丢弃，保证回调不向会话事件总线抛出。
    }
  }

  return { handle };
}

// ---------------------------------------------------------------------------
// DSH Host 插件入口
// ---------------------------------------------------------------------------

/**
 * 注册 `session/event` 监听器。监听器的注销由 Cordis fiber 自动管理（ctx.on 自动随插件卸载清理），
 * 因此本函数不保存或返回额外的清理句柄。
 *
 * @param {{ on: (name: string, listener: (session: unknown, event: unknown) => void) => unknown }} ctx
 * @param {object} [config]
 */
export function apply(ctx, config) {
  let collector;
  try {
    const options = normalizeConfig(config);
    if (!options.enabled) return;
    collector = createCollector(options);
  } catch {
    return;
  }
  // session/event 是 post-commit 的同步 fire-and-forget 通知；handle 内部已整体 try/catch 且只做内存累计。
  ctx.on('session/event', (session, event) => {
    try {
      collector.handle(session, event);
    } catch {
      // handle 自身已兜底；这里再包一层，确保监听器回调本身永远不会向外抛出。
    }
  });
}
