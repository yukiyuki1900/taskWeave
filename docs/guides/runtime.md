# v0.6 MR 4：同机 Runtime

本次接通 SQLite 命令队列、Agent Loop、独立目录复制、不可变产物、检查点与执行报告。新增 `apps/runtime` 和可信操作者 CLI；没有 HTTP 监听端口，不需要 Redis 或独立数据库服务。新增用例尚未执行，不能据此宣称故障恢复和模型链路已经验收通过。

这仍是 v0.6 的阶段交付：Server 的认证、完整业务投影、DAG 调度、人工验收与 Web 操作留在后续 MR；Git worktree 和开发目录复用在 MR 4.1 实现。现有 `taskweave.mjs` 的 JSON/JSONL 模式及只读 Web 保持独立，不会自动切换或迁移已有任务。

## 入口与离线体验

在开发机或 CI 使用 Node **22.13+**，从仓库根目录执行；既有文件模式仍支持 Node 20.19+。

```bash
npm ci --include=dev
node bin/taskweave-runtime.mjs submit \
  --file examples/runtime/document.json \
  --source examples/runtime/source \
  --state .cache/platform --space local --demo

node bin/taskweave-runtime.mjs run \
  --state .cache/platform --worker local-runtime --once --demo
```

`submit` 输出 `spaceId`、`taskId`、`executionId`、`commandId` 和 `workspaceStrategy: copy`。后续用实际执行 ID 替换 `<execution-id>`：

```bash
node bin/taskweave-runtime.mjs report <execution-id> --space local --state .cache/platform
node bin/taskweave-runtime.mjs events <execution-id> --space local --state .cache/platform
node bin/taskweave-runtime.mjs events <execution-id> --space local --state .cache/platform --trace
node bin/taskweave-runtime.mjs artifacts <execution-id> --space local --state .cache/platform
node bin/taskweave-runtime.mjs artifacts <execution-id> --space local --state .cache/platform \
  --path <产物清单中的路径>
```

`artifacts` 默认返回精确交付版本、文件路径/hash 和变更清单；`--path` 从不可变 blob 读取 UTF-8 文本，最多预览 1 MiB，不读取已被改动的开发文件。没有已发布产物时明确报错。

离线脚本只演示目录、执行和交付行为，不根据目标推理，也不报告真实 Token。执行投影通常为 `finished`，业务 Task 仍为 `pending`，默认验证仍请求人工验收；这不是自动批准。操作者入口尚未提供业务 accept/reject，不能用旧 CLI 验收这类 SQLite execution。

`run --once` 消费当前可领取工作，等活跃执行收口后退出，稳定等待回答不会阻塞退出。不加 `--once` 持续轮询。成功退出表示宿主正常结束，不保证每个执行成功；需查看各执行报告及终止事件。`npm run runtime -- ...` 与上述入口等价。

## 真实模型与配置固定

在宿主环境设置 `TASKWEAVE_BASE_URL`、`TASKWEAVE_MODEL`、`TASKWEAVE_API_KEY`，提交和运行使用一致的模型描述，并都省略 `--demo`：

```bash
node --env-file=.env bin/taskweave-runtime.mjs submit \
  --file examples/runtime/document.json --source examples/runtime/source \
  --state .cache/platform --space local
node --env-file=.env bin/taskweave-runtime.mjs run \
  --state .cache/platform --worker local-runtime --once
```

API Key 只从宿主环境读取，不写入模型描述。Agent 描述、模型端点/型号、解析后的验证配置分别存为不可变引用，并绑定到输入基线。回答续跑时重新验证这些引用、基线和当前所有权；改变宿主模型会失败。续跑可以更新密钥，但不能静默切换模型描述。

提交文件仅接受 `kind`、`goal`、`acceptanceCriteria`、`maxSteps`、`timeoutMs`、`config`。预算默认为 24 次模型调用和每次启动/回答运行 300 秒，上限为 200 次和 1 小时；回答沿用累计步数。需要文件规则和固定验证命令时，在 `config` 内嵌 [验证配置](validation.md)。复制输入不会读取原目录中被排除的 `.taskweave/config.json`。命令定义由可信操作者配置，模型只能选择已注册检查名。

