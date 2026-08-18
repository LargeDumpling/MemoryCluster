# MemoryCluster

**Agent 长期记忆插件（DeepSeek Harness / DSH bundle）**

证据驱动的 Agent 长期记忆系统：以 **Obsidian Vault** 为人类可审阅的记忆载体（WebDAV 多端同步），经用户审阅的经验能够在后续相关任务中被可靠召回，并实际改善 Agent 行为。

## 状态

🚧 设计阶段，骨架刚建。当前仓库只包含插件脚手架，正式功能尚未实现。

## 核心设计（摘要）

- **载体**：用户自己的 Obsidian Vault（`Agent Memory/` 目录）——插件只读写该目录，不内置任何记忆数据；用户边用边积累。
- **写入**：任务后提炼候选经验 → 用户逐条/整体审阅 → 写入原子 Memory Note（关键词路径落位）。
- **召回**：任务前预检索 3~8 条高相关记忆注入上下文；任务中按需深度检索。
- **结构**：关键词路径自动落位 + 聚类记忆（共同点摘要 + 差异索引表）实现上下文渐进披露。

## 目录

```text
src/                插件源码（Cordis）
cordis.patch.yml    DSH bundle 出厂配置层
```

## 安装（规划，未实现）

```bash
dsh plugin --profile <name> add dsh-memory-cluster
```

## 协议

**AGPL-3.0**。使用、修改、分发或通过网络提供本项目的任何项目，都必须以 AGPL-3.0 开源其全部相关源码。详见 [LICENSE](LICENSE)。
