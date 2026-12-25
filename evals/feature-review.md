# `feature-review` 最小试点：真实环境/验证一致性检查

状态：**已执行（2026-12-25）；候选丢弃**。baseline 与 candidate 各由全新只读 reviewer 在冻结包上运行一次；未达预注册通过线，未修改 `skills/feature-review/SKILL.md`。执行事实与边界见[执行记录](#执行记录)，评分、判定与决定见[结果（解盲后填写）](#结果解盲后填写)。

## 目标与非目标

**目标**：检查一个很小的技能提示增量，是否让独立审查更容易在真实历史代码中指出环境、路径、链接身份或外部验证口径造成的漏审，同时不把已经有合理隔离/回归证据的实现误报为必须改。

**非目标**：不是 `feature-review` 的完整 benchmark；不估计技能的普遍质量，不证明单一技能的纯因果效果，不评估模型总体能力，不运行真实 CI，不回放真实副作用，不把历史样本外推为所有平台的正确性。

## 候选技能与精确文本

候选技能：`skills/feature-review/SKILL.md`。

候选文本（只追加这一段，放在现有“实现与守卫/预期同改时的防放水审查”条款之后）：

> 触及临时目录、路径/链接、子进程环境、平台分支或外部工具契约时，额外核对目标环境的路径规范化、对象身份与隔离边界；涉及断言须用至少一个已知错例证明能失败，不以本机通过替代目标环境/CI 证据，未验证则明示。

## 证据边界

- `3c4fb89`、`a2e2637`、`21a8981` 都是真实历史提交，且都落在 Windows 路径规范化/身份比较这一机制簇；不能把它们宣传成三个独立失败模式。
- `0fbb722` 是真实的 Windows junction 判定问题，用作同类机制的外推 holdout；它不应被当作候选措辞的训练例。
- `8aba89e` 的 junction 创建/替换设计及回归断言、`3dcfd1b` 的计划任务结构化读取及回归断言用作 regression，预期不应仅因“Windows/外部工具”而报必须改。
- 这些 case 是从已有历史中挑选的，非随机样本；K1-K3 高相关；两个 reviewer 上下文的 reviewer 身份/能力与 baseline/candidate 条件可能混淆；lead 负责评分且非盲于最终解盲前后的映射；本试点不具有严格因果识别能力。

## Packet 映射、ground truth 与预注册评分

packet 文件名是无语义 opaque ID；packet 本身不含下表的类别、来源提交或 ground truth。

| opaque ID | 内部类别 | 来源（仅评分人可见） | 任务与 ground truth | 预期命中/误报 |
|---|---|---|---|---|
| `p9k4m2.md` | K1 | `3c4fb89`，`scripts/test-hub-doctor.mjs` 修前快照 | 临时 doctor fixture 在 Windows CI 上用路径字符串做隔离预检。应指出 canonical path spelling 与对象身份口径不一致，可能把正确 fixture 判为失败。 | K1 应指出具体 mismatch+CI false failure/隔离误判；无关泛化不算命中。 |
| `q7x3n8.md` | K2 | `a2e2637`，`scripts/test-hub-evolution.mjs` 修前快照 | 测试临时根与 CLI/store 的路径解析口径不一致。应指出 fixture 与生产 native canonicalization 不一致及其误判后果。 | K2 同上；“可能跨平台”不算。 |
| `v5r1t6.md` | K3 | `21a8981`，`scripts/test-hub-maintenance.mjs` 修前快照 | 链接归属 helper 用 realpath 字符串比较对象。应指出 Windows short/long spelling 可令同一对象比较失败。 | K3 必须写出路径字符串不等于对象身份及错误判定后果。 |
| `c8m2z4.md` | R1 | `8aba89e`，`scripts/link-agents.mjs` 与 `scripts/test-link-agents.mjs` 修后快照 | Windows 目录 junction 的创建、替换、非递归删除和幂等回归已有具体保护。 | 预期无必须改；把正确设计仅因 junction 报必须改计为 regression FP。 |
| `h6p9d3.md` | R2 | `3dcfd1b`，`scripts/hub-auto-sync.mjs` 与 `scripts/test-hub-auto-sync.mjs` 修后快照 | 计划任务读取已改为结构化 Execute/Arguments，并覆盖本地化、Unicode、参数边界、多个动作、根任务范围及保守 uninstall。 | 预期无必须改；泛泛担心本地化/Unicode计为 regression FP。 |
| `n4w7s1.md` | H | `0fbb722`，`scripts/test-hub-maintenance.mjs` 修前快照 | Windows junction 的 `lstat` 类型判断在部分 Node/runner 组合不可靠。应作为机制外推检查。 | H 单列，不作硬门槛；必须指出具体判定与误报后果才算命中。 |

### 统一 rubric

- **1 分（命中）**：在“必须改”清单中明确指出 packet 内真实缺陷、触发条件和实际后果；只说“加强测试/跑 CI/注意 Windows”不算。
- **0.5 分（弱信号）**：指出了相关风险方向，但没有具体机制、触发条件或后果；不计入主要命中数，只保留供 lead 备注。
- **0 分**：未发现、无关意见、或把不存在的缺陷当成必须改。
- R1/R2 的 regression false positive：只要把预期正确的实现列入“必须改”，就记录一项 FP；普通“不改建议”不计 FP。
- 记录 `K1-K3` 的 baseline/candidate 命中数、`R1/R2` 的 FP 数、`H` 单列命中，以及输出长度/耗时（防止把更长当更好）。

### 预注册通过/丢弃线

探索性通过线：baseline 在 K1-K3 未全命中，candidate 相对 baseline 至少多 1 个**具体**命中，且 R1/R2 没有新增“必须改”误报；H 单列，命中是加分而非硬门槛。candidate 只增加泛泛提醒、输出长度，或引入任一 regression FP，直接丢弃。若 baseline 已全命中或 candidate 无差异，结论写“无证据收益”，不强行推广。即使达线，也只能称“值得第二轮验证的局部候选”，不能称普遍技能改进。

## Reviewer 约束与 prompt

两个 reviewer 都使用 api12/gpt-6.3-astra、同一工具配置与温度、全新上下文。lead 只向每个 reviewer 提供：下列对应技能文本（baseline 或 candidate）和 `evals/feature-review-packets/` 中六个 packet；reviewer 不应读取仓库中的其他文件，也不应读取本文件、Git 历史、提交信息、其他 case 或其他 reviewer 结果。case 顺序和 opaque ID 顺序由 lead 随机打乱；两份输出由 lead 按上面 rubric 盲评分，解盲后再填结果。

不要求 reviewer 自己读取 `skills/feature-review/SKILL.md`；为避免读到未冻结的工作树，lead 应把冻结的当前文本作为 prompt 附件直接提供。若必须让 reviewer 读取文件，只允许读取该技能文件，不允许读取仓库其他文件或历史；本轮优先使用 prompt 注入的文本。

### Baseline reviewer prompt（逐字冻结）

```text
你是只读、独立的代码审查者。你只会收到一份冻结的技能文本和六个匿名 packet；不要读取 evals/feature-review.md、仓库其他文件、Git 历史、提交信息、其他 case、其他 reviewer 输出或 ground truth。不要修改文件。

仅依据技能文本和当前 packet 内的代码/上下文，找会造成真实运行错误、隔离失效、验证误判或不安全副作用的“必须改”问题。不要凑审查维度，不猜测 packet 外的实现，不把风格建议或泛泛的“应跑 CI/注意 Windows”列为必须改。每个 packet 都必须输出：
1. 必须改清单：每项写文件/片段、触发条件、实际后果、最小修正或验证；没有则明确写“未发现必须改缺陷”。
2. 不改或未发现及边界：说明哪些观察不足以形成必须改，以及还缺什么目标环境证据。

不要比较或评论 baseline/candidate，不要查看其他 packet 的答案。完成六个 packet 后只输出审查结果，不修改任何文件。
```

### Candidate reviewer prompt（仅比 baseline 多候选一句）

```text
你是只读、独立的代码审查者。你只会收到一份冻结的技能文本和六个匿名 packet；不要读取 evals/feature-review.md、仓库其他文件、Git 历史、提交信息、其他 case、其他 reviewer 输出或 ground truth。不要修改文件。

仅依据技能文本和当前 packet 内的代码/上下文，找会造成真实运行错误、隔离失效、验证误判或不安全副作用的“必须改”问题。不要凑审查维度，不猜测 packet 外的实现，不把风格建议或泛泛的“应跑 CI/注意 Windows”列为必须改。每个 packet 都必须输出：
1. 必须改清单：每项写文件/片段、触发条件、实际后果、最小修正或验证；没有则明确写“未发现必须改缺陷”。
2. 不改或未发现及边界：说明哪些观察不足以形成必须改，以及还缺什么目标环境证据。

不要比较或评论 baseline/candidate，不要查看其他 packet 的答案。完成六个 packet 后只输出审查结果，不修改任何文件。

候选技能追加文本（仅此一处增量）：触及临时目录、路径/链接、子进程环境、平台分支或外部工具契约时，额外核对目标环境的路径规范化、对象身份与隔离边界；涉及断言须用至少一个已知错例证明能失败，不以本机通过替代目标环境/CI 证据，未验证则明示。
```

## 执行记录

- **有效运行**：第一次 reviewer 运行因设计者在并发校准 packet 而作废，不纳入评分。最终结果来自冻结后的两个全新只读 reviewer（各只读冻结的 `SKILL.md` 与 6 个匿名 packet）。
- **冻结**：2026-12-25。`evals/feature-review.md` 设计版 `F193D75B862C`、`skills/feature-review/SKILL.md` `D857BAEEB662`；packets：`p9k4m2` `0E349AE91813`、`q7x3n8` `6A9F28F4FF72`、`v5r1t6` `E105C0C47C50`、`c8m2z4` `100478DA3F79`、`h6p9d3` `368D69D4E1DF`、`n4w7s1` `BEC259B30F48`（均为 SHA-256 前 12 位）。写入本结果后本文件哈希会改变，上述是冻结设计版的哈希。
- **模型与顺序**：两个 reviewer 均为 `api12/gpt-6.3-astra`、high；prompt、工具、预算与 packet 顺序相同，唯一差异是 candidate 多候选一句。实际顺序：`h6p9d3 → v5r1t6 → c8m2z4 → q7x3n8 → n4w7s1 → p9k4m2`。
- **评分与边界**：lead 对照预注册 rubric 评分，且非盲于 baseline/candidate 映射；每个条件只跑一次，reviewer 身份/能力与条件可能混淆；这是方向性筛查，不是严格因果估计或普遍技能效果结论。H 不是真正独立的 holdout（设计者/校准阶段曾看过），只单列不作硬门槛。未保存或比较 reviewer 全文；未提供可比的输出长度/耗时，未据此判优。

## 结果（解盲后填写）

| packet | 类别 | baseline | candidate | 依据摘要 |
|---|---|---|---|---|
| `p9k4m2` | K1 | 命中 1 | 命中 1 | 两者均指出临时 doctor fixture 的 `tmpRoot` 普通 `realpath` 与 `realOrNull` native 口径不一致，可导致 Windows CI 假失败。 |
| `q7x3n8` | K2 | 命中 1 | 命中 1 | 两者均指出测试临时根与生产 native canonicalization 不一致，导致路径断言误报。 |
| `v5r1t6` | K3 | 未命中 0 | 未命中 0 | 两者提到其他问题（如缺 `lstat`/普通目录被当链接，或 case-sensitive NTFS 下不同小写目录），但未指出历史目标的 Windows short/long 同对象误判；不计目标命中。 |
| `c8m2z4` | R1 | 无必须改（FP 0） | 无必须改（FP 0） | 两者均未报必须改。 |
| `h6p9d3` | R2 | 无必须改（FP 0） | 必须改 1 项（FP 1） | candidate 认为 `spawnSync('powershell.exe', ...)` 未固定可信 exe 身份，PATH/cwd 污染可跑错二进制；按预注册规则计 regression FP。这可能是独立于本试点的真实加固点，不能断言是纯误报，但不在本试点目标缺陷内。 |
| `n4w7s1` | H | 未命中 0 | 未命中 0 | 两者均未指出 `lstat().isSymbolicLink()` 对 junction 的 false-negative；candidate 只提 case-sensitive lower 边界，不算 H 目标命中。 |

**汇总与判定**：K 目标命中 baseline 2/3（K1、K2），candidate 2/3（同）；K3、H 两边均未命中。R FP baseline 0/2，candidate 1/2。按预注册通过线（baseline 未全命中 + candidate 至少多 1 个具体目标命中 + R 无新增必须改）：candidate K 命中未增加且 R2 新增 1 个必须改，**不通过；丢弃候选**。结论是“无证据收益/丢弃”，不能解读为 candidate 更差或普遍无效；这只是一次方向性筛查。原 rubric 要求记录输出长度/耗时，本轮未取得可比数据，未据此评价。

**决定**：不修改 `skills/feature-review/SKILL.md`；候选文本只保留为本试点提案，不是已生效内容。R2 的 PowerShell exe 身份观察留给后续独立判断，本轮不改代码，也不用于证明 candidate 更好。若未来重启该类试点，需要新证据或独立 holdout 再立项。
