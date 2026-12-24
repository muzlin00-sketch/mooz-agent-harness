---
name: host-detect
description: 识别当前机器是哪台设备（开发 Mac / 开发主机 / 测试服 / 算力主机）、把「开发主机」这类名称解析成可连的地址与账号，以及把项目名解析成本机登记的项目根目录。跨机器执行命令、需要知道"我在哪台机上""目标机器怎么连"，或用户只说项目名要读项目文档时使用；不扫描网段，不凭别名、开放端口或目录名相似度推断身份与路径。
scope: universal
---

# 设备识别

身份由**本机网络指纹反查设备名册**得出，不靠人填的字段。设备事实（地址、账号、用途）**不在本技能里**；本机私有名册存于 git 外的 `~/.agents/config/devices.local.json`（可由 `AGENT_DEVICES_LOCAL` 覆盖），仓库不包含真实设备信息。

共享名册默认读技能所在仓库的 `knowledge/infrastructure/devices.json`。当公开 hub 与公司/私有知识仓分成两个目录时，在本机 `~/.agents/config/local.json` 的 `paths.devices-registry` 写入私有仓 `devices.json` 的绝对路径（或设置环境变量 `AGENT_DEVICES_REGISTRY`）即可让 `self` / `resolve` / `list` / `doctor` 看到公司设备；优先级为环境变量 > 本机配置 > 仓库内候选，`devices.local.json` 仍作为本机私有条目叠加合并。

## 三个问题，先分清问的是哪个

```bash
H=~/.agents/skills/host-detect/scripts/hostctl.mjs

node $H self                 # 我当前是哪台设备
node $H resolve "开发主机"     # 我要连的那台是哪台、怎么连
node $H project "项目名"       # 这个项目在本机的项目根在哪（不带名字列出已登记项）
node $H project add "项目名" "<项目根>"   # 登记项目根（新建项目后做这一步）
node $H project rm "项目名"               # 摘除登记
node $H doctor               # 名册与本机身份的自检
node $H list                 # 已登记设备一览
```

`self` 和 `resolve` 是**两个独立问题**：本机是谁、目标是谁。动手连机器前先 `resolve` 目标，不要拿本机信息去推目标。

## 项目根怎么来

`project` 读本机配置键 `privacy.projects`（结构在各机共享仓库，取值只在本机配置 git 外），登记形如 `{"项目名": {"path": "<项目根绝对路径>", "copy": [{"path": "...", "note": "谁在用"}], "note": "..."}}`，`path` 必须指向含 `AGENTS.md` 的目录。

- **只认登记名**：未登记就报 `unregistered` 并给出该登记什么，绝不按目录名相似度挑一个；目录不存在报 `missing`，不退回副本。
- **副本不是现行根**：同一项目的历史副本、游离副本写进 `copy` 并注明用途，读项目文档一律读 `path`。
- **写只走 `project add`**：它先校验「目录存在且含 `AGENTS.md`」、拒绝把同一目录登记给两个项目，写盘前自动备份本机配置，写后回读校验。不要手改 `local.json`，也不要在磁盘上调目录名猜。
- `doctor` 会顺带体检登记表：登记了却指不到项目根是 error；`privacy.project-names` 声明了名字却没有登记根是 warn（按名解析会落空，但不影响已有登记）。

## 身份状态怎么读

`self` 返回 `status`，遇到非 `verified` 要停下来处理，不要硬着头皮继续：

| status | 含义 | 该怎么办 |
|---|---|---|
| `verified` | 网络指纹在名册里唯一命中 | 正常使用 |
| `node-registered-only` | 登记了 ID，但网络指纹没对上（换了网卡/VPN） | 确认是否真的换了环境，必要时重登记 |
| `conflict` | 指纹指向 A，但配置登记的是 B | **停下来报告**，以指纹结果为准；stderr 会同时告警 |
| `unknown` | 本机未登记 | 按平台/目录继续工作，但涉及设备身份的动作要先登记 |
| `no-inventory` | 找不到名册 | 报告路径，别猜设备 |

`conflict` 是真实事故过的场景：配置里写了错的角色，助手据此连续认错机器。这个状态必须显式暴露，不能静默接受。

判定口径（避免误报）：`host.role` 有两种合法写法——本机角色（`personal` / `work`，给 scope 裁剪用）或设备 id（`dev-host` / `dev-mac`）。只有写成**名册里的另一个设备 id**、或写成既非设备 id 也非已知角色时才算冲突；写 `personal` / `work` 属本机角色口径，不参与身份比对。`node.json` 登记的 `node_id` 与网络指纹不一致同样算冲突。

## 解析目标时的硬约束