当前只支持内置 Agent 与空 `resources`；不导入外部资源、新 execution 检查点或平台 Skill 包。配置中的 Skill 目录不代表已选中，操作者入口尚未提供 Skill 选择。托管执行不开放 `create_task`，程序也拒绝模型伪造的同名调用；业务任务与 DAG 由后续 Server 统一准入。

## 回答与取消

`ask_user` 将执行置为 `waiting_input`。从 `events` 的 `execution.waiting_input` 获取平台生成的 `callId`，它按模型轮次映射，模型历史仍保留 Provider 原始 ID；回答不会重跑之前已完成的工具：

```bash
node bin/taskweave-runtime.mjs answer <execution-id> --space local \
  --state .cache/platform --call <call-id> --answer "确认范围"
node bin/taskweave-runtime.mjs run --state .cache/platform --worker local-runtime --once --demo
```

回答和取消只入队，不自行启动模型；持续运行的宿主会领取，也可以显式再运行 `run --once`。模型描述为真实 Provider 时，续跑需提供环境变量并去掉 `--demo`。

```bash
node bin/taskweave-runtime.mjs cancel <execution-id> --space local \
  --state .cache/platform --reason "停止本次执行"
```

取消轮询独立于异步模型工作，优先于回答和新启动；已排队取消会在首次调用模型前处理。取消是协作式中止，不能证明远端服务没有计费。Provider 必须响应 AbortSignal；没有结束的调用不能被伪装成已取消。如果必须强制终止，应由宿主监督进程退出并走显式恢复。

控制命令绑定 execution、当前 workflow attempt（若有）、输入 callId 和 revision。`--revision <整数>` 可固定观察版本；省略时以当前读取版本准入，仍可能发生 CAS 冲突。重复意图由数据库拒绝，CLI 不自动换新 ID 重试。结果不明先查询事件与回执，不能把重复点击当成新执行。

## 持久化与故障窗口

```text
state/
  database/platform.sqlite    schema v3：任务、执行、队列、事件、会话与副作用账本
  files/spaces/<空间摘要>/
    blobs/<sha256>           模型/配置、任务检查点、产物内容与验证证据
    snapshots/               输入/输出内容清单
    attempts/                每个 execution 的独立副本与 ready 标记
  runtime.lock               同机宿主排他锁
```

SQLite v1/v2 按追加迁移升级到 v3，旧迁移摘要不变。模型、文件复制和检查命令均在短事务外执行。检查点先写 blob，再以会话 revision CAS 更新引用；细粒度 trace 与对应检查点引用在一个事务中提交。

模型、普通工具和检查命令分别记录执行意图与结果：`started → finished`。工具结果先落回执，再推进模型消息；检查命令有独立记录。进程在副作用发生后、结果落盘前退出时，记录会停在 `started`，不自动重复工具、命令或模型请求。模型请求失败也可能已计费，因此缺失 usage 不记成零。

首版在同机宿主中组合 Runtime 生产事件与投影应用协调器：事件先通过 inbox 校验，执行投影、已应用事件及命令终结回执在同一事务提交。只更新 execution 事实，不审批 Task、不推进工作流。它不是跨主机消息总线；未来可把投影应用移到 Server 进程并复用已有 inbox 端口。

每个 state 同时只运行一个宿主，默认一次执行一个任务。没有自动接管、租约超时重排或分布式 fencing。重启保留原 `--worker`；换名不会接管旧命令。唯一可直接继续的旧状态是：等待输入、检查点已固定、原命令回执完成、没有已领取未结命令或未完成副作用，且目标仍为当前 execution/attempt。运行中断即使已有检查点也不会自动续跑。

## 显式恢复

