# 实验性轮次故障索引（mooz-evolution-collector，默认停用）

DSH 宿主侧（Host-only）实验性采集插件：**默认停用**。仅当使用者在 profile 配置/补丁中把该插件行的 `config.enabled` 显式设为 `true` 并重载后，它才会把会话里的轮次级**白名单计数**（工具调用、工具失败、重试）与结束原因分类写入本机本地目录（默认 `~/.agents/local/evolution`）。

**定位与边界（先读）**：它只是实验性的故障索引原料，用来帮助定位「哪些轮次出现了工具失败、重复调用或异常结束」，不是技能质量证据，也不能证明某个技能有效或带来改进；它不会自动改进技能、不会生成经验或复盘条目，也不是自动进化流程的一部分。信号里没有技能名、任务名、会话内容、用户反馈或任何原文；它不调用 AI、不修改会话，也不改正式库。

> 当前状态：随包补丁默认停用（`config.enabled: false`）。此前由集成方在本机 DSH 0.3.0-rc.4 上完成过真实采集与落盘验证；当前本机 profile 的插件行已通过 `set_plugin(enabled=false)` 停用，历史 inbox 信号保留、未删除。

- 包名：`mooz-evolution-collector`（0.1.0，私有，ESM，零第三方依赖）—— 包名与插件 entry id 沿用历史命名，不代表本插件承担自动进化职责。
- 入口：`index.js`，导出 `apply(ctx, config)` 与可测工厂 `createCollector(options)`、`normalizeConfig(config)`、`shouldSampleTurn(sessionId, turn, sampleOneIn)`
- 补丁：`cordis.patch.yml`，插入一行 `id: mooz-evolution-collector` 的插件，随包默认 `enabled: false`（停用采集）、`sampleOneIn: 20`、`maxSignals: 200`
- 元数据：`locale/en.json`、`locale/zh.json` 提供 `meta.title` / `meta.description`；`icon.svg` 为原创图标。按 DSH 文档，未声明 `meta.detail` 时插件详情页回退到本 README；`docs/DETAIL.md` 是扩展设计文档，不通过 `meta.detail` 引用（官方只对“含一张特性图”的文档声明该字段）。这些资源在插件页中的实际渲染属于安装后的验证项，离线单测不覆盖。

## 采集什么

只监听宿主事件 `session/event`（post-commit、同步、fire-and-forget），且只关心以下三类事件：

| 事件 | 读取的字段 | 用途 |
| --- | --- | --- |
| `tool/call` | `data.turn`、`data.name`、`data.arguments`（仅参与哈希） | `toolCalls + 1`；同 `name` + 同 `arguments` 再次出现时 `retries + 1` |
| `tool/result` | `data.turn`、`data.message.isError` | `isError === true` 时 `toolFailures + 1` |
| `turn/end` | `data.turn`、`data.reason.kind` | 结束本轮累计并决定是否写入一条信号 |

`user/message`、`assistant/message` 等其他事件直接忽略；不单独处理子代理或 workflow 事件（它们若产生自己的 `turn/end`，按相同规则计入各自 session）。`arguments` 原文、工具输出、`message.content`、`error`、`meta`、`cwd` 等字段既不保存也不读取（`arguments` 只用于计算 sha256 指纹）。

一条信号的全部内容是：`source`（固定 `dsh`）、`kind`（固定 `turn`）、`session`（本地会话 id）、`turn`（轮次号）、`outcome`（结束原因分类）、`sampled`、`priority`、`features`（`toolCalls` / `toolFailures` / `retries` 三个计数），以及共享库补齐的 `v`、`id`、`at`。**不包含**：技能或任务标识、用户反馈、会话正文、工具名、工具参数、工具输出、错误文本、路径或任何原文。`session` 仅用于区分会话与信号去重/定位，不能说明该会话用了哪个技能或完成了什么任务。

信号字段（写入前）：

```json
{
  "source": "dsh",
  "kind": "turn",
  "session": "<session.id>",
  "turn": 3,
  "outcome": "completed",
  "sampled": false,
  "priority": "high",
  "features": { "toolCalls": 4, "toolFailures": 1, "retries": 0 }
}
```

