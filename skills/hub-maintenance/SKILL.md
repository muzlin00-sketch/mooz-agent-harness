---
name: hub-maintenance
description: >
  在本机挂载、同步或修改 Mooz Agent Harness（`mooz-agent-harness`）自身时使用：新机器/新克隆接入、拉取或变基后自动装配技能与提示词入口、刷新生成物、登记外置第三方技能、恢复 git hooks 与全量对账；也用于本机运行态体检（hub-doctor）与证据驱动的技能维护（skill-maintenance）；不用于具体业务任务，也不替代 skill-authoring / knowledge-library / skill-governance 的内容治理判据。
scope: universal
---

# 体系维护

## 核心思路与边界

Mooz Agent Harness（仓库 `mooz-agent-harness`）的装配是声明式收敛，不是一次性手工安装：仓库是唯一真源，本机入口、生成物和外置登记都由同一个维护入口对账。任何 agent 在任何一台已挂载的机器上做维护都走同一套动作，不依赖个人记忆或本机临时状态。少量自动化字面量（如 cron 标记、计划任务名、状态文件）沿用旧内部名 `agent-skills-hub` 仅作兼容，不是现用仓库名，维护时不要改名。

- 机械装配只走 [`scripts/hub-maintenance.mjs`](../../scripts/hub-maintenance.mjs) 的 `mount` / `reconcile` / `register-external`；判定规则仍归 `scripts/bootstrap-skills.mjs`、`scripts/link-agents.mjs`、`knowledge/tools/gen-readme.mjs`、`tools/gen-config-templates.mjs` 和 `tools/skill-governance.mjs`，本技能不另抄一份。
- 内容怎么分类、怎么写、怎么归档、怎么校验，分别走 [skill-governance](../skill-governance/SKILL.md)、[skill-authoring](../skill-authoring/SKILL.md)、[knowledge-library](../knowledge-library/SKILL.md)；本技能只负责把它们的结果挂进体系并保持一致。
- 维护脚本和定时同步都不自动 `git add/commit/push`，不自动改写用户技能或知识正文；不创建仓库内日志、缓存或第二份清单，不引入需要常驻的进程。冲突（自定义 `core.hooksPath`、同名实体、链接指向别处）必须停下报告，不覆盖、不删除。
- **运行态体检与证据驱动的技能维护**：`node scripts/hub-doctor.mjs` 是默认主线，只读检查本机装配、钩子、入口、链接与自动同步状态（默认 quick checks，仅 `--verify` 运行完整校验，耗时；默认只写 `~/.agents/local/hub-doctor.state.json`，`--no-state` 不写）；它只测装配/运行健康，不测技能质量。技能该不该改按[证据驱动的技能维护](references/skill-maintenance.md)判断：先分装配健康/触发使用/有效性，至少 2 个独立 case 复现才试点，证据不足不改。`hub-evolution` 与 DSH 采集插件 `mooz-evolution-collector` 是**默认停用**的实验性故障索引（只存计数元数据，不能回答哪个技能/为什么/是否有效）；仅在排障时按[实验性信号索引](references/hub-evolution.md)查看，不作为质量证据。Git 仓库是唯一真源，不默认安装任何调度，也不自动改技能或提交/推送。

## 推荐流程

1. **新机器/新克隆/新工作树**：在仓库根运行 `node scripts/hub-maintenance.mjs mount --with-autosync`（或先 `mount` 再运行 `node scripts/hub-auto-sync.mjs install`）。`mount` 把本机 `core.hooksPath` 接到 `.githooks`（已有不同设置会拒绝覆盖），执行完整对账与 `verify`；`--with-autosync [--interval <分钟>]` 在终验通过后一并注册用户级定时同步（默认每 60 分钟；`--interval` 仅取 1–59，或 60 的整数倍且不超过 1440，以保证 Linux cron 周期合法），不加时若未安装会给出提示。挂载后 `.githooks` 里的 `post-merge` / `post-checkout` / `post-rewrite` 会在拉取、切分支、变基后自动跑 `reconcile --quiet --no-verify`。
   - **自动同步的安全边界**：`node scripts/hub-auto-sync.mjs sync` 仅在跟踪工作区完全干净、处于正常跟踪分支且 `ahead = 0`、`behind > 0` 时静默 `fetch` 并 `merge --ff-only @{u}`；不切换分支、不 stash、不覆盖用户脏现场。遇到锁/进行中的 Git 操作、未提交或未跟踪文件、detached HEAD、未配置上游、本地领先或分叉时原地跳过并记录原因；离线超时记 `network-error` 且不报致命错误。绝不自动 `push`、`rebase` 或 `reset`，快进时保留并执行挂载好的 `post-merge` 挂链对账。
   - 状态、日志和平台任务包装放在 `~/.agents/local`（日志超过 500 行截留最近 200 行）。用 `node scripts/hub-auto-sync.mjs status [--json]` 查看，`uninstall [--dry-run]` 卸载；Windows 由计划任务直接启动 `conhost.exe --headless` 托管 Node 执行（不生成 VBS 包装；卸载会清理旧 VBS），macOS 用用户 LaunchAgent，Linux 用用户 crontab 标记块。定时任务只跟随初次注册时的仓库与跟踪分支，需要长期自动化时保留同路径克隆。
   若当前宿主为 DSH，首次挂载后做插件就绪自查：调用 `list_subagent_models({})` 查看可用 provider，再对相关 provider 调用 `list_subagent_models({ provider })`，核对官方「子智能体」插件已开启模型选择且所需模型池齐备，能够支持 [subagent-dispatch](../subagent-dispatch/SKILL.md) 按任务角色、当期授权池与证据的模型分工派发；未开启或缺模型时，提示用户到 DSH 设置页配置，Agent 不代改。另对照 `dsh/plugins.manifest.json` 核对常用自定义/第三方插件（如 `modsearch`）是否按需就绪；配置与安装见 [dsh-platform](../dsh-platform/SKILL.md) 和 [dsh/README.md](../../dsh/README.md)。
