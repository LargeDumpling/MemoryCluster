# MemoryCluster

**Agent 长期记忆插件（DeepSeek Harness / DSH bundle）**

证据驱动的 Agent 长期记忆系统：以 **Obsidian Vault** 为人类可审阅的记忆载体（WebDAV 多端同步），经用户审阅的经验能够在后续相关任务中被可靠召回，并实际改善 Agent 行为。

## 状态

🚧 MVP v0.1 已实现（NoteStore + memory_search/memory_add 工具 + /memory-recall 命令），待装入 DSH profile 实测。

## 核心设计（摘要）

- **载体**：用户自己的 Obsidian Vault（`AgentMemories/` 目录）——插件只读写该目录，不内置任何记忆数据；用户边用边积累。
- **写入**：任务后提炼候选经验 → 用户逐条/整体审阅 → 写入原子 Memory Note（关键词路径落位）。
- **召回**：任务前预检索 3~8 条高相关记忆注入上下文；任务中按需深度检索。
- **结构**：关键词路径自动落位 + 聚类记忆（共同点摘要 + 差异索引表）实现上下文渐进披露。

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
```

插件开发与行为约束见 [COMPLIANCE.md](COMPLIANCE.md)。

## 协议

**AGPL-3.0**。使用、修改、分发或通过网络提供本项目的任何项目，都必须以 AGPL-3.0 开源其全部相关源码。详见 [LICENSE](LICENSE)。