`v`、`id`、`at` 由共享信号库（`scripts/lib/evolution-store.mjs`）补齐；本插件不传任何文本、参数、输出、错误信息、路径、技能或任务标识。

## 判定规则

`outcome = reason.kind` 仅限以下映射，其余原因（未知 `kind`、缺失字段）一律跳过：

| `turn/end` 的 `reason.kind` | 本轮有工具失败或重试 | 记录内容 |
| --- | --- | --- |
| `completed` | 否 | 按 `sampleOneIn` 做确定性抽样；命中写 `outcome: "completed"`、`priority: "normal"`、`sampled: true`，未命中不写 |
| `completed` | 是 | 写 `outcome: "completed"`、`priority: "high"`、`sampled: false` |
| `error` / `blocked` / `max-tokens` / `interrupted` | 无关 | 写同名 `outcome`、`priority: "high"`、`sampled: false` |
| `aborted` | 否 | 不写（用户/父级取消等不算缺陷） |
| `aborted` | 是 | 写 `outcome: "aborted"`、`priority: "high"`、`sampled: false` |
| `forked` | 否 | 不写 |
| `forked` | 是 | 写 `outcome: "unknown"`、`priority: "high"`、`sampled: false` |

该矩阵只决定计数信号的结果分类与优先级，不评价技能或任务质量。

补充约定：

- **只在 `turn/end` 落盘**（且仅在插件行启用、`config.enabled` 为 `true` 时）。同一轮内的工具调用只在内存累计，不中途写入，也不为未结束的轮次建账。
- **抽样是确定性的**：对 `${sessionId}:${turn}` 做 sha256，取 48 位整数并用拒绝采样映射到 `[0, sampleOneIn)`，命中 0 才算抽中。同一会话同一轮次在任何进程、任何时刻结果一致；`sampleOneIn: 1` 表示每轮都抽中，`0` 表示关闭抽样（正常成功轮次不写）。
- **轮次隔离**：每个会话只保留当前轮次的一份累计。收到 `turn/end` 后清空；未收到 `turn/end` 而 `data.turn` 改变时，丢弃旧累计并从新轮次重新开始；比当前轮次更旧的迟到工具事件被忽略。
- **内存有界**：最多保留 256 个会话的状态（LRU，超出淘汰最久未活动的会话）；每轮最多记忆 128 个不同的调用指纹（超出淘汰最早指纹，只保留最近调用）。会话结束后遗留的状态会随 LRU 自然淘汰，不依赖额外的清理事件。
- **重复 `turn/end`**：同一 session + turn 再次收到结束事件时会再次交给共享信号库，由共享信号库按信号 `id` 幂等去重，不产生第二条。
- **坏事件先校验、后动状态**：`tool/call` 要求 `turn` 为 ≥ 0 的安全整数、`name` 为 1–256 字符的非空白字符串、`arguments` 为字符串；`tool/result` 要求 `turn` 合法且 `message` 为非 `null`、非数组的对象（`message.isError === true` 才计失败，缺省或其他值按非失败结果处理）；`turn/end` 要求 `turn` 合法、`reason` 为非 `null`、非数组的对象且 `kind` 在已知白名单内（completed、error、blocked、max-tokens、interrupted、aborted、forked）。任一项缺失、类型不符或字段读取抛错时，事件在触碰任何状态之前整体跳过：不计调用/失败/重试、不新建/切换/清空轮次、不刷新 LRU，也不写信号；后续合法事件照常处理。

## 配置

配置位于 `cordis.patch.yml` 插入行的 `config` 下，只有三个字段：

| 字段 | 随包默认值 | 允许值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `false` | 布尔 | 随包补丁为 `false`：安装后不注册监听器、不采集；只有 profile 配置/补丁显式改成 `true` 并重载后才开始采集 |
| `sampleOneIn` | `20` | `0..100000` 的整数 | 正常成功轮次的抽样分母（约 5%）；`0` 关闭抽样，`1` 每轮必抽；非法或越界回退默认值 20 |
| `maxSignals` | `200` | `1..2000` 的整数 | 传给共享信号库的保留条数上限；非法或越界回退默认值 200 |