2. **日常修改技能、知识、tools、AGENTS.md 或配置注册表后**：内容编辑按对应技能完成后，运行 `node scripts/hub-maintenance.mjs reconcile`。它顺序执行：
   - `scripts/link-agents.mjs apply`：全局提示词入口与工具技能视图；
   - `scripts/bootstrap-skills.mjs apply`：仓库技能按 `scope`/`requires` 建链、清悬空链、同步 Codex 视图；
   - `knowledge/tools/gen-readme.mjs`：刷新 `skills/README.md` 与知识库各级 README；
   - `tools/gen-config-templates.mjs`：刷新配置模板；
   - 校验 `paths.container-external` 是否与仓库技能同名（同名为错误；缺装只是本机未安装，不报错）；
   - `tools/skill-governance.mjs verify`。
   生成物只改源、勿手改；`git diff` 里应同时看到源文件与生成物的对应变化。
3. **新增外置第三方技能**（不随公开仓分发，如飞书 `lark-*`、即梦）：先通过官方 CLI/官方渠道安装，使其本机目录就绪，再运行 `node scripts/hub-maintenance.mjs register-external <name> --path <dir>`。它要求 `<dir>/SKILL.md` 存在，把 `<name>` 去重写入本机 `paths.container-external`，在技能总库和 Codex 视图建 Junction/符号链接，然后自动对账。它不复制技能内容、不把外置技能带进 Git、不覆盖同名实体或指向别处的链接；已登记但本机未安装的条目允许存在。
4. **只改技能正文或知识文档**：若技能名、frontmatter 描述、目录结构或索引都没变，链接无需重建，但仍运行 `reconcile` 收敛生成物并做 `verify`。新建技能优先用 `node tools/skill-governance.mjs new <name> --category <档位>`，它已自动完成首次建链和生成物；不要手工复制已有技能制造平行维护。技能该不该改、如何用最小证据验证见[证据驱动的技能维护](references/skill-maintenance.md)；未达证据条件不改。
5. **优化体系而不是堆文件**：先查已有技能、知识条目与工具，优先原位更新并补齐引用；只有新职责独立、边界清楚时才新增。新增工具入口登记 `tools/registry.json` 或纳入既有维护脚本；测试纳入 `tools/run-checks.mjs`（或按注册表标记离线豁免并写明原因）；知识条目更新 `knowledge/index.json`。没有落入注册表/索引/入口的“孤儿”内容视为未完成。

## 验证与故障处理

- 完成判据：`node scripts/hub-maintenance.mjs reconcile` 退出码 0，且输出 `终验通过：6 项全部为绿`；工作区只包含本次预期的源与生成物差异；`git status --short` 无本次产生的未跟踪临时文件或日志。
- 体检：`node scripts/hub-doctor.mjs [--json] [--strict]`；需要当前 HEAD 的完整校验时加 `--verify`（耗时，结果写入状态文件的 `lastVerify`）。失败按输出的具体检查项修复后重跑，不用放宽检查或删状态文件“修复”；技能维护的试点、证据与回滚见[证据驱动的技能维护](references/skill-maintenance.md)，实验性信号索引见[hub-evolution](references/hub-evolution.md)（默认停用）。
- 提交到公开仓前仍按 [skill-sync](../skill-sync/SKILL.md) 做隐私复核与敏感词检查，不把本机配置或 `local.json` 带入仓库；本命令不会代替这一步。
- 常见故障：
  - `core.hooksPath 已设置...`：本机有自定义钩子，先合并再手动设为 `.githooks`，不要直接覆盖。
  - `同名条目已存在且不是链接` / `链接目标冲突`：外置技能目录被实体占用或链接指向别处，先人工确认归属并备份后再处理；不要用删除容器的方式“修复”。
  - `verify` 失败：按输出的具体检查项修源文件或本机配置；若是未跟踪的实体副本、旧链接或 README 漂移，重跑 `reconcile` 后仍失败再按脚本提示处理。
  - 自动同步未更新：查 `node scripts/hub-auto-sync.mjs status` 的最近结果与原因；`skipped-dirty` 先人工保存/提交改动，`skipped-diverged` 人工检查并整合本地提交，`skipped-hooks` 重新 `mount`，`network-error` 检查网络和凭据。不要强推、删除锁或绕过脏现场检查。
  - 钩子未生效：在仓库根运行 `node scripts/hub-maintenance.mjs mount`，并确认 `git config --get core.hooksPath` 返回 `.githooks`；本命令不联网、不自动 `git pull`。
