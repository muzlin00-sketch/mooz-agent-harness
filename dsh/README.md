# DSH 插件与配置同步基线

本目录是 DSH（DeepSeek Harness）桌面 profile 的跨设备可移植插件基线，只做三件事：登记用户额外安装的第三方插件、提供脱敏的本机覆盖模板、保存少量自研或自定义改动插件的干净源码。

> **边界：官方内置插件随 DSH 自身更新，无需纳入本清单；本目录只同步用户额外安装的第三方插件地址与自定义改动源码。**

多数第三方或独立插件只登记安装标识（npm 包名与参考版本）或仓库地址，不复制 `node_modules`、独立仓库源码、语音包或大体积资源。只有自研、有自定义改动且没有独立上游托管的插件，才把干净源码放入 `plugins/`。

## 目录结构

```text
dsh/
├── README.md                       # 本说明
├── plugins.manifest.json           # 单一数据源：npm / Git / 自定义插件登记
├── cordis.patch.template.yml       # 脱敏的本机补丁模板（含按机覆盖占位区）
└── plugins/
    ├── subagent-model-gate/        # 自定义文件插件干净源码（默认停用）
    │   ├── index.js                # 插件入口
    │   ├── README.md               # 语义、验证与回滚说明
    │   ├── extract-runtime.mjs     # 从本机 app.asar 提取测试运行环境
    │   └── test/*.mjs              # 4 个测试文件；test/runtime/ 不入库
    └── evolution-collector/        # 自研 bundle 包（实验性，默认停用）
        ├── package.json            # 包元数据，dsh.bundle.patch 指向自带补丁
        ├── cordis.patch.yml        # 插入 mooz-evolution-collector 行（默认停用）
        ├── index.js                # Host-only 插件入口（只监听 session/event）
        ├── icon.svg                # 插件图标
        ├── README.md               # 采集范围、配置、验证与回滚
        ├── docs/DETAIL.md          # 扩展说明
        ├── locale/*.json           # 插件标题与描述
        └── test/collector.test.mjs # 离线单测
```

## 文件职责

- **`plugins.manifest.json`**
  - `npmPlugins`：10 个第三方 npm 包，记录精确包名、参考版本、用途、安装方式，以及是否列入基线 profile bundles。
  - `gitPlugins`：独立仓库维护的插件。`dsh-whale-widget` 只登记仓库地址与 `link:<本地克隆路径>` 挂载方式，不复制其源码、语音包或资源。
   - `customPlugins`：随本仓同步的自定义插件。`subagent-model-gate` 是宿主侧子代理选模闸门，默认停用，入口为 `dsh/plugins/subagent-model-gate/index.js`。`mooz-evolution-collector` 是**实验性轮次结果索引，默认停用**（`enabledByDefault: false`）；它按 **bundle 包**登记，`path` 指向包根目录 `dsh/plugins/evolution-collector`（入口为该目录下的 `index.js`，安装时用目录的绝对路径）。
  - `referenceVersion` 是基线机器的参考版本，不是跨设备强制锁定；新设备可安装同版本或与当前 DSH 兼容的版本。基线里 `dsh-ops` 只在依赖中声明、未列入 profile bundles，按需决定是否启用。
- **`cordis.patch.template.yml`**
  - 它是一份**合并参考**，不能整文件覆盖本机 `~/.dsh/profiles/desktop/cordis.patch.yml`。
  - 保留可移植的通用界面偏好、第三方插件启用行、通用搜索组合，以及模型 provider、权限预设、子智能体选模、远程访问/受信任 Host、`pwsh-sandbox` 路径等按机覆盖的占位区。
  - `<DSH_HUB_DIR>` 替换为本仓在目标机器上的实际绝对路径；`<LOCAL_CLONE_DIR>`、`<MODEL_PROVIDER_ID>`、`<TRUSTED_HOST>` 等同理。所有占位符都只在目标机器替换，真实值不入库。
  - patch 层的 `config` 是**整段替换**而非深合并：保留某行时，按该机器实际配置把整行抄全。
  - 搜索组合中 `searchProvider: modsearch` 由 `@liustack/modsearch` 注册，`fetchProvider: fs-quality-fetch` 由 `dsh-free-search` 注册；停用或卸载其中任一插件前，先调整或删除模板里的 `web` 行，避免指向未注册的 provider。
  - 远程访问占位区提醒：`remote-web-ui` 的 `trustedHosts` 与宿主 `connection`（`@deepseek-ai/dsh-client-connection`）的 `trustedHosts` 必须列同一组本机地址，缺一处就可能 403；具体地址与配对参数只写本机配置。
  - `subagent-model-gate` 的 insert 行默认 `disabled: true`，日志默认写在 `index.js` 同目录的 `gate.log*`；需要启用时保持日志在仓库外，或在配置里用 `logFile` 指向本机运行目录。