随包 `cordis.patch.yml` 把 `config.enabled` 设为 `false`，所以安装后默认不采集。要开始采集，必须在 profile 的配置/补丁层把生效配置的 `config.enabled` 显式设为 `true` 并按 DSH 配置流程重载；`plugin_manager` 的 `set_plugin` 只有 `target` / `enabled`，只能启停整个插件行，不能修改这里的 `config`。

代码层语义（采集逻辑保持不变）：`apply(ctx, config)` / `normalizeConfig` 在 `config` 缺失或 `config.enabled` 字段缺失时仍按 `enabled: true` 处理（兼容既有配置与单测）；「默认停用」由随包补丁里的 `enabled: false` 保证。只有显式 `false` 才停用，其余取值不会关闭采集；启用后的配置里不要把 `enabled` 字段删掉，否则会回到「缺省即启用」。`sampleOneIn` 只影响正常成功轮次，异常轮次和带失败/重试的轮次始终记录；非法的 `sampleOneIn` / `maxSignals` 回退默认值 20 / 200。修改配置的途径见“停用、回滚与卸载”。

## 写入路径与依赖

- 写入委托给共享信号库 `../../../scripts/lib/evolution-store.mjs` 的 `evolutionDirFor()` 与 `addSignal(dir, input, { maxSignals })`；目录由库按当前环境解析：`evolutionDirFor(home = process.env.AGENT_ASSET_HOME || os.homedir())` → `<home>/.agents/local/evolution`。每次写入时解析目录，不缓存环境变量。
- 该模块缺失或加载失败时，插件仍可加载但退化为空实现（不写任何信号）；`addSignal` 抛错、目录不可写或返回异常时，异常在采集器内部吞掉，不向会话事件总线冒泡，也不输出原始数据或单独日志。
- `session.id` 需符合共享库的本地会话标识形态（1–128 位字母、数字或 `._:@-`）；不合规的 id 会被共享信号库拒收，本插件同样静默跳过。
- 不调用 `session.append` 或任何会重入追加日志的接口；不申请 `ctx.schedule` / `ctx.effect`；不调用 `agent.inject/followup/steer`；不新增事件类型；不读取整段会话日志。

## 安装、启用与验证

安装由 DSH 插件管理器完成（`plugin_manager` 的 `install_bundle`，本地目录安装；本仓库只提供源码，不代替安装）。**安装不会开始采集**：随包补丁把 `config.enabled` 设为 `false`。

1. 确认 `scripts/lib/evolution-store.mjs` 与 `scripts/lib/` 下的依赖文件存在于本仓库。
2. 用 `plugin_manager` 的 `install_bundle` 安装本目录 `dsh/plugins/evolution-collector`，回读返回的 `application` / `nextStep` 判断是否生效或需要后续步骤；再用 `list_plugins` 确认本插件 entry 已存在且插件行已启用（本机实测 entry id 为 `include:mooz-evolution-collector`，以实际返回为准）。此时因随包 `config.enabled: false`，监听器仍不注册、不会采集。
3. 如需实际启用采集：按 DSH 的配置 / profile 补丁流程，把该插件行生效配置的 `config.enabled` 显式设为 `true` 并重载（`set_plugin` 不能改 `config`；patch 层的 `config` 是整段替换，修改时把 `sampleOneIn` / `maxSignals` 按当前值一并写全），再按当时的 `nextStep` 确认生效。
4. 启用后，开启一个真实会话并触发一次带工具失败或重试的轮次，确认 `~/.agents/local/evolution` 下出现 `source: "dsh"`、`kind: "turn"` 的信号，且不含工具参数、输出原文、技能/任务标识或用户反馈。
5. 插件管理页中的中英文标题、描述、图标与 README 渲染需在安装后实际核对；离线单测不验证显示效果。

离线单测（不触碰真实 home，使用系统临时目录并在结束时清理）：

```powershell
node --test dsh/plugins/evolution-collector/test/collector.test.mjs
```

