# MemoryCluster

**Agent 长期记忆插件（DeepSeek Harness / DSH bundle）**

证据驱动的 Agent 长期记忆系统：以 **Obsidian Vault** 为人类可审阅的记忆载体（WebDAV 多端同步），经用户审阅的经验能够在后续相关任务中被可靠召回，并实际改善 Agent 行为。

## 状态

✅ MVP v0.1 → v0.1.1（分层召回）→ **v0.2（G9：动态分数 + standing 规定层 + 自动评分与审阅）** 已实现并通过冒烟测试。

## 核心设计（摘要）

- **载体**：用户自己的 Obsidian Vault（`AgentMemories/` 目录）——插件只读写该目录，不内置任何记忆数据；用户边用边积累。
- **两类记忆**：
  - **规定（standing）**：`AgentMemories/_standing/`，**仅用户直接写入**的禁令/偏好，无条件注入每会话上下文（首轮 + 内容变化 + 每 10 轮兜底），不参与评分；Agent 不可创建/修改。
  - **规律**：动态分数池。候选初始分由来源决定（用户明确指令 5 分 / Agent 发现 3 分），实践成功 +1、失败 -1；**分数到 10 固化**进入审阅清单（`/memory-review`），**降到 0 删除**；已审阅（active）初始 20 分，同样实践 ±1，**归零锁定**待复核（删除或重置）。
- **聚类（cluster）**：分数 = 存活子节点均方根 RMS（`√(Σs²/n)`），纯派生、不落库、不单独加减分；创建时经一次审阅；hash 不匹配 → `【可能过时】`标记。
- **记忆守护者（Ysera）与记录员（Merithra）**：每会话各自一个常驻子代理、上下文完全隔离——Ysera 判读用户反馈/审阅意图（`memory_guardian` 工具原话转交），Merithra 每 N 轮从对话窗口提炼候选记忆（含失败工具结果；并顺带输出使用观察 helpful/unhelpful）；插件确定性应用，所有操作写 `_system/events.jsonl` 审计日志。
- **召回（v0.2）**：候选与 active 都参与召回（候选带 `【未审阅·N分】` 标注），排序按相关性与分数加权；standing 不参与检索（已被无条件注入）。

## 命令与工具

| 项 | 说明 |
|---|---|
| `memory_search` | 检索规律记忆（含候选，分数加权排序） |
| `memory_add` | 写入候选（source=user/agent 决定初始分；拒绝 standing；type=cluster 需 children） |
| `memory_guardian` | 把用户对记忆的反馈/审阅决定转交记忆守护者判读并应用 |
| `memory_list` | 枚举规律记忆（按状态/分数过滤，只读） |
| `/memory-recall` | 任务前预检索并注入 `<memory-context>` |
| `/memory-standing` | 查看 standing 规定层与预算占用 |
| `/memory-review` | 查看审阅清单（frozen 候选 / locked 记忆）与操作指引 |
| `/memory-retrospective` | 每日内省：候选分数分布、接近固化线的记忆、近 7 天新增、待复核提醒 |

## 目录

```text
src/                插件源码（Cordis）
cordis.patch.yml    DSH bundle 出厂配置层
```

## 安装

```bash
# 插件发布后（官方方式）
dsh plugin --profile <name> add dsh-memory-cluster

# 本地路径测试（当前阶段）
cd ~/.dsh/profiles/web && pnpm add /home/GitRepository/MemoryCluster
```

安装后在 profile 的 `cordis.patch.yml` 配置记忆库路径（patch 为整行替换，需重述全部字段）：

```yaml
- id: memory-cluster
  config:
    memoryVaultPath: '/path/to/your/Obsidian Vault'   # 记忆库 = <vault>/AgentMemories/
    recallLimit: 8
    autoRecall: true        # P1 自动预检索
    standingEnabled: true   # standing 规定层（默认开启）
    standingMaxNotes: 20
    standingCharBudget: 10000
    standingReinjectEvery: 10
    guardianEnabled: true   # 自动评分与审阅（默认开启）
    evidenceEnabled: true   # 证据 Worker（Merithra 提炼候选，默认开启）
    evidenceEveryTurns: 10  # 证据提炼回合间隔
```

插件开发与行为约束见 [COMPLIANCE.md](COMPLIANCE.md)。

## 协议

**AGPL-3.0**。使用、修改、分发或通过网络提供本项目的任何项目，都必须以 AGPL-3.0 开源其全部相关源码。详见 [LICENSE](LICENSE)。