- **`plugins/subagent-model-gate/`**
  - 自研插件源码与测试。默认停用（基线采用「继承父模型」模式）。设计语义、验证步骤与回滚方式见目录内的 `README.md`。
  - 只有确实要按「设置 → 插件 → 子智能体 → 模型选择」的勾选清单强制校验每次子代理派发与续聊时，才把模板里的 `disabled` 改为 `false` 并重启 DSH。配套的 `subagent-model-selection-settings` 开关由本机设置页维护。
  - 运行产生的 `gate.log*`、以及测试运行环境 `test/runtime/` 不入库。
- **`plugins/evolution-collector/`**
   - 与 `subagent-model-gate` 不同：它是**bundle 包**（`package.json` 的 `dsh.bundle.patch` 引用自带 `cordis.patch.yml`），通过 `plugin_manager` 的 `install_bundle` 以本目录**绝对路径**安装；它是**实验性轮次索引，默认停用**，只记录计数元数据供排障线索，不校验或拦截工具调用、不 steer/inject/followup、不调用 LLM、不写正式库、不自动改技能。
   - 启用后，Host-only 插件只监听 `session/event`，在 `turn/end` 时把异常结束、工具失败或重试的轮次记为高优先级信号，普通成功轮次按 `sampleOneIn` 做确定性抽样（默认约 5%）；`arguments` 只用于内存哈希，不保存聊天原文、提示词、工具参数/输出或错误文本。写入失败静默丢弃，不打断会话。
   - 数据只在 `~/.agents/local/evolution/`（`inbox/`、`triage/`、`state.json`），在 Git 外、可丢弃；信号仅作故障排查线索，不是质量证据；`state.json` 只记最近一次成功生成打包，不代表复盘完成。模板不重复添加该插件的 insert 行：包自带 patch 已声明，重复配置反而可能与 bundle 冲突。
   - 启用与回滚：安装后默认不采集；启用采集必须在 profile 配置/补丁显式把该插件行 `config.enabled` 设为 `true` 并确认插件行本身启用后重载。`set_plugin(target=<entryId>, enabled=...)` 只启停整个插件，不能改 `config`。停用整个插件先用 `list_plugins` 找实际 entry（本机实测 `include:mooz-evolution-collector`，不同版本/安装以返回为准），再 `set_plugin(target=<entryId>, enabled=false)` 并查看返回的 `application`/`nextStep`；彻底卸载用 `list_bundles` 查看后再用 `remove_bundle`（或当前工具支持的对应动作），不要手工删除包自带 patch 行。停用/卸载只停止后续写入，不自动删除历史信号。采集范围与更多边界见插件 `README.md`。

## 新设备接入

1. **取仓库、备份本机配置**：把本仓克隆到本机目录（即 `<DSH_HUB_DIR>`）；确认 DSH 桌面版已初始化，并备份 `~/.dsh/profiles/desktop/package.json` 与 `~/.dsh/profiles/desktop/cordis.patch.yml`。
2. **安装 npm 插件**：按 `npmPlugins` 安装需要的包（`dsh-ops` 等当前不用的可不装）。两种方式任选：
   - 在 DSH 里调用 `plugin_manager`（`action: "install_bundle"`，`target` 为 `<包名>@<参考版本>`），或用桌面端插件管理器安装；
   - 在 DSH 退出后执行 `dsh plugin --profile desktop add --save-exact <包名>@<参考版本>`，并把包名加入该 profile `package.json` 的 `dsh.profile.bundles`。

   装完回读 `package.json`，确认依赖与 profile bundles 都符合预期。桌面版正在运行时优先走插件管理器，避免与运行中的宿主争用 profile。
