# TaskWeave v0.5 架构

## 模块职责

目录和依赖规则见 [模块边界与迁移](architecture/module-boundaries.md)，后续应用拆分见 [路线图](roadmap.md)。

平台演进的领域模型、Server/Runtime 状态归属、消息协议与本地兼容规则见 [v0.6 MR 1 设计](architecture/platform-v0.6.md)。MR 4 已将平台契约、SQLite 与复制目录接入独立 Runtime；本文其余内容仍描述 v0.5 本地运行链路，新增链路见 [Runtime 指南](guides/runtime.md)。

| 模块 | 职责 |
| --- | --- |
| `apps/server` | 本地只读 HTTP 查询、观察版本、对外视图投影与可选静态托管；不执行任务 |
| `apps/web` | 浏览器只读工作台：列表、DAG、详情、指标、产物与增量事件；仅依赖展示协议 |
| `apps/cli` | 参数、信号、终端及 JSON 输出、配置读取与依赖组装 |
| `core/task` | 任务初始化、稳定子任务身份与创建事件 |
| `core/workflow` | 定义校验、串行调度、attempt 有效性、结构化交接、返工与恢复 |
| `core/agent` | 统一执行循环、上下文、证据摘要、预算、暂停与检查点 |
| `core/skills` | 显式选择、受限元数据、版本与 hash 绑定，不扩大权限 |
| `core/tools` | 工具声明、运行时参数校验、调用与结果处理 |
| `core/validation` / `core/artifacts` | 验证策略、命令执行账本、证据和产物一致性 |
| `core/ports` | StateStore、WorkspacePort、ModelProvider、CheckRunner 接口 |
| `adapters/providers` | Chat Completions HTTP 适配与离线脚本 Provider |
| `adapters/storage/filesystem` | 工作区锁、JSON 快照、JSONL 事件、回执与配置读取 |
| `adapters/workspace/local` | 文件路径检查、文本读取与基于 hash 的原子更新 |
| `adapters/checks/process` | 固定命令的 cwd 检查、受限环境、取消与资源限制 |
| `evaluation` | 用例隔离、评测执行和逐例报告 |
| `contracts` | 不依赖 Node.js、业务服务或适配器的共享协议 |

`TaskEngine` 通过 `ModelProvider`、`StateStore` 和 `RuntimeServices` 接口运行，离线 Provider 和 HTTP Provider 返回相同的 `ModelTurn`。供应商协议隔离在适配器内，工具侧只接受解析后的调用名称和 JSON 参数。

## 一次运行

1. 创建任务，保存类型、目标、验收标准、模型标识和初始消息。
2. 执行器获得整个工作区的排他锁，装载快照；恢复时优先处理尚未完成的工具调用。
3. 检查执行时限、取消信号和累计模型调用次数。
4. 按字符预算整理模型上下文，保存 `model.started` 和已消耗步数，然后请求模型。
5. 校验模型返回值，将 assistant 消息与整批待执行调用保存，再执行工具。
6. 工具依次执行，结果写入回执，再追加 tool 消息并更新产物与子任务索引。
7. 模型请求更多工具就继续循环；返回最终回答则保存 `task.generated` 检查点，进入独立验证。
8. 执行配置命令、核对产物 hash、检查文件规则，保存验证结果。默认等待人工验收；显式自动验收策略通过时完成。

单轮最多接受 16 个工具调用。工具参数错误、未知工具和普通文件错误作为结构化 observation 反馈给模型，模型有机会纠正；模型协议错误、HTTP 错误和上下文超限会终止本次运行并保留检查点。

HTTP 适配器默认每次请求超时 90 秒，单次响应最多 2 MiB。对 429 和 5xx 最多尝试三次，等待时间受外层取消信号约束；其他错误不自动重试。网络异常可能已经在供应商侧消耗请求费用，恢复并不保证避免重复计费。

## 状态

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> running: run / resume
  running --> waiting_input: ask_user
  waiting_input --> running: resume + answer
  running --> validating: 最终回答已保存
  validating --> validation_failed: 独立检查失败
  validating --> waiting_acceptance: 通过且需要人工验收
  validating --> completed: 通过且显式配置自动验收
  waiting_acceptance --> completed: accept 且新一轮检查通过
  waiting_acceptance --> validation_failed: reject 或接受时检查失败
  validation_failed --> running: resume 将失败证据交给模型
  running --> failed: 超时或不可恢复错误
  running --> cancelled: 取消
  running --> budget_exceeded: 步数耗尽
  failed --> running: resume
  cancelled --> running: resume
  budget_exceeded --> running: resume + 增加预算
  completed --> [*]
