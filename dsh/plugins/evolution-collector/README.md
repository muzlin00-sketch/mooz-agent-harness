# 演化轮次采集器（mooz-evolution-collector）

DSH 宿主侧（Host-only）插件：把会话里的**轮次级结果信号**交给共享演化库落盘，供后续分析哪些轮次值得复盘。本插件只做采集，不调用 AI、不生成经验条目、不修改正式库，也不改动任何会话内容。

- 包名：`mooz-evolution-collector`（0.1.0，私有，ESM，零第三方依赖）
- 入口：`index.js`，导出 `apply(ctx, config)` 与可测工厂 `createCollector(options)`、`normalizeConfig(config)`、`shouldSampleTurn(sessionId, turn, sampleOneIn)`
- 补丁：`cordis.patch.yml`，插入一行 `id: mooz-evolution-collector` 的插件，默认 `enabled: true`、`sampleOneIn: 20`、`maxSignals: 200`
- 元数据：`locale/en.json`、`locale/zh.json` 提供 `meta.title` / `meta.description`；`icon.svg` 为原创图标。按 DSH 文档，未声明 `meta.detail` 时插件详情页回退到本 README；`docs/DETAIL.md` 是扩展设计文档，不通过 `meta.detail` 引用（官方只对“含一张特性图”的文档声明该字段）。这些资源在插件页中的实际渲染属于安装后的验证项，离线单测不覆盖。

## 采集什么

只监听宿主事件 `session/event`（post-commit、同步、fire-and-forget），且只关心以下三类事件：

| 事件 | 读取的字段 | 用途 |
| --- | --- | --- |
| `tool/call` | `data.turn`、`data.name`、`data.arguments`（仅参与哈希） | `toolCalls + 1`；同 `name` + 同 `arguments` 再次出现时 `retries + 1` |
| `tool/result` | `data.turn`、`data.message.isError` | `isError === true` 时 `toolFailures + 1` |
| `turn/end` | `data.turn`、`data.reason.kind` | 结束本轮累计并决定是否写入一条信号 |

`user/message`、`assistant/message` 等其他事件直接忽略；不单独处理子代理或 workflow 事件（它们若产生自己的 `turn/end`，按相同规则计入各自 session）。`arguments` 原文、工具输出、`message.content`、`error`、`meta`、`cwd` 等字段既不保存也不读取（`arguments` 只用于计算 sha256 指纹）。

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

`v`、`id`、`at` 由共享演化库补齐；本插件不传任何文本、参数、输出、错误信息或路径。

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

补充约定：

- **只在 `turn/end` 落盘**。同一轮内的工具调用只在内存累计，不中途写入，也不为未结束的轮次建账。
- **抽样是确定性的**：对 `${sessionId}:${turn}` 做 sha256，取 48 位整数并用拒绝采样映射到 `[0, sampleOneIn)`，命中 0 才算抽中。同一会话同一轮次在任何进程、任何时刻结果一致；`sampleOneIn: 1` 表示每轮都抽中，`0` 表示关闭抽样（正常成功轮次不写）。
- **轮次隔离**：每个会话只保留当前轮次的一份累计。收到 `turn/end` 后清空；未收到 `turn/end` 而 `data.turn` 改变时，丢弃旧累计并从新轮次重新开始；比当前轮次更旧的迟到工具事件被忽略。
- **内存有界**：最多保留 256 个会话的状态（LRU，超出淘汰最久未活动的会话）；每轮最多记忆 128 个不同的调用指纹（超出淘汰最早指纹，只保留最近调用）。会话结束后遗留的状态会随 LRU 自然淘汰，不依赖额外的清理事件。
- **重复 `turn/end`**：同一 session + turn 再次收到结束事件时会再次交给演化库，由演化库按信号 `id` 幂等去重，不产生第二条。
- **坏事件先校验、后动状态**：`tool/call` 要求 `turn` 为 ≥ 0 的安全整数、`name` 为 1–256 字符的非空白字符串、`arguments` 为字符串；`tool/result` 要求 `turn` 合法且 `message` 为非 `null`、非数组的对象（`message.isError === true` 才计失败，缺省或其他值按非失败结果处理）；`turn/end` 要求 `turn` 合法、`reason` 为非 `null`、非数组的对象且 `kind` 在已知白名单内（completed、error、blocked、max-tokens、interrupted、aborted、forked）。任一项缺失、类型不符或字段读取抛错时，事件在触碰任何状态之前整体跳过：不计调用/失败/重试、不新建/切换/清空轮次、不刷新 LRU，也不写信号；后续合法事件照常处理。

## 配置

配置位于 `cordis.patch.yml` 插入行的 `config` 下，只有三个字段：

| 字段 | 默认值 | 允许值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `true` | 布尔 | 仅当显式为 `false` 时不注册监听器、不采集 |
| `sampleOneIn` | `20` | `0..100000` 的整数 | 正常成功轮次的抽样分母（约 5%）；`0` 关闭抽样，`1` 每轮必抽；非法或越界回退默认值 20 |
| `maxSignals` | `200` | `1..2000` 的整数 | 传给演化库的保留条数上限；非法或越界回退默认值 200 |