单测直接调用真实共享信号库（`scripts/lib/evolution-store.mjs`），覆盖：随包默认停用与实验性元数据、正常轮次不落盘与抽样开关、工具失败计高优先级、重复调用计重试、异常结束的 outcome 映射、取消/分叉的跳过规则、非法输入与写入失败的吞错（含坏 `tool/call`、坏 `tool/result`、未知 `turn/end` 不改变已有累计、不触达 LRU）、`apply` 的注册/禁用与重复 `turn/end` 幂等、包结构与元数据。

**当前验证边界**：

- 已完成的实测（由集成方完成）：此前在本机 DSH 0.3.0-rc.4 上真实安装并采集落盘成功；该结果只说明「启用时计数信号可以落盘」，不说明任何技能有效或得到改进。
- 当前状态：随包 `cordis.patch.yml` 的 `config.enabled` 为 `false`，本机 profile 的插件行已通过 `set_plugin(enabled=false)` 停用，历史 inbox 保留。已有的真实宿主验证针对启用状态下的采集行为；随包 `enabled: false` 的默认停用行为目前由离线单测守卫，尚未在真实 DSH 中重新安装/启用复测。
- 离线单测在 Node.js 24（及 Node.js 22）上针对 `scripts/lib/evolution-store.mjs` 运行，只覆盖插件源码与共享库的行为；真实宿主内的加载、监听器生命周期、启用后的实际落盘，以及插件管理页的标题/描述/图标与 README 渲染，仍需在安装/启用后由集成方验证。本插件不声称已验证这些运行时与显示行为。

## 已知边界

- 停用插件、`config.enabled: false` 或共享信号库不可用的时间段内结束的轮次不会补采。
- 只记录轮次级结果计数，不记录单次工具调用的明细，也不区分具体是哪个工具失败；工具名不落盘。
- 信号不含技能或任务标识、用户反馈、会话正文或任何原文，因此不能回答「哪个技能/任务出了问题」，不能证明技能有效，也不会自动改进技能；它只是故障索引的计数原料。
- 重试判定是启发式的「同一轮内同工具名 + 同 arguments 再次调用」，不代表模型或用户的重试语义；超过最近 128 个不同调用的更早重复不会被识别为重试。
- 子代理/workflow 若没有自己的 `turn/end` 事件，不会单独形成信号。
- 共享信号库（`scripts/lib/evolution-store.mjs`）的目录结构、截断策略与幂等规则以共享库实现为准，本插件不直接读写信号文件。

## 停用、回滚与卸载

- 停用整个插件（不改 `config`）：先用 `plugin_manager` 的 `list_plugins` 找到本插件的 entry（本机实测为 `include:mooz-evolution-collector`，以 `list_plugins` 实际返回为准），再用 `set_plugin(target=<entryId>, enabled=false)` 停用。`set_plugin` 只有 `target` / `enabled` 两个参数，不能修改 `config`；调用后查看返回的 `application` / `nextStep` 判断是否生效以及是否需要后续重载步骤。当前本机已按此停用，历史 inbox 保留。
- 仅关闭采集（保留插件行启用，把 `config.enabled` 设回 `false`）：需按 DSH 的配置 / profile 补丁流程修改生效配置里的 `config.enabled`，这不是 `set_plugin` 能做的事；修改后按 DSH 的配置生效流程（重载/重启以当时 `nextStep` 为准）确认监听器不再注册。patch 层的 `config` 是整段替换而非深合并，修改时按当前生效值把 `sampleOneIn` / `maxSignals` 一并写全；不要把 `enabled` 字段删掉（缺省按代码默认会启用）。
- 彻底移除：用 `plugin_manager` 的 `list_bundles` 找到本 bundle，再用 `remove_bundle` 卸载；不要手工删除 bundle 自带的 `cordis.patch.yml` 插入行。
- 停用或卸载只停止后续写入，不会删除已写入本地目录的历史信号；如需清理历史数据，另行按共享库约定处理。回滚不涉及正式库、会话日志或调度任务。

## 文件清单

```text
evolution-collector/
├── package.json
├── cordis.patch.yml
├── index.js
├── icon.svg
├── README.md
├── docs/DETAIL.md
├── locale/en.json
├── locale/zh.json
└── test/collector.test.mjs
```