先确认旧宿主及其子进程均已退出，并核对命令或文件副作用，再执行：

```bash
node bin/taskweave-runtime.mjs recover --state .cache/platform \
  --worker local-runtime --confirm-stopped
node bin/taskweave-runtime.mjs run --state .cache/platform \
  --worker local-runtime --once --demo
```

`recover` 校验遗留宿主锁进程不存活，取得排他锁，先应用已持久化 inbox 事实；事件存在缺口则停止。它不会自行发现所有脱离宿主的子进程，`--confirm-stopped` 是操作者的实际确认。已终结执行不退役；稳定等待输入继续保留；其他旧活跃执行和已领取命令收口为 `unknown`，保留历史证据。需要重新工作时显式提交新任务，当前 CLI 不支持对原 Task 新建返工 execution。

`submit` 分阶段固定文件、创建元数据、绑定基线再入队。中途失败不自动重试，可能留下无启动命令的 queued 记录或未引用 blob；本版没有这些记录的回收或事务补偿命令。它也没有面向重复业务请求的 request-intent 去重，每次提交创建新 Task，后续 Server 需补齐创建意图与异常收口。

## 报告语义与边界

- `status` 是执行投影，`businessStatus` 是业务 Task 状态；`finished` 包含生成和检查结束，是否通过看 `execution.finished.payload.outcome` 与验证证据，不等于人工验收。
- `failureCode` 保留受限错误码，协议事件用 provider/timeout/budget/context/internal 分类；详细模型消息与检查输出只在可信 trace/检查点中读取。
- Token 来自独立模型回执；缺失或失败时总量为 `null`，保留 `knownInputTokens/knownOutputTokens` 和 `usageComplete: false`。固定脚本不会被当成零成本真实调用。
- `elapsedMs` 含排队与宿主开销；`executionMs` 从会话建立起按活跃阶段计时，`humanWaitMs` 按等待输入阶段计时。两者不等于模型服务延迟，也不承诺与总耗时严格相加相等。
- 人工统计包括输入请求、默认验收请求和已完成的回答/取消命令；业务验收、返工和工作流统计尚未接入。报告与旧 `workflow report` 不是同一数据源。
- `dataComplete` 表示本执行的会话、usage 和副作用账本无已知缺失，不代表业务正确、已验收或完整服务链路。
- `events` 每页最多 500 条，`--after` 使用对应序号续读；`--trace` 与公开协议事件使用独立序号。可信 trace 含问题、执行细节与错误，不应直接暴露为公开 API。

现有文件快照上限仍为 512 文件、单文件 8 MiB、总计 32 MiB；Runtime 检查点 blob 也最多 8 MiB，单条 SQLite JSON 最多 1 MiB，副作用记录每执行最多 10,000 条。大响应或存储失败可导致结果不明，需要显式恢复。备份必须同时覆盖一致数据库与引用文件，不能运行中只拷贝主数据库文件。

这是受信本地代码执行设施，路径检查、复制目录和文件锁均不是操作系统沙箱。目录的父级权限由宿主管理，检查点/trace 可能包含任务资料和模型输出；凭据仅通过环境读取，不代表输入文本会被自动脱敏。认证、Web 安全视图、备份工具及部署验收分别在 MR 5/MR 6 完成。

## 验证状态

已编写 Runtime 集成用例，覆盖 Agent Loop 交付、持久问答、模型期间取消、排队取消、等待取消、未知工具/检查副作用、会话 CAS/错误 Worker、检查点内容篡改、模型失败分类、缺失 usage、受管子任务拒绝、操作者 CLI 和 v2→v3 迁移。本轮仅进行源码审阅与 Git 差异格式检查，未执行测试、类型检查、lint、构建或真实模型调用。

后续获准在 Node 22.13+ 环境验证时，可执行：

```bash
node --import tsx --test apps/runtime/test/runtime.test.ts
```

Node 20 上这些 SQLite 集成用例明确跳过，不能将跳过解释为验证通过。
