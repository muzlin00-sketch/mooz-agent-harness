# 实验性轮次故障索引 · 设计说明

> 当前定位：**实验性、默认停用的故障索引**。随包 `cordis.patch.yml` 的 `config.enabled` 为 `false`，安装后不采集；只有在 profile 配置/补丁里显式把 `config.enabled` 设为 `true` 并重载后才采集。信号只保存轮次级白名单计数，不含技能/任务标识、用户反馈或原文，不能证明技能有效，也不会自动改进技能，不是自动进化流程。采集实现未变，仅随包默认配置、元数据与文档按新定位调整。

本文件是 `mooz-evolution-collector` 的扩展设计说明。按 DSH 文档，未声明 `meta.detail` 时插件详情页回退到上级目录的 `README.md`；本包 `locale/*.json` 未声明 `meta.detail`，本文件不作为详情页文档，实际渲染需安装后核对。安装、验证与回滚步骤见 `README.md`。

## 目标

作为实验性故障索引，为排查「哪些轮次出现了工具失败、重复调用或异常结束」提供低噪声的轮次级计数原料：只标记哪些会话轮次结束得不正常、哪些轮次里工具调用出现了失败或重复，以及一小部分正常轮次作为对照。v1 刻意不记录文本、技能或任务标识、用户反馈，不做归因、不调用模型，也不写正式库；它不能证明任何技能有效，也不会自动改进技能。

## 事件与数据流

```text
session/event (session, event)
  ├─ tool/call   → 先校验 turn/name/arguments 并算指纹，再在内存累计：toolCalls++；命中 seenCalls 则 retries++
  ├─ tool/result → 先校验 turn/message 并读出 isError，再在内存累计：isError === true 则 toolFailures++
  └─ turn/end    → 先校验 turn/reason 且 kind 在白名单内，再取本轮计数 → 判定 → addSignal(dir, input, { maxSignals, now? })
                    → 无论是否写入，先清空该会话的当前轮次状态
```

- `session/event` 是 post-commit 的同步通知，回调抛出异常不会回滚会话日志，但仍会被会话存储捕获并告警。因此 `handle` 整体包在 `try/catch` 中，且只做内存计数与至多一次同步写入。
- 插件不读取 `event.seq`、`event.time`，也不读取 `data.step`、`data.callId`、`data.meta`、`data.error`。`tool/result` 与 `tool/call` 的关联只用于统计，不需要 callId。
- 校验先于一切状态更新：`tool/call` 要求 `turn` 为 ≥ 0 的安全整数、`name` 为 1–256 字符的非空白字符串、`arguments` 为字符串（真实无参调用为 `'{}'`；空串也是合法字符串，`null` / `undefined` / 对象 / 数组一律非法）；`tool/result` 要求 `turn` 合法、`message` 为非 `null` 的非数组对象，且只以 `message.isError === true` 计失败（缺省、`false`、`'true'`、`1` 等都只是非失败结果）；`turn/end` 要求 `turn` 合法、`reason` 为非 `null` 的非数组对象、`kind` 属于已识别白名单（`completed` / `error` / `blocked` / `max-tokens` / `interrupted` / `aborted` / `forked`）。
- 任一字段缺失、类型不符或字段读取抛错（getter）时，该事件在触碰会话状态之前整体跳过：不增加或清零计数、不写入 `seenCalls`、不新建/切换/清空轮次、不刷新 LRU，也不写信号；后续合法事件照常处理。非法 `tool/call` 不会被折算成空指纹而误计为重试。

## 状态机（每会话）

```text
current = null
每条 tool/call、tool/result、turn/end 先完整读取并校验所需字段：
    tool/call 校验 turn / name / arguments 并算指纹；其余两类校验 turn 与各自字段及白名单
    任一失败 → 直接忽略（不触碰状态、不刷新 LRU）
tool/call|tool/result(turn=T):
    若 current 非空且 T < current.turn → 忽略（旧 turn 迟到事件）
    若 current 为空或 current.turn !== T → current = 新建(T)（丢弃旧累计）
    累加计数
turn/end(turn=T):
    若 current 非空且 T < current.turn → 忽略（旧 turn 迟到事件）
    matched = current?.turn === T ? current : 空计数
    若 current 非空且 current.turn <= T → current = null
    按 matched 与已校验的 reason.kind 判定 → 可能 emit
```

- 会话状态用 `Map` 保存，`get` 命中后重新插入以维持 LRU 次序；超过 256 个会话时删除最久未活动的键。
- 每轮的 `seenCalls` 是容量 128 的指纹集合，超出时删除最早加入的指纹。
- 进程重启后内存状态清零，这不影响已落盘信号（信号在 `turn/end` 时已经写入）。

## 判定矩阵

