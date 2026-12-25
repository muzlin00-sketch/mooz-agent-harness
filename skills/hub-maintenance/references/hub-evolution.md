# 实验性信号索引（hub-evolution，默认停用）

> **实验性、默认停用。** 本文件只说明一个故障排查索引，不是技能维护主流程，也不是“自动进化”。默认请按 [skill-maintenance.md](skill-maintenance.md) 与 `hub-doctor`；只有排障时才查看这里的计数线索。

## 定位

- `mooz-evolution-collector` 是 Host-only 实验插件，只监听 `session/event`；
  按轮次记录异常结束、工具失败/重试（high）与普通成功轮次的确定性抽样（默认约 5%，normal）。
  规则细节以插件代码与说明为准；默认停用，安装/启停见 [dsh/README.md](../../../dsh/README.md)。
- 它只保存计数元数据（`outcome`、`sampled`、`priority`、`toolCalls` / `toolFailures` / `retries` 等白名单字段）。
  **无法回答是哪个技能、为什么失败、规则是否导致、改了是否更有效**。
- 启用仅作为故障排查线索：找异常时段、会话与轮次指针，再用 [skill-maintenance.md](skill-maintenance.md) 复现与验证。
  不是质量证据，不自动改技能、不自动调度、不调用模型。

## 命令与数据

```sh
node scripts/hub-evolution.mjs inbox [--json] [--limit N]
node scripts/hub-evolution.mjs triage [--json] [--force] [--max-signals N]
```

- 数据在 `~/.agents/local/evolution/`（`inbox/`、`triage/<batchId>/`、`state.json`，以及人工另写的可选 `proposals/`）；
  在 Git 外、可丢弃。可用 `--home <目录>` 或 `AGENT_ASSET_HOME` 覆盖 home。
- `inbox` 只读摘要与最近信号（默认显示 8 条，`--limit` 可调）。
- `triage` 取最新 N 条合法信号（默认 50）；只有窗口内出现上次成功批次未记录的新信号才建新批次，
  `--force` 强制重建并覆盖 `state.json`。`state.json` 只记最近一次成功生成打包（manifest/pack 都写入后才更新），
  不表示人工复盘完成，也不能找回更早批次（查看历史 `triage/<batchId>/manifest.json` 与本地提案）。
- 证据包含信号表、`session`/`turn` 指针，以及存在时的 `hub-doctor` 健康快照；
  `manifest.head` 是**建包时读取的仓库 HEAD**，不是实际加载的 Harness 版本，不能据此归因。

## 默认停用与启停

- `dsh/plugins.manifest.json` 的 `enabledByDefault` 为 `false`；默认不采集。
- `plugin_manager` 的 `set_plugin(target=<entryId>, enabled=...)` 只启停整个插件、不能改 `config`。
- 要启用采集，需在 profile 配置/补丁显式把插件行 `config.enabled` 设为 `true`（并确认插件行本身已启用）。
- `list_plugins` 查看实际 entry（本机此前实测为 `include:mooz-evolution-collector`，不同版本以实际为准）。
- 卸载用 `list_bundles`/`remove_bundle`，不要手工删除包自带 patch 行。
- 本机采集插件已实际停用（`set_plugin(enabled=false)`，`application=applied`），历史 inbox 保留但不删。

## 安全边界

- 原始聊天、提示词、工具参数/输出、错误文本、路径不落盘；不 steer/inject/followup，不写正式库。
- 两个 CLI 只读写本机数据目录：不联网、不读会话日志、不改仓库或收件信号；triage 只准备线索包，不执行信号中的文本。
- 文件写入沿用运行账户默认 umask；敏感场景先用隔离 home 检查。历史数据可随时丢弃，不会被自动删除。
- 旧版的周度调度与复盘步骤已移除，不要按旧文档继续每周运行。
