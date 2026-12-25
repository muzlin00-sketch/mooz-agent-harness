# Mooz Agent Harness · 跨设备 Agent 规则、技能与知识库

把 Agent 的通用规则、技能和经验放进一份可维护、可跨设备同步的仓库，并用 Node 脚本装配入口、生成目录、校验一致性。

网上能找到很多 `awesome-prompts` 和单独的 `SKILL.md`，但把文件收集起来不会自动解决版本分散、规则冲突、入口失效和敏感资料误入 Git 的问题。本仓库把共享内容放在明确的目录里，用一套机械入口挂载与对账。它服务于多种 Agent 工具和多台设备；也可以只取走少数自包含的技能。

> **名称说明**：项目现名 **Mooz Agent Harness**，仓库是 [`mooz-agent-harness`](https://github.com/muzlin00-sketch/mooz-agent-harness)。脚本、cron 标记、状态名和部分历史文档仍保留旧名 `agent-skills-hub`，用于兼容已有安装，不是另一个项目。

当前有 **46 项共享技能**（36 项 `scope: universal`、10 项 `scope: work`）和 **73 条知识资料**，覆盖工程设计、体系自维护、浏览器控制、内容创作、语音与多媒体等任务。

## 按需开始

### 只想试一两个纯流程技能

[`fiction-writing`](skills/fiction-writing/SKILL.md)、[`product-copywriting`](skills/product-copywriting/SKILL.md)、[`registry-first`](skills/registry-first/SKILL.md)、[`social-phenomenon-analysis`](skills/social-phenomenon-analysis/SKILL.md) 这类只靠提示词工作的技能，可以直接把整个技能目录复制到你的 Agent 能读取的技能位置。

**多数技能不能这样单拿走。** 46 项里有 33 项的 `SKILL.md` 链接到技能目录外的文件，13 项技能内的脚本直接 `import` 仓库级 `tools/lib` 等公共模块。带 `scripts/`、跨目录知识或配置的技能，请整仓 clone，或连同依赖一起复制。例如 [`hunyuan-3d`](skills/hunyuan-3d/SKILL.md) 属于 `scope: work`，依赖仓库级模块和付费 TokenHub 凭据，单独复制后连 `--help` 都会 `ERR_MODULE_NOT_FOUND`。完整分层见[兼容性说明](docs/compatibility.md#技能-scope-与依赖层级)。

### 想自举自己的 Agent 体系

先读 [`agent-system-bootstrap`](skills/agent-system-bootstrap/SKILL.md)。它是自带 `scripts/`、`templates/` 和 `references/` 的自举包：从只读盘点开始，梳理现有工具里的提示词、技能和经验，再制定迁移方案，适合已经积累了多套规则、内容重复或彼此冲突的情况。

### 想整仓接入（多工具/多设备）

```sh
git clone https://github.com/muzlin00-sketch/mooz-agent-harness.git
cd mooz-agent-harness
node scripts/hub-maintenance.mjs mount
```

`mount` 会设置 `core.hooksPath=.githooks`、对账并运行完整校验。它会自动创建共享目录 `~/.agents` 并装入 `AGENTS.md`；其它宿主入口只装配到**已存在**的工具目录（默认识别 `~/.codex`、`~/.dsh`、`~/.zcode`、`~/.claude`，可选 `~/.config/opencode`）；不存在的工具目录对应入口会被跳过——先用该工具启动一次，或手动创建目录。10 分钟步骤与失败排查见[快速开始](docs/quickstart.md)。

内容修改后用 `node scripts/hub-maintenance.mjs reconcile` 对账并校验。脚本按仓库路径工作，不写死盘符，不自动提交或推送；可选的定时同步只做快进拉取，不自动 push。更多边界见[兼容性说明](docs/compatibility.md)。

## 给刚接入的 Agent

按这个顺序读取，按任务需要深入：

1. [`AGENTS.md`](AGENTS.md) — 共享规则和安全边界，动手前先读。
2. [`skills/`](skills/README.md) — 任务流程，按当前请求选择相关技能，再读对应 `SKILL.md`。
3. [`knowledge/`](knowledge/知识库/README.md) — 背景资料与规范，机器索引在 [`knowledge/index.json`](knowledge/index.json)。
4. [`tools/`](tools/README.md) — 可复用脚本和公共库，运行前先看说明与适用边界。
5. [`docs/`](docs/README.md) — 入门、兼容性与贡献等对外文档。

不要把本机凭据、个人身份资料、私人项目内容或公司内网信息带进共享仓库。需要本机差异时，放在本机配置或环境变量中。

## 仓库里有什么

| 路径 | 内容 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 所有入口共用的规则、安全边界和技能路由 |
| [`skills/`](skills/README.md) | 46 项按任务触发的流程，每项技能独立维护 |
| [`knowledge/`](knowledge/知识库/README.md) | 73 条分类资料与机器可读索引 |
| [`tools/`](tools/README.md) | 可复用脚本和公共库，可执行脚本登记在 `tools/registry.json` |
| [`scripts/`](scripts/) | 技能入口装配、生成、维护与同步脚本 |
| [`config/`](config/) | 配置键注册表和派生模板，不存真实本机取值 |
| [`dsh/`](dsh/README.md) | 脱敏配置模板及用户自定义插件相关内容 |
| [`docs/`](docs/README.md) | 入门、兼容性等对外文档 |

目录类 README（`skills/README.md`、知识库各级 README）和配置模板由生成器维护，不要手工修改。`dsh/plugins.manifest.json` 用于登记额外安装的第三方或社区插件；DSH 官方内置插件和 bundle 随 DSH 更新，不纳入同步清单。

## 文档导航

| 想做什么 | 读什么 |
| --- | --- |
| 10 分钟完成首次接入、隔离试跑或失败排查 | [快速开始](docs/quickstart.md) |
| 看宿主矩阵、`scope`/依赖层级、系统与自动同步边界 | [兼容性说明](docs/compatibility.md) |
| 提 Issue 或 Pull Request | [贡献指南](CONTRIBUTING.md) |
| 私下报告安全问题 | [安全策略](SECURITY.md) |

## 环境与兼容性摘要

- **Node.js ≥ 18**，推荐 22 LTS（CI 只在 Node 22 实测；18–21 未在 CI 实跑）。脚本使用 ESM 和 Node 内置模块（含内置 `fetch`），**没有根 `package.json`，不需要 `npm install`**。
- **Git**。Windows 上不少技能假定 **PowerShell 7**（`pwsh -NoProfile`），具体以各技能正文为准。
- **操作系统**：CI 配置为在 `windows-latest`（Node 22）运行完整挂载校验；Linux/macOS 的源码里有分支，但本项目未实测，不能视为已验证支持。
- **技能层级**：`scope: universal` 是通用技能；`scope: work` 是工作场景技能，**不等于私密**，但很多需要本机环境、凭据或付费通道。公开仓库不包含私密技能与本机配置。
- **宿主**：为 `~/.agents`、Codex、DSH、ZCode、Claude Code 和可选的 opencode 装配入口；这不是对 Cursor、Gemini CLI、GitHub Copilot 的原生适配。完整矩阵见[兼容性说明](docs/compatibility.md)。

## 一键挂载与本地校验

在仓库根目录：

```sh
node scripts/hub-maintenance.mjs mount
node scripts/hub-maintenance.mjs reconcile
node tools/skill-governance.mjs verify
```

`mount` 用于新机器/新克隆（接管 hooks、对账并校验）；`reconcile` 用于内容改动后刷新生成目录并校验。`verify` 是完整的本地校验入口，包含 6 组：分类一致性与元数据、知识库索引与外链、私人内容守卫、技能容器链接、本机配置合法性、离线回归套件（`run-checks` 共 27 项检查）。只跑其中几条命令不等于完整校验。通过时终端会打印 `终验通过：6 项全部为绿`，退出码为 0。

想在不碰真实用户目录的情况下试跑，按[快速开始里的隔离试跑](docs/quickstart.md#隔离试跑可选)操作。失败时先看输出指出的具体检查组，再对照[失败排查](docs/quickstart.md#失败排查)。

## 运行体检与证据驱动的技能维护

```sh
node scripts/hub-doctor.mjs            # 只读体检；默认 quick checks
node scripts/hub-doctor.mjs --verify   # 额外运行完整校验（耗时）
```

`hub-doctor` 只测装配/运行健康（仓库本地状态、钩子、提示词入口、技能装配、链接守卫与自动同步状态），不测技能质量；不联网、不改仓库、profile 或计划任务，唯一写入是本机 `~/.agents/local/hub-doctor.state.json`（`--no-state` 可关闭）。技能是否该改按[证据驱动的技能维护](skills/hub-maintenance/references/skill-maintenance.md)判断：区分装配健康、触发使用与有效性，至少 2 个独立 case 复现才做最小试点；自动只留下异常线索、复现材料与候选草稿，判断、合并、回滚由人决定。DSH 采集插件 `mooz-evolution-collector` **默认停用**；配套的 `hub-evolution` CLI 是实验性故障索引，仅在排障时手动运行，只存计数元数据，不能回答哪个技能/为什么/是否有效，见[实验性信号索引](skills/hub-maintenance/references/hub-evolution.md)。两者数据都在 Git 外、可丢弃，仓库是唯一真源；仓库不默认安装任何调度，也不自动改技能或提交/推送。

## 本机配置与安全

仓库只保存适合共享的通用资产。本机设备名册、项目目录、模型端点等差异放进本机配置；密钥、cookie 等凭据放在 `~/.agents/local/` 或环境变量中，真实值不写入仓库。

公司内网地址、设备指纹、私人项目资料和个人身份数据不属于共享内容。安全问题请按 [`SECURITY.md`](SECURITY.md) 私下报告，**不要**在公开 Issue 中贴出密钥、访问令牌、内网地址或其他敏感信息。

## 参与、第三方内容与许可

- 贡献流程、测试要求和 CI 覆盖范围见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。
- 飞书 `lark-*`、即梦 `dreamina-canvas-cli` 等第三方官方技能通过各自官方 CLI 安装，不随本仓库分发。仓库内 `ui-build` 包含第三方衍生内容，其许可见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- 本项目采用 [MIT License](LICENSE)，Copyright (c) 2026 Mooz。