| 结束原因 `kind` | 有 `toolFailures` 或 `retries` | 写入 | `outcome` | `priority` | `sampled` |
| --- | --- | --- | --- | --- | --- |
| `completed` | 否，且抽样命中 | 是 | `completed` | `normal` | `true` |
| `completed` | 否，且未抽中 | 否 | — | — | — |
| `completed` | 是 | 是 | `completed` | `high` | `false` |
| `error` | 任意 | 是 | `error` | `high` | `false` |
| `blocked` | 任意 | 是 | `blocked` | `high` | `false` |
| `max-tokens` | 任意 | 是 | `max-tokens` | `high` | `false` |
| `interrupted` | 任意 | 是 | `interrupted` | `high` | `false` |
| `aborted` | 否 | 否 | — | — | — |
| `aborted` | 是 | 是 | `aborted` | `high` | `false` |
| `forked` | 否 | 否 | — | — | — |
| `forked` | 是 | 是 | `unknown` | `high` | `false` |
| 其他/未知 | 任意 | 否 | — | — | — |

该矩阵只决定计数信号的结果分类与优先级，不评价技能或任务质量。`aborted` 涵盖主动取消、父级取消、释放、旧版与 hook 触发的取消（只读 `reason.kind`，不读取子原因）。`forked` 在无失败/重试时不写；有失败/重试时白名单中没有 `forked`，安全映射为 `unknown`。

## 抽样实现

```text
rate = sampleOneIn
rate = 0 → 永不命中；rate = 1 → 必命中
seed = `${sessionId}:${turn}`
span = floor(2^48 / rate) * rate
循环：对 seed（后续轮次追加 #round）做 sha256，按 6 字节切成 5 个 48 位整数，
      取第一个 < span 的值，命中条件为 value % rate === 0
```

拒绝采样消除了直接取模对较小余数的偏置；`rate ≤ 100000` 时单轮被接受的概率大于 0.99999999，最多 8 轮的重试上限只是防御性兜底。抽样只依赖会话 id 与轮次号，不依赖进程随机数、时间或配置以外的状态，因此可复现。

## 写入契约与失败处理

- 写入调用：`addSignal(dir, { source, kind, session, turn, outcome, sampled, priority, features }, { maxSignals, now? })`。`now` 仅在 `createCollector` 收到显式 `now` 选项时透传（供测试使用），`apply` 从不传 `now`。
- `dir` 每次写入前由 `resolveDir()` 解析：优先使用工厂的 `dir` 参数，其次 `resolveDir` 函数，最后 `evolutionDirFor()`（读取当前 `AGENT_ASSET_HOME` 或用户 home）。
- 共享库模块通过顶层 `await import(...)` 加载，失败时 `store = null`，`apply` 仍能成功注册（若当时 `config.enabled` 为 `true`），`handle` 在写入阶段发现无可用库便直接返回。
- `addSignal` 同步抛错、返回已拒绝的 Promise（防御性处理，不阻塞后续事件）、`dir` 非法或为空时均静默丢弃该条信号；不重试、不补写、不打日志。
- 不直接读写本地信号目录下的任何文件，目录结构、容量裁剪与重复信号处理完全由共享库负责。

## 与 DSH 运行时的关系

- 插件只导出 `apply(ctx, config)`（Host-only 形态），不声明 `inject`、不提供 `Config` schema，也不导出 Client 代码、不注册 UI 槽位。
- 默认停用由随包补丁保证：`cordis.patch.yml` 的 `config.enabled` 为 `false`，此时 `apply` 不调用 `ctx.on`。代码层 `normalizeConfig` 在 `config` 缺失或 `enabled` 字段缺失时仍返回 `enabled: true`（既有逻辑，保持不变）；启用后的配置里不要省略 `enabled` 字段，否则会回到「缺省即启用」。
- `apply` 收到 `enabled: false` 时直接返回，不调用 `ctx.on`。
- 监听器通过 `ctx.on('session/event', ...)` 注册，注销由 Cordis fiber 在插件卸载或重载时自动完成；`apply` 不保存清理函数，也不自行调用注销。
- 真实宿主中的加载、监听器回收、本地信号目录落盘与插件页渲染不在本包离线测试的覆盖范围内。此前由集成方在本机 DSH 0.3.0-rc.4 上完成过启用状态下的真实采集与落盘验证；当前随包补丁为默认停用，本机 profile 的插件行已停用、历史 inbox 保留。随包 `enabled: false` 的默认停用行为目前仅由离线单测守卫，尚未在真实宿主中重新安装/启用复测。

## 隐私与安全核对清单

- [x] 只保存轮次级白名单计数与结果分类；不保存技能/任务标识、用户反馈、会话正文、工具名、参数、输出或错误原文。
- [x] 信号不能证明技能有效，也不会自动改进技能；它不是技能质量证据，也不是自动进化流程的一环。
- [x] 不调用任何模型、网络接口或子进程。
- [x] 不写会话日志，不调用 `session.append`，不新增事件类型。
- [x] 不修改正式库或其他插件数据；只通过共享信号库写入本地目录。
- [x] 所有事件回调路径都在 `try/catch` 内，异常不冒泡。
- [x] 会话状态与调用指纹集合均有容量上限。