- **只认名册里登记的名称、别名和 ID**。名称有歧义时 `resolve` 返回 `ambiguous` 并列候选，不要自己挑一个。
- **不据别名推断角色**。别名和 SSH 别名只是名字，必须查名册确认它登记成什么；名册 `known_not` 里明确排除的地址，`resolve` 会直接拒绝。
- **目标不可达或认证失败时保留原目标报错**，不要自动换一个相似别名或猜账号重试。
- 连上后仍由 SSH 主机密钥校验远端身份，名册不替代这一步。

## 本机运行环境

1. 从本技能目录执行 `node scripts/detect_host.mjs --json`，报告中的事实只描述当前进程所在机器。
2. 核对 `platform`、`hostname`、`cwd`、`skillsRoot` 和 `runtimes`；`skillsRoot` 按脚本目录上两级定位共享技能池，移动技能后仍需检查实际路径。Windows 命令使用 PowerShell 7，含中文的多行命令写 UTF-8 脚本。
3. 项目路径由 `AGENT_PROJECT_ROOT` 显式提供；只核对存在性与 Git 标记，不遍历盘符，也不把存在目录直接认作目标项目。
4. 用 `--ports 19387,9876` 可选检查明确的本地 TCP 端点；结果标为可连接性，不代表已确认对应服务或监听进程。默认不探端口。
5. `AGENT_PYTHON`、`AGENT_PWSH` 可显式指定运行时；发现的路径和版本分别标注，探测失败保留原因。
6. 技能根按脚本自身位置推导；`CODEX_HOME` 只影响 Codex 配置目录，不改变共享技能池。远端访问另按本机已配置的目标与授权边界执行。
7. 读输出时按用途分支：`platform` 决定命令方言（Windows 走 pwsh 7），`skillsRoot` 决定脚本前导路径，`cwd` 与 `project` 决定工作目录，`runtimes` 决定用哪个解释器，`localEndpoints` 只回答「本机这个端口通不通」。管道里中文乱码时改用 `--json` 或先落文件再看。
8. 写技能或文档时按 [技能编写与存放规范](../../knowledge/知识库/通用类/技能编写与存放规范.md) 的「平台与设备措辞」：标注适用平台、路径用共享池写法、服务地址先看探测结果；「本机」只在能由探测结果当场判定时使用。

## 新增或改动设备

只改本机私有名册 `devices.local.json`，不要往技能或知识正文里抄地址：

1. 加一条设备：`id`（稳定标识，与 SSH 规范别名一致）、`display_name`、`aliases`、`endpoint`（ip / ssh_user / ssh_alias）、`match`（ips / macs / hostnames，至少一项才能自动识别）、`roles`、`description`。
2. **先分清能不能推**：真实的设备地址、账号与指纹只写 `~/.agents/config/devices.local.json`（git 外），不要提交进仓库。
3. 新机器首次使用走下面的「新机器接入」，别只写 `node.json`——那只是身份指纹，不决定装哪些技能。
4. 改完跑 `hostctl doctor`：它检查 id 重复、名称/别名冲突、`match` 缺失和本机身份冲突。

选项：`--json` 结构化输出、`--quiet` 简述（仅 detect_host）、`--help` 帮助。无需管理员权限或额外 npm 包。

## 新机器接入

一台新电脑从零到能用，按顺序做四件事。**默认按工作机处理**：工作电脑是普遍情况，私人机是例外，必须显式声明。

**第一步，认身份。** 跑 `hostctl detect_host`。认出来就不必配置；认不出来先问用户这是哪台机，不要凭 IP 段、主机名相似度或目录名猜测。

**第二步，定角色。** 什么都不写就是 `work`（只装 `work` + `universal`）。**只有当用户明确说这是私人机**，才写 `host.role: personal`——那一档会多装私人机专属的技能。判断依据是用户的话，不是你推断出来的：一台陌生机器不会因为装了个人版软件就变成私人机。

```bash
# 仅私人机需要，工作机跳过这步
echo '{"host":{"role":"personal"}}' > ~/.agents/config/local.json
```

**第三步，建链接。** `node <repo>/scripts/bootstrap-skills.mjs apply`。它会按角色裁剪、按 `requires` 跳过本机装不了的技能（缺 `lark-cli` 就不装飞书那一组），跑完 `status` 看有没有悬空或冲突。各 agent 的入口（`.codex` / `.claude` / `.zcode` 等）由 `node <repo>/scripts/link-agents.mjs apply` 指过来，全部指向同一份技能目录。

**第四步，登记项目。** 技能已装好，但**项目技能不知道项目在哪**——项目根是本机事实，不会跟着仓库走。要跑某个项目的技能时：

```bash
hostctl project <项目名>              # 先查，看有没有登记
hostctl project add <项目名> <路径>   # 没登记就加，要求目录含 AGENTS.md
```

用户只说项目名时按这个解析；解析不到就停下问清或补登记，**不要按目录名相似度猜**——猜错的代价是把过时副本当现行根，而且不会报错。

四步都做完后 `hostctl doctor` 确认身份无冲突，`bootstrap-skills.mjs status` 确认链接健康，就齐了。