3. **挂载 Git 插件**：按 `gitPlugins` 的 `repo` 地址把独立仓库克隆到本机任意独立目录 `<LOCAL_CLONE_DIR>`，再以 `link:<LOCAL_CLONE_DIR>` 作为安装 spec 挂载（`plugin_manager` 的 `install_bundle`，或在依赖中写 `"dsh-whale-widget": "link:<LOCAL_CLONE_DIR>"` 后把 `dsh-whale-widget` 列入 profile bundles）。不要把它拷进本仓。
4. **合并补丁模板**：以本机现有 patch 为底，只把模板里需要的条目合并进去；把用到的占位符替换为目标机器的真实值。模型 provider、权限预设、子智能体选模、远程访问与受信任 Host 等占位区按需取消注释，凭据只放本机凭据库或本机环境。合并后先做 `--dump-config` 校验，再按当前平台方式重启（校验与安全重启流程见 `../skills/dsh-platform/SKILL.md`；桌面 profile 被运行中的应用独占时，不要直接再启动一个桌面实例）。
5. **安装演化采集器（实验性，默认停用）**：确认本仓 `dsh/plugins/evolution-collector` 目录存在后，在 DSH 中用 `plugin_manager` 的 `install_bundle`，`target` 填该目录在本机的**绝对路径**（不是 npm 包名，也不要只指向 `index.js`）。包内 `cordis.patch.yml` 声明插件行，无需在模板或本机 patch 中再加重复的 insert；`dsh/plugins.manifest.json` 的 `enabledByDefault` 为 `false`，**装后默认不采集**。要启用时，先在 profile 配置/补丁把该插件行的 `config.enabled` 显式设为 `true` 并确认插件行处于启用状态，再重载；`set_plugin(target=<entryId>, enabled=true/false)` 只启停整个插件，不能改 `config`。本机此前实测 Windows DSH 0.3.0-rc.4 本地 bundle 安装 `application=applied`，启用后真实子会话工具失败会写入一条 `high` 计数元数据信号；默认停用，启用仅作故障排查线索，不是质量证据。停用/卸载：`list_plugins` 找实际 entry（本机实测 `include:mooz-evolution-collector`，以实际为准）→ `set_plugin(..., enabled=false)` 并看返回 `application`/`nextStep`；彻底卸载用 `list_bundles`/`remove_bundle`（或当前工具支持动作），不要手工删除包自带 patch 行；不会自动删除历史信号。
6. **可选：启用自定义闸门**：默认保持模板里 `subagent-model-gate` 的 `disabled: true`。确认需要后，把 `<DSH_HUB_DIR>` 换成实际路径、把 `disabled` 改为 `false`，重启 DSH；若同时启用「子智能体 → 模型选择」开关，闸门才会参与校验。
7. **验证**：确认 DSH 正常启动、已装插件按预期出现，搜索与抓取可用。启用闸门的机器按 `plugins/subagent-model-gate/README.md` 的加载与验证步骤核对运行日志和实际路由。采集器为实验性默认停用；安装后先确认插件行状态与本机 profile 的 `config.enabled`，默认不应采集。仅排障需要时按步骤 5 显式启用并开启真实会话触发工具失败，再用 `node scripts/hub-evolution.mjs inbox` 查看收件箱中的计数信号（应含 `source: "dsh"`，不含工具参数/输出原文）；用完停用。历史本机 Windows DSH 0.3.0-rc.4 曾实测安装与启用后的计数落盘；其他 DSH 版本/平台、插件页显示与真实计划任务投递仍未验证；离线单测也不等于全部验收。仓库侧可先运行 `node scripts/hub-doctor.mjs` 检查整体装配状态。

## 自定义插件测试

```powershell
Set-Location plugins/subagent-model-gate

# 只跑不依赖宿主运行环境的单测（无需 test/runtime）
node --test test/gate.test.mjs

# 真实依赖用例需要先从本机 DSH 的 app.asar 提取运行环境（结果不入库）
node extract-runtime.mjs "<DSH_INSTALL_DIR>/resources/app.asar" "test/runtime/node_modules"

# 四个测试文件全部运行
node --test
```

测试运行环境与日志可能由 `extract-runtime.mjs` 和运行时重新生成本地文件，二者都不要提交。

演化采集器不依赖宿主运行环境，使用系统临时目录做离线单测（已纳入 `tools/run-checks.mjs`）：

```powershell
# 在仓库根目录
node --test dsh/plugins/evolution-collector/test/collector.test.mjs
```

采集器是默认停用的实验性轮次索引；离线单测只验证逻辑与包结构。本机曾在 Windows DSH 0.3.0-rc.4 实测本地 bundle 安装（`application=applied`）与启用后的 `high` 计数元数据落盘；其他 DSH 版本/平台、插件页显示与真实计划任务投递仍未验证。

## 什么不入库

- 任何密钥、令牌、cookie、口令或凭据文件，以及真实邮箱等个人身份信息。
- 含用户名或盘符的本机绝对路径、内网地址、私有组网域名、私有或公网服务域名，以及各类本机连接/覆盖地址字段的真实取值。
- 会话、运行日志、截图、构建产物与测试运行环境（如 `node_modules`、`test/runtime/`、`gate.log*`）。
- 第三方包的依赖树与源码副本、独立仓库的整仓拷贝、语音包等大体积资源。
- 未经授权同步的本机维护副本。
- `~/.agents/local/` 下的体检状态（`hub-doctor.state.json`）与本机演化数据（`evolution/` 的收件箱、triage 证据包、提案）。

提交前应对 `dsh/` 全目录做敏感词与路径扫描，确认无真实凭据、个人路径、内网地址或私有域名；同时确认没有上述运行产物混入暂存区。
