# 兼容性与环境边界

这份文档说明 Mooz Agent Harness 在什么环境下、接入哪些工具、可以依赖到什么程度，以及哪些事情**没有**被验证。

> 名称：对外项目名是 **Mooz Agent Harness**（仓库 `mooz-agent-harness`）。内部脚本、cron 标记、状态名和部分历史文档仍保留 `agent-skills-hub`，用于兼容已有安装。

## 运行环境

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | **≥ 18**，推荐 **22 LTS** | 仓库脚本是 ESM，使用 Node 内置模块（含内置 `fetch`），没有根 `package.json`，**不需要 `npm install`**。CI 只在 Node 22 实测；18–21 未在 CI 实跑 |
| Git | 需要 | 克隆仓库、运行 Git hooks；`mount` 会设置本仓库的 `core.hooksPath=.githooks` |
| PowerShell | Windows 上不少技能假定 **PowerShell 7**（`pwsh -NoProfile`） | 仓库自己的挂载/校验命令是 Node 命令；具体技能用不用 PowerShell 以技能正文为准 |
| 操作系统 | CI 配置在 Windows（`windows-latest`）运行完整挂载校验；Linux/macOS 源码有分支但**未在本项目实测** | 见[操作系统验证边界](#操作系统验证边界) |

## 宿主矩阵

`mount` 只对下表中的默认入口做装配，并且**只装配到已存在的工具目录**。某个工具没装、目录不存在时，对应入口会被跳过，不报错。

| 宿主 | 入口（相对用户主目录） | 装配条件 | 说明 |
| --- | --- | --- | --- |
| 共享通用入口 | `~/.agents/AGENTS.md`；技能总库 `~/.agents/skills/` | `mount` 自动创建 `~/.agents` 并装入入口；总库由挂载维护 | 所有工具共享同一份规则与技能总库；空 HOME 首次 `mount` 即会创建它 |
| Codex | `~/.codex/AGENTS.md`、技能视图 `~/.codex/skills/` | `~/.codex` 存在时装配；可选 | 没装 Codex 不需要创建它；不存在的入口会被跳过 |
| DSH | `~/.dsh/AGENTS.md` | `~/.dsh` 存在时装配 | |
| ZCode | `~/.zcode/AGENTS.md`、`~/.zcode/skills/` 链接 | `~/.zcode` 存在时装配 | |
| Claude Code | `~/.claude/CLAUDE.md`、`~/.claude/skills/` 链接 | `~/.claude` 存在时装配 | 规则文件名是 `CLAUDE.md`，不是 `AGENTS.md` |
| opencode | `~/.config/opencode/AGENTS.md` | 可选入口，存在才装配 | 不存在直接跳过 |

- 想接入哪个工具，先用它启动一次（让它创建自己的目录），或手动创建该目录，再运行 `node scripts/hub-maintenance.mjs mount`。
- **没有安装 Codex 的空 HOME** 不需要伪造 `~/.codex`；挂载能一次完成并通过 6 项校验。此路径是 CI 与验收覆盖的目标行为。
- 上表之外没有内置装配逻辑。本仓库**不提供 Cursor、Gemini CLI、GitHub Copilot 等工具的原生适配**；背景介绍或自举方案里提到这些工具，不代表仓库能为它们自动写入入口。使用这些工具时需要你自行把规则与技能接到它们支持的发现位置。
- 入口列表可在本机配置 `paths.agents-md-entries` 中覆盖（高级用法，见 `scripts/link-agents.mjs` 的注释与帮助）。

## 技能 scope 与依赖层级

公开仓库当前收录 **46 项共享技能**：**36 项 `scope: universal`**、**10 项 `scope: work`**，以及 **73 条知识资料**。

- `scope: universal`：通用流程，适合在多种项目和机器上使用；**不代表每一项都能单目录复制**。
- `scope: work`：工作场景技能，可出现在公开仓库中，**不等于私密**；很多需要本机环境、账号凭据、付费通道或 GPU 才能实际执行。私密技能与本机配置不进入公开仓库。

按“能不能只拿一个目录”分档：

| 层级 | 特征 | 例子 | 建议用法 |
| --- | --- | --- | --- |
| 纯流程/提示词 | 只靠 `SKILL.md` 与目录内提示词工作；无脚本，不引用目录外文件 | [`fiction-writing`](../skills/fiction-writing/SKILL.md)、[`product-copywriting`](../skills/product-copywriting/SKILL.md)、[`registry-first`](../skills/registry-first/SKILL.md)、[`social-phenomenon-analysis`](../skills/social-phenomenon-analysis/SKILL.md) | 复制整个技能目录到你的 Agent 能读取的技能位置 |
| 自带脚本/模板的自举包 | 目录内自带执行脚本、模板和参考文档 | [`agent-system-bootstrap`](../skills/agent-system-bootstrap/SKILL.md)（含 `scripts/`、`templates/`、`references/`） | 复制整个目录；按其 `SKILL.md` 的步骤执行 |
| 依赖仓库级工具与知识 | `SKILL.md` 有指向技能目录外的相对链接，或技能内脚本 `import` 仓库级模块（如 `tools/lib`） | 46 项中有 **33 项** `SKILL.md` 含目录外相对链接，**13 项**技能内脚本直接 import 仓库级 `tools/lib` 等；[`hunyuan-3d`](../skills/hunyuan-3d/SKILL.md) 即属于此类 | **整仓 clone**，或连同它引用的 `tools/`、`knowledge/` 等同依赖一起复制 |
| 需本机凭据/付费通道/GPU 等 | 需要本机配置、账号凭据、已部署服务、外部 CLI、付费 API 或推理硬件 | `hunyuan-3d`（TokenHub 付费凭据）；`voice-quick-call`（本机配置的推理端点）；`image-agent`（本机 GRS/12AI 通道）；`seed-vc`（已部署服务）等 | 整仓 clone 并按技能正文配置本机环境；仓库不附带凭据或这些服务 |

关于“只复制一个技能”的两个常见误区：

1. **只复制 `SKILL.md` 不够。** 带脚本的技能还需要同目录的 `scripts/`、`references/` 等；跨目录依赖的技能还需要仓库级模块。以 `hunyuan-3d` 为例：它是 `scope: work`，依赖仓库级模块和付费 TokenHub 凭据，单独复制后连 `--help` 都会报 `ERR_MODULE_NOT_FOUND`。
2. **`scope: universal` 不等于“复制就能用”。** 是否自包含要看它有没有目录外链接、脚本 import 和本机依赖，而不是只看 scope。

## 挂载、钩子与自动同步的边界

- `node scripts/hub-maintenance.mjs mount`：设置本仓库本地 `core.hooksPath=.githooks`，随后对账（入口装配、技能链接、生成目录 README、配置模板）并运行 `verify`。已有不同的 `core.hooksPath` 时会停止并报告，不覆盖用自定义钩子。它不修改技能/知识正文，不执行 `git add`、`commit` 或 `push`。
- `node scripts/hub-maintenance.mjs reconcile`：内容改动后的对账入口，刷新生成物并默认运行 `verify`；`--no-verify` 只供钩子和离线测试使用。
- Git hooks：拉取、切换分支或变基后会静默运行 `reconcile --quiet --no-verify` 自动对账；推送前的 `pre-push` 会做私人内容扫描并运行 `verify`。本地钩子可以被 `git push --no-verify` 等 Git 参数绕过，不能替代人工隐私复核。
- 自动同步默认**不启用**。通过 `mount --with-autosync` 或 `node scripts/hub-auto-sync.mjs install` 注册用户级定时任务后，只有同时满足“工作区干净、位于正常跟踪分支、本地不领先、确实落后上游”时才执行 `git fetch` 和 `git merge --ff-only @{u}`；遇到脏工作区、分叉、未配置上游、进行中的 Git 操作或网络错误时跳过并记录原因，**从不自动 `push`、`rebase`、`reset`、切分支或 stash**。状态与日志位于 `~/.agents/local`，用 `node scripts/hub-auto-sync.mjs status` 查看。定时任务绑定注册时的仓库路径与跟踪分支。CI 不启用自动同步。

## 运行体检与证据驱动的技能维护边界

- `node scripts/hub-doctor.mjs` 是只读装配体检：只读本地 Git 状态（不 fetch，ahead/behind 相对本地已知上游）、复用现有 status 检查，不联网、不调用模型、不自动修复；唯一写入是本机 `~/.agents/local/hub-doctor.state.json`（`--no-state` 可不写）。完整校验只在 `--verify` 时运行，耗时明显更长；它不替代 `verify` 或 pre-push 守卫，也不测技能质量。技能有效性只能按[证据驱动的技能维护](../skills/hub-maintenance/references/skill-maintenance.md)的最小试点判断；无 verifier 的写作/咨询只靠人工反馈，不自动评分。
- DSH 采集插件 `mooz-evolution-collector` **默认停用**；`node scripts/hub-evolution.mjs` 是只在排障时手动运行的 CLI，配套数据在 `~/.agents/local/evolution/`。它只保存计数元数据与 `session`/`turn` 指针，不联网、不调用模型、不读会话日志、不改仓库；`triage` 的 `state.json` 只记最近一次成功生成打包，不代表复盘完成；`manifest.head` 只是建包时的仓库 HEAD，不是实际加载版本。当前只有 DSH Host 插件可能写入信号，数据不跨机器同步，也不能回答哪个技能/为什么/是否有效。历史数据可丢弃；本机采集链路曾在 Windows DSH 0.3.0-rc.4 实测过安装与计数落盘，其他 DSH 版本/平台未验证，离线测试不等于效果验收。
- 仓库不默认安装任何调度，也不自动改技能、提交或推送；采集插件当前默认停用且本机实际已停用，启用只作排障线索。技能有效性试点仍是手工的，仓库没有自动评估框架或已完成的提升结果。试点、证据与回滚边界见[证据驱动的技能维护](../skills/hub-maintenance/references/skill-maintenance.md)，实验性索引见[hub-evolution](../skills/hub-maintenance/references/hub-evolution.md)。

## 操作系统验证边界

**CI 验证范围（配置在 GitHub Actions 运行）**

- 运行环境：`windows-latest`，Node 22，全新 runner HOME。
- 触发：每次 `push` 和 `pull_request`。
- 内容：`node scripts/hub-maintenance.mjs mount`（真实新 HOME 下的入口装配、hook 设置、对账与完整 `verify`），随后再显式运行 `node tools/skill-governance.mjs verify`。
- 权限：`contents: read`；不自动提交、推送或修改 PR，不启用自动同步任务。

**未实测 / 不在 CI 覆盖内**

- Linux 与 macOS：源码里有平台分支（例如自动同步在不同系统使用不同用户级定时机制），但本项目没有在这些系统上实测，应视为“可能有路径，但未验证支持”。愿意尝试的话，欢迎把结果反馈到 Issue（先脱敏）。
- 其他 Node 版本：低于 18 不在支持范围；CI 只实测 Node 22，18–21 与高于 22 的版本未在 CI 专门验证。
- 各技能真正执行任务所需的外部环境：飞书/即梦等官方 CLI、付费 API、本机模型服务、GPU、浏览器登录态等。`verify` 的离线回归套件主要验证仓库自身的生成物、守卫、链接、配置与离线逻辑，不代表所有技能的业务效果都已在 CI 验收。
- 自动同步定时任务在本机注册后的实际运行。
- 隔离试跑文档中的命令：Windows CI 验证的是新 HOME 下的真实 `mount`；各平台临时家目录示例未逐个实测。

CI 为绿只说明仓库自身的检查通过，不等于某个技能在你的机器上具备全部运行条件。贡献流程与 CI 要求见 [CONTRIBUTING.md](../CONTRIBUTING.md)。