```

进程异常退出时，快照可能仍为 `running`；确认旧进程退出并释放遗留锁后，可以 `resume`。`waiting_input` 保存待回答的 call ID、问题和未完成调用批次；回答会作为对应的 tool 结果插入，而非重新发送整段用户目标。

## 持久化顺序与故障窗口

工具回执键为 `任务ID + 累计步数 + 模型调用ID`。模型返回的全部调用先进入快照，然后才允许产生工具副作用。

| 故障位置 | 恢复行为 |
| --- | --- |
| 模型请求开始后、响应保存前 | 重试模型请求；已用步数保留，可能产生额外费用 |
| 待执行调用已保存、工具尚未执行 | 从该调用继续 |
| 文件替换完成、回执未保存 | 对同一目标内容的重复写入返回 `changed: false`；外部改动引发冲突 |
| 子任务创建完成、回执未保存 | 根据父任务与调用键推导稳定子任务 ID，返回已有任务 |
| 回执已保存、tool 消息未保存 | 读取回执，不再次执行工具；恢复消息与产物索引 |
| 事件追加完成、快照替换前 | 从旧快照继续；新事件序号大于日志尾部，不保证业务事件不重复 |
| JSONL 最后一次追加被截断 | 忽略未换行尾片段，下次追加前截掉该片段 |
| 生成回答已保存、尚未验证 | 恢复进入验证，不再次请求模型 |
| 命令 started 已保存、finished 未保存 | 返回 unknown，不自动重新执行 |
| 验证命令 finished 已保存、验证快照未完成 | 按验证 ID 复用命令结果 |

这些策略覆盖当前文件与创建任务工具的常见恢复窗口，不提供通用 exactly-once 语义。新增支付、发消息、远程修改等工具前，必须设计外部服务可识别的幂等键，不能直接沿用“失败就重试”。

快照使用同目录临时文件、文件 fsync 和 rename，避免读到部分 JSON；初版没有目录 fsync 和分布式存储一致性保证，主要面向本地进程中断恢复，不承诺突然断电后的完整持久性。

## 上下文与记忆

快照保留完整对话，模型上下文默认最多 80,000 字符。固定保留初始目标、用户选中 Skill 和结构化交接。按完整 assistant/tool 轮次压缩，有效模型摘要只替代已覆盖历史；没有有效摘要时明确使用产物索引回退。未覆盖历史或最近轮次仍超预算时失败，不切断工具配对。字符预算不是精确 Token 预算。

`record_summary` 对模型提炼的事实、决策、约束与未决问题解析真实证据引用，保存来源消息前缀 hash、工具消息位置及产物 hash；其语义仍需独立验证。最终验证补充回答 hash 与检查索引，无有效模型摘要时标记 extractive。摘要写入工具回执，可在中断后恢复，旧版本保留最近 5 个。

新下游 Task 的 handoff 绑定直接依赖的 task/attempt、摘要、验证 ID、人工验收和产物 hash；交接超过预算明确失败。执行、工具和验收校验来源及文件一致性。直接交接文件只读，上游修改通过 rework 产生新下游 attempt，尚无文件快照隔离。

`core/skills` 通过 WorkspacePort 读取用户显式选择的本地 SKILL.md，任务绑定注册 ID、版本和 hash。正文作为有来源的用户级任务资料注入，不增添工具或命令。旧检查点缺省这些字段，不追溯重写；详情见 [上下文与 Skill](guides/context-and-skills.md)。

## 并发与权限

初版对同一工作区采用单执行器，不在工具执行期间自动启动子任务。`list`、`show` 和 `events` 可以在执行期间读取已经落盘的记录。

文件工具拒绝符号链接和特定目录；配置后额外开放固定命令验证。命令使用最小继承环境、超时及输出限制，但宿主进程权限没有降级；被执行的生成代码同样具有宿主用户权限。这些机制不是隔离不可信租户的安全边界。若扩展为服务，需要进程或容器层限制文件、网络、资源和凭据访问，并添加身份与任务权限校验。

创建任务时保存规范化配置的 hash，恢复前核对配置；用户维护隐藏配置，模型只接收允许的命令名称。人工验收前重新检查文件和命令，避免基于旧证据接受产物。本地外部进程仍可能在检查后修改文件，未提供跨进程文件事务。

## 可扩展点

- 模型：实现 `ModelProvider`，补充协议契约测试，并保留稳定 Provider 标识。
- 工具：同时补齐 `core/tools` 中的 `TOOL_DEFINITIONS`、参数校验、权限规则和副作用恢复策略。
- 验收：增加领域 Schema、人工盲评与更细的证据类型，现有规则以结构和配置检查为主。
- 调度：在现有串行 DAG 上增加独立工作区、并行配额和合并机制；分布式执行需要任务所有权与租约。

v0.3 使用固定 DAG 串行调度，每个节点的 attempt 对应独立 Task 与回执；验证 ID 仅关联该 Task 的一轮独立检查。节点状态与 attempt 隔离、返工及持久化顺序见 [工作流说明](guides/workflows.md)。不把任务类型命名为多个独立 Agent。

## v0.5 查询层

只读 Server 使用 ReadStateStore 与 ReadOnlyWorkspace，复用 readWorkflowReport 的统计，不进入 Agent Loop 或工作流控制。HTTP 模型在 contracts/http，Server 按白名单映射；查询无锁、无写入，按请求保留各对象观察序号。API 使用与历史产物限制见 [只读 API](guides/read-api.md)。

MR 2 的 apps/web 通过同源 GET 查询，不持有存储或执行能力。Server 的 `--web` 显式托管已构建静态文件；前端路由在 hash 中，API 未知路由不回退 HTML。轮询、历史 attempt 和预览限制见 [Web 指南](guides/web.md)。


## 静态展示与录制回放

MR 3 在 Web 引入 DataSourceContext，live 使用原只读 API，demo 使用录制的同一 DTO。切换阶段重建展示和查询，事件游标不会跨阶段沿用；未知记录明确返回错误，不降级连接真实工作区。生产工作区构建不包含录制载荷，静态 Demo 单独构建。

录制器是开发脚本，组合真实 WorkflowEngine、固定 ShowcaseProvider 和 Server 的内存 API；不在浏览器复制调度、验收或返工规则。它仅接受全新工作区，不是通用个人数据导出器。录制视图包含录制时的文本产物，不改变真实执行缺少历史产物版本库的事实。详情见 [Demo](demo/README.md)。
