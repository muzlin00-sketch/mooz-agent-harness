# 快速开始：10 分钟接入 Mooz Agent Harness

这份文档给第一次接触本仓库的人：从克隆、挂载到跑通校验。只想复制一个技能、或想在隔离环境里试跑，可以跳到[按需选择](#按需选择整仓还是单技能)或[隔离试跑](#隔离试跑可选)。

> 项目现名 **Mooz Agent Harness**，仓库是 `mooz-agent-harness`；脚本、cron 标记和状态名里的 `agent-skills-hub` 是兼容旧安装的历史名称。

## 前提

| 项目 | 要求 |
| --- | --- |
| Node.js | **≥ 18**，推荐 **22 LTS**（CI 只在 Node 22 实测；18–21 未在 CI 实跑）。脚本使用 ESM 和 Node 内置模块（含内置 `fetch`），没有第三方 npm 依赖 |
| Git | 需要；挂载会设置仓库本地的 Git hooks |
| npm / 依赖安装 | **不需要**。仓库根目录没有 `package.json`，不用运行 `npm install` |
| Shell | Windows 上不少技能假定 **PowerShell 7**（`pwsh -NoProfile`）；普通挂载和校验用 Node 命令即可 |
| 操作系统 | CI 配置为在 `windows-latest` 运行完整挂载校验；Linux/macOS 源码中有分支，但本项目**未实测**，见[兼容性说明](compatibility.md#操作系统验证边界) |

## 第一次整仓接入

### 1. 克隆并确认工具版本

```sh
git clone https://github.com/muzlin00-sketch/mooz-agent-harness.git
cd mooz-agent-harness
node --version
git --version
```

### 2. 准备你实际使用的工具目录（按需）

`mount` 只把入口装配到**已经存在**的工具目录。默认识别：

- `~/.agents`（共享通用入口与技能总库）
- `~/.codex`（Codex）
- `~/.dsh`（DSH）
- `~/.zcode`（ZCode）
- `~/.claude`（Claude Code，规则文件名是 `CLAUDE.md`）
- `~/.config/opencode`（opencode，可选，存在才装配）

某个目录不存在时，对应入口会被跳过，**不算错误**。想接入哪个工具，就先启动该工具一次让它建好目录，或手动创建目录。例如只要 Codex 入口时：

```powershell
# PowerShell 7
New-Item -ItemType Directory -Force "$env:USERPROFILE\.codex" | Out-Null
```

```sh
# macOS / Linux（未实测，仅示意）
mkdir -p ~/.codex
```

没有安装 Codex 的机器**不需要**为了通过校验而创建 `~/.codex`；挂载会跳过不存在的入口，空 HOME 也应一次挂载并通过 6 项校验。共享目录 `~/.agents` 是例外：`mount` 会在需要时自动创建它并装入 `AGENTS.md`，无需手动准备；其它工具目录仍不会自动创建。

### 3. 挂载

在仓库根目录运行：

```sh
node scripts/hub-maintenance.mjs mount
```

它会：

1. 把本仓库本地的 `core.hooksPath` 设为 `.githooks`（若已指向别处，会停止并报告，不覆盖你的自定义钩子）；
2. 对各工具入口和技能链接做对账，刷新生成的目录 README 与配置模板；
3. 运行 `node tools/skill-governance.mjs verify` 做完整终验。

通过时最后会看到 `终验通过：6 项全部为绿`，退出码为 0。输出里的“跳过（目录不存在）”或“requires 不满足跳过”属于正常的本机裁剪，不是失败。`mount` 不会 `git add`、`commit` 或 `push`。

### 4. 校验（可单独重跑）

```sh
node tools/skill-governance.mjs verify
```

这是完整的本地校验入口，共 6 组：分类一致性与元数据、知识库索引与外链、私人内容守卫、技能容器链接、本机配置合法性、离线回归套件（`tools/run-checks.mjs` 共 27 项检查）。`mount` 已经跑过一遍；单独再跑一次没有副作用，适合改动后确认。

### 5. 定期自动同步（可选）

默认不启用。需要时在挂载时加参数，或在已挂载后单独安装：

```sh
node scripts/hub-maintenance.mjs mount --with-autosync
# 已经挂载过：
node scripts/hub-auto-sync.mjs install
node scripts/hub-auto-sync.mjs status
```

自动同步只在工作区干净、位于正常跟踪分支且本地不领先、仅落后上游时，执行 `fetch` 和 `merge --ff-only`；从不自动 `push`、`rebase`、`reset`、切分支或 stash。不满足条件时会跳过并记录原因。详见[兼容性说明](compatibility.md#挂载钩子与自动同步的边界)。

### 6. 运行体检与经验复盘（可选）

- **装配体检**：每日或版本变化后运行 `node scripts/hub-doctor.mjs`。默认只跑 quick checks（仓库本地状态、钩子、提示词入口、技能装配、链接守卫、自动同步状态），不联网、不 fetch、不改仓库或 profile；唯一写入是 `~/.agents/local/hub-doctor.state.json`（`--no-state` 不写）。`--verify` 才运行完整校验，耗时明显更长并把 `lastVerify` 写入状态文件；`--strict` 把 warn 计为失败，`--json` 输出合法 JSON。
- **经验信号**：安装 DSH 采集插件后，异常结束、工具失败/重试的轮次与约 5% 的正常成功轮次会以脱敏元数据写入 `~/.agents/local/evolution/inbox/`；插件只采集，不调用 AI、不打断会话、不改正式库，安装与回滚见 [DSH 插件基线](../dsh/README.md)。本机 Windows DSH 0.3.0-rc.4 已实测本地 bundle 安装与真实子会话工具失败写入一条 high 计数元数据信号；其他 DSH 版本/平台未验证。先运行 `node scripts/hub-evolution.mjs inbox` 看摘要；`node scripts/hub-evolution.mjs triage` 只在最新窗口（默认 50 条，`--max-signals` 可调）出现未复盘的新信号时在 `~/.agents/local/evolution/triage/<batchId>/` 下生成 `pack.md` 与 `manifest.json`；它不调用模型、不读会话日志、不改仓库，空收件箱或无新信号退出 0，`--force` 才强制重建。
- **独立复盘**：由独立干净上下文会话按[运行体检与经验复盘手册](../skills/hub-maintenance/references/hub-evolution.md)执行，候选只写 `~/.agents/local/evolution/proposals/`，不自动改库、提交或推送。每日/每周调度当前不由仓库自动安装；需要时由用户或运维用 DSH Schedule 或宿主计划任务另起独立会话运行，可选最小配置示例见手册第 7 节。周度调度未安装/未实测，回放实验未执行。上述本地数据都在 Git 外且可丢弃，Git 仓库是唯一真源。

## 失败排查

先看 `verify` 输出里具体是哪一组失败，再对症处理。不要靠删目录、放宽校验或绕过守卫让结果变绿。

| 现象 | 常见原因与处理 |
| --- | --- |
| 输出里某个入口显示“跳过”，没有生成 Codex/DSH 等入口 | 对应工具目录不存在，这是正常行为，不是失败。启动一次该工具或手动创建目录后重跑 `mount`。没有安装的工具不必创建 |
| 提示 `core.hooksPath 已设置…` 并退出 | 本仓库已有自定义钩子。先把你自己的钩子与 `.githooks` 合并，再手动 `git config --local core.hooksPath .githooks`，然后重跑 `mount`；不要直接覆盖原设置 |
| 提示“同名条目已存在且不是链接”或“链接目标冲突” | 工具目录里已有同名实体目录，或链接指向别处。先确认并备份这个条目，再人工处理；不要删除整个技能目录“重装” |
| 出现“按 requires 跳过（本机不满足）” | 这是预期的本机裁剪：技能在 `SKILL.md` 的 `metadata.requires` 里声明了所需命令、技能或依赖，而当前机器不满足。需要该技能时按提示补齐依赖并查[兼容性说明](compatibility.md#技能-scope-与依赖层级)；不要让脚本跳过校验 |
| `本机配置合法性` 失败 | 检查 `~/.agents/config/local.json` 是否存在语法错误或不合法的键。仓库不保存真实本机配置，请在本机修正 |
| `技能容器链接` 失败 | 按 `check-links` 输出的具体条目处理。常见原因是总库里出现实体副本、悬空/错位链接或旧布局残留；先备份，再按输出人工整理。可以重跑 `reconcile`，但不要用清空整个技能目录来“修复” |
| `私人内容守卫` 失败 | 待提交内容里命中了本机配置的隐私信号。移除共享库中的内网地址、私人项目名或个人资料；若怀疑是**公开仓库**里的泄露，不要贴到公开 Issue，按 [SECURITY.md](../SECURITY.md) 私下报告 |
| Windows 建链接报权限类错误（如 `EPERM` / `EACCES`）或跨卷失败 | 脚本需要在家目录与仓库之间创建链接。确认目标目录可写；跨卷时把仓库放到与家目录同卷，或按脚本提示开启 Windows 开发者模式；不要用管理员权限强行覆盖已有文件 |
| `离线回归套件` 失败 | 先运行 `node tools/run-checks.mjs` 看具体哪个子套件失败。多数测试是离线用例，用到 `os.tmpdir()` 临时目录；仍然失败时请附带完整输出和环境信息提 Bug，**先脱敏** |
| hooks 没有生效 | `git config --get core.hooksPath` 应返回 `.githooks`；不是的话重跑 `node scripts/hub-maintenance.mjs mount`。注意 `git push --no-verify` 之类的 Git 参数可以绕过本地钩子，本地钩子不是服务端强制 |
| 自动同步没有更新 | 运行 `node scripts/hub-auto-sync.mjs status` 看最近结果和原因（如工作区脏、分叉、未配置上游、网络错误）。脏工作区先自己提交/保存；分叉先人工整合。不要强推或删除锁文件 |

还有一类“失败”来自复制技能：如果只复制了 `SKILL.md`，运行时报 `ERR_MODULE_NOT_FOUND` 或找不到 `references/` 下的文件，说明这个技能依赖仓库里的其他模块，需要整仓 clone 或补齐依赖。见下一节。

## 按需选择：整仓还是单技能

### 整仓接入（推荐）

只要你想用带 `scripts/`、跨目录知识或仓库级公共模块的技能，或者要跨多台设备/多个工具同步，就按上面的步骤整仓接入。46 项技能里有 33 项的 `SKILL.md` 含指向技能目录外的相对链接，13 项技能内的脚本直接 `import` 仓库级 `tools/lib` 等模块——单独拿走一个目录通常会缺文件。

### 单技能

| 档位 | 例子 | 怎么用 |
| --- | --- | --- |
| **纯流程/提示词**：正文只靠提示词工作，不引用目录外文件、不带脚本 | [`fiction-writing`](../skills/fiction-writing/SKILL.md)、[`product-copywriting`](../skills/product-copywriting/SKILL.md)、[`registry-first`](../skills/registry-first/SKILL.md)、[`social-phenomenon-analysis`](../skills/social-phenomenon-analysis/SKILL.md) | 把**整个技能目录**复制到你的 Agent 能读取的技能位置即可 |
| **自带脚本/模板的自举包** | [`agent-system-bootstrap`](../skills/agent-system-bootstrap/SKILL.md) | 复制整个目录（含 `scripts/`、`templates/`、`references/`），按它的 `SKILL.md` 执行 |
| **依赖仓库或本机环境**：有指向目录外的链接、脚本 `import` 仓库模块，或需要本机凭据/通道/GPU | [`hunyuan-3d`](../skills/hunyuan-3d/SKILL.md)（`scope: work`，依赖仓库级模块和付费 TokenHub 凭据）；`voice-quick-call`、`image-agent` 等还需要本机已配置的推理端点或调用通道 | **整仓 clone**，或连同其依赖一起复制；并按技能正文准备本机环境 |

注意：

- 只有上表这类纯流程技能适合“复制目录就用”；不能因为某项是 `scope: universal` 就推断它自包含。
- `scope: work` 只是使用场景分类，**不等于私密**；公开仓库里它们的正文可读，但很多要配合本机环境、凭据或付费通道才能运行。
- 这里说的“复制即可”只表示技能内容不依赖仓库其他文件。如何让某个具体工具发现技能，取决于该工具自身的规则；本仓库不提供 Cursor、Gemini CLI、GitHub Copilot 的原生适配。

## 隔离试跑（可选）

想先看看 `mount` 会做什么、又不想改动真实家目录，可以在临时目录里克隆，并把脚本看到的家目录指向临时目录。以下示例**只使用临时目录**，不会写入真实的 `~/.agents`、`~/.codex` 等位置。

PowerShell 7：

```powershell
$trialRoot = Join-Path $env:TEMP ("mooz-trial-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $trialRoot | Out-Null
git clone --depth 1 https://github.com/muzlin00-sketch/mooz-agent-harness.git (Join-Path $trialRoot "repo")
$trialHome = Join-Path $trialRoot "home"
New-Item -ItemType Directory -Force -Path $trialHome | Out-Null
# 可选：模拟已安装某个工具，让它的入口也被装配
New-Item -ItemType Directory -Force -Path (Join-Path $trialHome ".codex") | Out-Null
Push-Location (Join-Path $trialRoot "repo")
$env:HOME = $trialHome
$env:USERPROFILE = $trialHome
$env:APPDATA = Join-Path $trialRoot "appdata"
$env:LOCALAPPDATA = Join-Path $trialRoot "localappdata"
$env:GIT_CONFIG_GLOBAL = Join-Path $trialRoot "gitconfig-global"
$env:GIT_CONFIG_SYSTEM = Join-Path $trialRoot "gitconfig-system"
node scripts/hub-maintenance.mjs mount
Pop-Location
```

macOS / Linux（示意，未实测）：

```sh
trial_root="$(mktemp -d)"
git clone --depth 1 https://github.com/muzlin00-sketch/mooz-agent-harness.git "$trial_root/repo"
mkdir -p "$trial_root/home" "$trial_root/home/.codex"
cd "$trial_root/repo"
HOME="$trial_root/home" USERPROFILE="$trial_root/home" APPDATA="$trial_root/appdata" LOCALAPPDATA="$trial_root/localappdata" GIT_CONFIG_GLOBAL="$trial_root/gitconfig-global" GIT_CONFIG_SYSTEM="$trial_root/gitconfig-system" node scripts/hub-maintenance.mjs mount
```

说明：

- 上面的环境变量只影响当前终端会话；不要把临时家目录写进 shell 配置文件。
- `AGENT_ASSET_HOME` / `AGENT_ASSET_REPO` 是给单元测试、局部脚本调试用的覆盖变量，**不是全流程隔离入口**：只设它们时，部分全局检查会找不到临时布局里的其它目录而误报失败（例如知识索引）。全流程试跑请像上面一样设置临时的 `HOME` / `USERPROFILE`（Windows 再加 `APPDATA` / `LOCALAPPDATA` / `GIT_CONFIG_*`），不要设置 `AGENT_ASSET_HOME`。
- 隔离命令是给你的试跑示例；本项目 CI 实际验证的是 Windows runner 全新 HOME 下的 `mount`，未对每个平台逐一实测。
- 试完请先核对终端里打印的临时目录路径，确认只删除那个临时目录；不要对真实家目录执行递归删除。

## 下一步

- 了解宿主、依赖层级、系统与 Node 验证边界：[兼容性说明](compatibility.md)
- 想修文档、技能或脚本：[贡献指南](../CONTRIBUTING.md)
- 发现泄露或安全问题：按 [SECURITY.md](../SECURITY.md) 私下报告
