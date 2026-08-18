# DSH 插件合规清单（COMPLIANCE）

> 依据：DeepSeek Harness 源码实测（`cordis-plugin-loader`、`@deepseek-ai/dsh-tools`、`dsh-commands`、`dsh-base` README 等，版本 0.1.0-rc.7）。2026-08-18 记录。**后续每次改动前先对照本清单。**

## A. 打包与安装要求（R1–R8）

| # | 要求 | 本项目状态 |
|---|------|-----------|
| R1 | package.json 声明 `dsh.bundle.patch` 清单，且 exports 导出 `./cordis.patch.yml` | ✅ |
| R2 | 模块形态：默认导出，或具名 `apply`（可选 `name` / `inject` / `Config`）；loader 的 `unwrapExports` 两者都接受 | ✅ 具名导出 |
| R3 | `Config` 为 schemastery schema，loader 用其校验 bundle 行 config | ✅ |
| R4 | 不得重复注册已存在的服务（同名注册 → 加载直接失败） | ✅ 只向 ctx.tools / ctx.commands 注册条目 |
| R5 | 依赖注入用 `inject` 声明（服务键实测：`tools` / `commands`）；服务缺失则插件不启动 | ✅ |
| R6 | 状态按 Session/Agent 键存（standing mount：每预设每进程一份实例，多会话共享） | ✅ 当前无跨会话状态 |
| R7 | 进入 agent preset 组合时，服务行必须放进 `cordis:group` + `isolate` realm，否则挂载被拒；host 级 profile 插件不适用 | ✅（host 级；将来进 preset 时必须改） |
| R8 | git 安装依赖 `prepare` 脚本构建（pnpm 需 allowBuilds 白名单） | ✅ 已加 `prepare: npm run build` |

其他：
- patch 是**整行替换**（不深合并）：用户覆盖本插件 config 时必须重述全部字段；
- 官方安装：`dsh plugin --profile <name> add dsh-memory-cluster`（pnpm 转发器 + bundle 自动激活）；
- peerDependencies 必须与目标 profile 已装版本兼容（当前对齐 `^0.1.0-rc.7`），避免 pnpm 装出第二份副本导致注册表分裂。

## B. 注册/注销契约（D1–D8，Fiber 账本）

| # | 规定 | 违规后果 |
|---|------|---------|
| D1 | 注册必须在 apply() 内完成 | 在事件回调里注册 → effect 记到事件派发者的 fiber → 泄漏/错误归属 |
| D2 | 每个注册的 undo 必须是同步函数（fiber dispose 时逆序执行） | dispose 挂起或残留 |
| D3 | 异步清理必须可 quiesce（await 到静默），loader dispose 会等待 | HMR/卸载卡死 |
| D4 | 同一层内同名注册直接 fail | 抛错 |
| D5 | 保留名不可注册（如 `run_code`） | 抛错 |
| D6 | 裸副作用（定时器、原生 process 监听、文件 watcher、DB 连接）必须用 apply() 返回的清理函数拆除——fiber 账本管不到它们 | dispose 后残留后台活动 |
| D7 | HMR 幂等：apply 必须能安全 dispose → 重新 apply | 热重载后状态错乱 |
| D8 | 不得使用进程级可变状态（standing mount 多会话共享一份实例） | 会话互相污染 |

**本项目 v0.2+ 预警（实现前必读）**：

1. 事件监听（自动预检索 / 证据采集）：`ctx.on(...)` 只在 apply() 里注册；**回调内绝不注册新工具/监听器**。
2. SQLite 缓存（G7）：连接属于 D6 裸副作用 → 必须在 apply() 返回的清理函数中 close（参考 pi-hermes-memory 的 `session_shutdown → dbManager.close()`）。
3. 后台定时器 / 文件 watcher：同 D6，必须登记清理；且其状态必须按 Session 键隔离。
4. 手动调用 register() 返回的 disposer：正常生命周期可丢弃（账本已持有）；仅"运行中主动撤下条目"或"有序清理（HMR 特殊需求）"时才需要持有。

## C. 验证手段

```bash
# 组合树检查（确认本插件行进入层栈、config 正确）
dsh --profile web --dump-config | grep -A 6 memory-cluster

# 安装（本地路径测试）
cd ~/.dsh/profiles/web && pnpm add /home/GitRepository/MemoryCluster
# 官方等价形式：dsh plugin --profile web add /home/GitRepository/MemoryCluster
```