配置缺失、为 `null` 或非对象时全部按默认值处理。不暴露其他开关。抽样率只影响正常成功轮次，异常轮次和带失败/重试的轮次始终记录。`enabled` 只有显式 `false` 才停止采集，其余取值不会关闭；修改配置的途径见“回滚”。

## 写入路径与依赖

- 写入委托给共享演化库 `../../../scripts/lib/evolution-store.mjs` 的 `evolutionDirFor()` 与 `addSignal(dir, input, { maxSignals })`；目录由库按当前环境解析：`evolutionDirFor(home = process.env.AGENT_ASSET_HOME || os.homedir())` → `<home>/.agents/local/evolution`。每次写入时解析目录，不缓存环境变量。
- 该模块缺失或加载失败时，插件仍可加载但退化为空实现（不写任何信号）；`addSignal` 抛错、目录不可写或返回异常时，异常在采集器内部吞掉，不向会话事件总线冒泡，也不输出原始数据或单独日志。
- `session.id` 需符合共享库的本地会话标识形态（1–128 位字母、数字或 `._:@-`）；不合规的 id 会被演化库拒收，本插件同样静默跳过。
- 不调用 `session.append` 或任何会重入追加日志的接口；不申请 `ctx.schedule` / `ctx.effect`；不调用 `agent.inject/followup/steer`；不新增事件类型；不读取整段会话日志。

## 安装与验证

安装、启用由 DSH 插件管理器完成（`plugin_manager` 的 `install_bundle`，本地目录安装；本仓库只提供源码，不代替安装）：

1. 确认 `scripts/lib/evolution-store.mjs` 与 `scripts/lib/` 下的依赖文件存在于本仓库。
2. 用 `plugin_manager` 的 `install_bundle` 安装本目录 `dsh/plugins/evolution-collector`，回读返回的 `application` / `nextStep` 判断是否生效或需要后续步骤；再用 `list_plugins` 确认本插件 entry 已启用（本机实测 entry id 为 `include:mooz-evolution-collector`，以实际返回为准），并核对 bundle 详情里的中英文标题、描述与图标实际渲染正常。
3. 开启一个真实会话并触发一次带工具失败或重试的轮次，确认 `~/.agents/local/evolution` 下出现 `source: "dsh"`、`kind: "turn"` 的信号，且不含工具参数或输出原文。

离线单测（不触碰真实 home，使用系统临时目录并在结束时清理）：

```powershell
node --test dsh/plugins/evolution-collector/test/collector.test.mjs
```

单测直接调用真实共享演化库，覆盖：正常轮次不落盘与抽样开关、工具失败计高优先级、重复调用计重试、异常结束的 outcome 映射、取消/分叉的跳过规则、非法输入与写入失败的吞错（含坏 `tool/call`、坏 `tool/result`、未知 `turn/end` 不改变已有累计、不触达 LRU）、`apply` 的注册/禁用与重复 `turn/end` 幂等、包结构与元数据。

**当前验证边界**：离线单测在 Node.js 24 上针对当时的共享演化库运行，只覆盖插件源码与共享库的行为；真实 DSH 宿主内的加载、监听器生命周期、实际信号落盘，以及插件管理页的标题/描述/图标与 README 渲染，均需在安装后由集成方验证。本插件不验证、也不声称已验证这些运行时与显示行为。

## 已知边界

- 关闭插件或共享库不可用的时间段内结束的轮次不会补采。
- 只记录轮次级结果计数，不记录单次工具调用的明细，也不区分具体是哪个工具失败；工具名不落盘。
- 重试判定是启发式的「同一轮内同工具名 + 同 arguments 再次调用」，不代表模型或用户的重试语义；超过最近 128 个不同调用的更早重复不会被识别为重试。
- 子代理/workflow 若没有自己的 `turn/end` 事件，不会单独形成信号。
- 演化库的目录结构、截断策略与幂等规则以共享库实现为准，本插件不直接读写信号文件。

## 回滚

- 停用整个插件（不改 `config`）：先用 `plugin_manager` 的 `list_plugins` 找到本插件的 entry（本机实测为 `include:mooz-evolution-collector`，以 `list_plugins` 实际返回为准），再用 `set_plugin(target=<entryId>, enabled=false)` 停用。`set_plugin` 只有 `target` / `enabled` 两个参数，不能修改 `config`；调用后查看返回的 `application` / `nextStep` 判断是否生效以及是否需要后续重载步骤。
- 保留插件但关闭采集（仅 `config.enabled: false`）：需按 DSH 的配置 / profile 补丁流程修改该插件行的 `config.enabled`，这不是 `set_plugin` 能做的事；修改后按 DSH 的配置生效流程（重载/重启以当时 `nextStep` 为准）确认监听器不再注册。patch 层的 `config` 是整段替换而非深合并，修改时按当前生效值把 `sampleOneIn` / `maxSignals` 一并写全。
- 彻底移除：用 `plugin_manager` 的 `list_bundles` 找到本 bundle，再用 `remove_bundle` 卸载；不要手工删除 bundle 自带的 `cordis.patch.yml` 插入行。
- 停用或卸载只停止后续写入，不会删除已写入演化目录的历史信号；如需清理历史数据，另行按演化库约定处理。回滚不涉及正式库、会话日志或调度任务。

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
