# 贡献指南

感谢你愿意改进 **Mooz Agent Harness**（仓库 [`mooz-agent-harness`](https://github.com/muzlin00-sketch/mooz-agent-harness)）。这份指南面向第一次提交 Issue 或 Pull Request 的外部贡献者，说明最短路径和几条不能越过的底线。

## 动手前先读

- [AGENTS.md](AGENTS.md)：仓库共享规则、安全边界和修改前后的责任。
- [README.md](README.md) 与 [docs/quickstart.md](docs/quickstart.md)：仓库定位、挂载和本地校验方式。
- 按你的改动触碰面读相关技能正文：
  - 写或改技能：[`skill-authoring`](skills/skill-authoring/SKILL.md)
  - 写或改知识条目：[`knowledge-library`](skills/knowledge-library/SKILL.md)
  - 改入口、挂载、生成物或自动同步：[`hub-maintenance`](skills/hub-maintenance/SKILL.md)
  - 判断技能归属、分类或审计：[`skill-governance`](skills/skill-governance/SKILL.md)
  - 除 L0 微修外的独立审查：[`feature-review`](skills/feature-review/SKILL.md)

只改错别字或单句文案不必加载全部技能；但仍请遵守 [AGENTS.md](AGENTS.md) 的隐私与修改纪律。

## 最短贡献路径

1. **Fork / 建分支**，在最新 `main` 基础上修改。只提交你这次真正改动的文件，不要顺手格式化无关文件，也不要把别人的未提交改动带进提交。
2. **改源文件，不手改生成物。** `skills/README.md`、知识库各级 README、配置模板等由生成器维护；只改技能 `SKILL.md`、知识条目、索引或模板源。
3. **对账并校验**（在仓库根目录，Node ≥ 18，推荐 22 LTS；不需要 `npm install`）：

   ```sh
   node scripts/hub-maintenance.mjs reconcile
   node tools/skill-governance.mjs verify
   ```

   `reconcile` 会刷新技能链接、目录 README、配置模板，并在最后运行 `verify`；`verify` 是完整校验入口，包含分类一致性与元数据、知识库索引与外链、私人内容守卫、技能容器链接、本机配置合法性、离线回归套件 6 组（`run-checks` 共 27 项检查）。通过时应看到 `终验通过：6 项全部为绿`。

   需要定位具体失败项时可以单独运行子集，例如 `node tools/run-checks.mjs`（离线回归聚合入口）或 `node knowledge/tools/check.mjs`（知识索引自检）。只跑这些子集不等于完成了完整校验。
4. **提交 PR**，按模板写清改了什么、怎么验证、是否涉及生成物、是否做过隐私与许可检查。CI 会在 Windows + Node 22 上运行，见[CI 与合并](#ci-与合并)。

## 各类改动要做什么

| 改动类型 | 必做事项 |
| --- | --- |
| 新增/修改技能 | 按 `skill-authoring` 写正文与元数据，按 `skill-governance` 判断归属与 `scope`/`metadata` 是否一致。技能名、描述、目录结构变化后必须运行 `reconcile` 刷新链接与目录 README |
| 新增/修改知识条目 | 按 `knowledge-library` 写条目并登记 `knowledge/index.json`；运行 `node knowledge/tools/check.mjs`，或直接 `reconcile` + `verify` |
| 新增可执行工具 | 在 `tools/registry.json` 登记入口（按工具性质放入 `tools` 或 `harnesses`，字段约定见 [tools/README.md](tools/README.md)）；把测试加入 `tools/run-checks.mjs`，或按登记表约定注明离线豁免理由。游离的 `.mjs` 会被检查拦下 |
| 修改入口、装配或校验脚本 | 按 `hub-maintenance` 理解职责边界，运行 `reconcile` 和 `verify`；不要为了变绿而放宽守卫或断言 |
| 修改文档（如本文件、`docs/`、README） | 保持命令、路径和事实与当前实现一致；相对链接要能打开；不要写入未经验证的平台或能力声明 |
| 引入或修改第三方内容 | 确认原许可允许再分发并保留署名与许可文本；更新 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。不确定就先开 Issue 讨论 |

### 生成物说明

- 生成目录 README（`skills/README.md`、知识库各级 README）和配置模板不要手改。
- 改完源文件后运行 `node scripts/hub-maintenance.mjs reconcile`，让生成物与源文件一起出现在 diff 里。
- 如果你的改动只会改动生成物、却没有对应的源文件变化，通常说明改错了地方。

## 安全与隐私底线

- **不要把密钥、令牌、cookie、私钥、密码等凭据写进仓库**，也不要写进 Issue、PR 描述或测试夹具；示例中一律用占位符。
- **不要提交个人身份资料、公司内网地址/主机名、设备指纹、私人项目内容**。本机差异放本机配置（如 `~/.agents/config/local.json`），凭据放 `~/.agents/local/` 或环境变量，不进入 Git。
- 提交前自己检查 diff 与测试日志，确认没有把真实路径、账号、内网信息或运行输出里的敏感内容带进去。`verify` 的隐私守卫只覆盖它能匹配的信号，不能替代你的判断。
- 在**公开仓库**（含历史、Release、Issue）中发现疑似泄露或其他安全问题，**不要开公开 Issue 贴细节**；请按 [SECURITY.md](SECURITY.md) 通过 GitHub Security Advisories 或维护者渠道私下报告。若泄露的是你自己的有效凭据，先吊销或轮换。

## Issue 与 Pull Request

- **小改动直接提 PR**：错别字、单句文案修正、范围明确的文档修复等。
- **大改动先开 Issue 对齐**：新增技能或工具、调整流程或校验规则、改变挂载/同步行为、跨多个模块的改动。先说明场景、动机和你考虑的取舍，避免做完才发现边界不一致。Bug 用 Bug 报告模板；功能建议用功能建议模板。
- **一个 PR 只做一件事**：把无关重构、格式化或顺手修复拆开，方便审查和回退。
- PR 请写清：问题与动机、改动范围、实际运行过的测试及结果、是否涉及生成物、隐私与许可自查结果、已知边界或未覆盖的测试。模板见 [.github/pull_request_template.md](.github/pull_request_template.md)。如果关联了 Issue，请写 `Closes #<编号>`。
- 新 Issue / PR 请使用仓库的 [Issue 模板](.github/ISSUE_TEMPLATE/) 与 PR 模板；日志与命令输出请先脱敏。

## 独立审查

除 L0 微修（单文件笔误、纯文案微调等）外，准备交付的功能改动须由**不同于实现写者的干净上下文**完成独立审查，实现者自审不能替代。审查者可以与实现者同型号或同家族，不强制跨模型家族，但必须没有继承实现过程与自我解释。若同轮修改了实现与守卫/测试预期，审查要额外确认断言仍能拦住原本要拦的错误。确实无法安排独立审查时，请在 PR 中如实说明，不要把自查写成独立审查。细节见 [`feature-review`](skills/feature-review/SKILL.md)。

## CI 与合并

- 仓库的 GitHub Actions 工作流 [`.github/workflows/verify.yml`](.github/workflows/verify.yml) 在每次 `push` 和 `pull_request` 时运行：`windows-latest` + Node 22（`actions/setup-node@v4`），权限仅 `contents: read`。
- 步骤：检出代码 → 在全新的 runner HOME 下运行 `node scripts/hub-maintenance.mjs mount`（真实入口装配、hook、对账与完整校验）→ 再显式运行 `node tools/skill-governance.mjs verify`。CI 不会提交、推送、改写 PR，也不会启用自动同步。
- **覆盖范围有限**：只在 Windows + Node 22 上运行；Linux/macOS 未实测；外部官方 CLI、凭据、付费通道、GPU 和技能的真实业务执行不在 CI 范围内。CI 全绿是必要条件，不代表所有技能在任意机器上都能运行。完整边界见 [docs/compatibility.md](docs/compatibility.md)。
- 维护者会审查并决定是否合并。合并不设固定时限；审查意见请在同一分支补充提交。

## 许可

项目自身内容采用 [MIT License](LICENSE)，Copyright (c) 2026 Mooz。提交贡献前请确认你有权按该许可提供你的内容；第三方材料适用其各自许可，并应在 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 中保留归属与许可说明。
