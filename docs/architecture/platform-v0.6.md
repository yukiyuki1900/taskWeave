# v0.6 MR 1：平台领域与执行协议

状态：协议设计与纯函数已实现；服务模式尚未接入。当前可运行版本仍为 v0.5 本地 CLI、只读 API 与 Web，本文不表示已有 SQLite 数据库、任务队列、登录或独立 Runtime。

## 目标与范围

TaskWeave 将演进为面向个人与团队的人与多 Agent 协作平台，统一组织对话、项目、任务、上下文、工具和产物。已有自研 Agent Loop、独立验证、人工验收和恢复机制作为执行基础。

MR 1 提供 contracts/platform 中的领域类型、Runtime v1 消息解析与准入分类函数，以及后续实现的状态归属和兼容约束。纯函数无网络、文件和数据库依赖，当前 CLI、Server、Web 均未调用新协议。领域记录是类型约定，尚无建表、CRUD、身份验证、资源解析、消息投递或持久化事务实现。

v0.6 默认采用 SQLite 保存业务状态、命令队列、回执及持久事件，本地文件保存检查点与不可变产物。Server 与 Runtime 在同一主机访问数据库，由 Runtime 轮询领取命令，Server 应用事件并通过 SSE 或查询向 Web 提供状态；无需独立 PostgreSQL、Redis 或对象存储服务。现有本地 CLI 文件适配器继续保留。

命令与事件沿用本轮协议，解析器和准入分类不绑定某个数据库或消息中间件。PostgreSQL、Redis Streams 和对象存储作为后续可选适配器，按跨主机执行或实际并发需求引入。Web 延续 React，应用仍使用 TypeScript。Gateway 在连接及渠道接入需要独立部署时新增。CAS 场景、SQLite 事务、数据库队列和文件一致性要求详见 [CAS 与本地队列设计](cas-and-local-queue.md)。

## 领域与标识

| 对象 | 身份及职责 | 状态归属 |
| --- | --- | --- |
| PlatformUser | 平台用户；身份由可信认证层解析 | Server |
| PlatformSpace / SpaceMembership | 个人或团队空间、成员及角色；本轮没有 RBAC 实现 | Server |
| PlatformTask | 目标、类型、业务状态、revision、当前 execution；复用既有 TaskStatus | Server |
| WorkflowRun / WorkflowRef | 保留 runId、nodeId、attemptId；返工创建新 attempt 并废弃受影响结果 | Server |
| ExecutionRecord | 一次 Runtime 执行，含 space/task/execution、工作流关联、检查点及事件水位 | Server 持有权威记录，Runtime 上报事实 |
| ArtifactRevision | 一版交付的归属、逻辑路径、内容 hash、大小及 blobId | Server 登记，存储适配器保存内容 |

Conversation/Message 和 Agent 管理在后续版本建设。本轮执行 spec 使用固定版本的 Agent、模型配置和资源引用，不提前创建相应管理服务。

执行身份由 spaceId + taskId + executionId + 可选 workflow(runId/nodeId/attemptId) 共同确定。标识是有长度限制的 opaque ID；已有 tw_/wf_/att_ 标识可以直接使用，不对旧格式重命名。executionId 独立于 workflow runId。业务重试、返工或终态后的显式恢复创建新 executionId；同一待输入执行可以接收 answer 后继续。

任务目标、验收标准或执行配置发生变化时，需要显式创建新执行并废弃旧关联；不能直接修改已排队命令的快照。ArtifactRevision 的 version 与产物引用的 version 对应，sha256 指向该版本的实际字节。

revision 为数据库乐观并发版本；lastEventSeq 为某 execution 已应用事件水位；二者不复用旧任务的 seq。ownership 的 workerId/epoch 由服务端认领流程分配，epoch 从 1 开始，更换所有权必须递增，不能从事件自行赋予。

## 应用职责

| 层 | 负责 | 约束 |
| --- | --- | --- |
| Server | 身份权限、任务与工作流状态、当前 attempt/execution、命令准入、验收、下游调度、审计 | 不运行模型工具循环 |
| Runtime | 读取被授权并固定版本的输入，运行 TaskEngine，独立检查，保存检查点并上报事实 | 不接受人工验收，不推进下游，不改工作流当前 attempt |
| Web / CLI / 渠道 | 提交用户意图，观察状态与事件 | 服务模式下不直接写业务存储或调度节点 |
| Gateway | 后续接入路由、连接、限流和渠道适配 | 不成为第二个调度器或权限数据库 |

现有 WorkflowEngine 未来由 Server 侧托管，TaskEngine 由 Runtime 侧调用。当前 StateStore 将持久化与工作区锁合在一起，MR 2 必须拆分存储事务、业务 CAS 和执行目录访问，不能将 withLock 直接改名为分布式锁。

Execution 的 finished 仅表示本次生成/检查过程结束。outcome 为 generated、validation_passed 或 validation_failed。Runtime 不发送 task.accepted；Server 核对当前身份、证据及审批策略后，才更新任务、人工门禁与工作流。自动验收也由 Server 按显式策略决定。

## Runtime v1 协议

入口由 @taskweave/contracts 导出 parseRuntimeCommand、parseRuntimeEvent、classifyRuntimeCommand 和 classifyRuntimeEvent。接入端先限制 HTTP/Stream 消息字节数并解析 JSON，再调用解析函数；类型断言不能代替解析。

共同使用 protocolVersion: 1 和完整 target，时间为 UTC ISO 毫秒格式。版本不支持返回 UNSUPPORTED_PROTOCOL_VERSION，结构错误返回 INVALID_RUNTIME_MESSAGE；错误不携带输入值或未知字段名。

### 命令

共同字段：commandId、target、expectedRevision、createdAt、type、payload。expectedRevision 指 ExecutionRecord 的准入前 revision。

| type | payload | 准入状态 |
| --- | --- | --- |
| execution.start | task、agent、model、executionConfig、workspace、resources、budget，可选 checkpoint | queued |
| execution.cancel | reason | queued / running / waiting_input |
| execution.answer | callId、answer | waiting_input，且 callId 等于当前待回答调用 |

start 中的 task 是目标与验收标准快照。agent/model/executionConfig、资源、工作区输入基线及 checkpoint 使用 id/version/sha256 引用；workspace.id 是受控工作区标识。接入方按目标空间解析并核对版本与内容 hash，资源引用本身不授予访问权限。

不支持 env、apiKey、宿主路径、Shell 命令或带签名下载地址等附加字段。模型和 MCP 凭据经受控配置解析；执行配置引用指向允许的检查命令与权限策略，不能将引用解释成任意命令。goal 和工具文本仍可能包含敏感内容，白名单结构不等于内容脱敏。

maxSteps 为累计模型轮次上限（1–200），timeoutMs 为本次执行时限（1–3,600,000）。恢复时还需核对已用轮次、Provider 和原执行配置；消息通过结构校验不代表允许重置预算。

### 事件

共同字段：eventId、target、ownership、seq、createdAt、type、payload。seq 从 1 开始，按 execution 持久化递增，重新认领和待输入恢复后不清零。

| type | 主要内容 |
| --- | --- |
| execution.started | 开始或恢复执行 |
| message.delta | messageId、有限长度文本增量；保留空格与换行 |
| tool.started / tool.finished | 调用 ID、工具名，完成时含 ok；不广播原始参数与结果 |
| execution.checkpointed | 固定版本的 checkpoint 引用 |
| execution.waiting_input | callId、question、checkpoint |
| execution.finished | outcome、checkpoint、产物版本引用；检查结果必须带 validation 引用 |
| execution.failed | 固定失败分类，可选 checkpoint；不透传原始异常 |
| execution.cancelled | 可选 checkpoint |

资源清单最多 64 项，验收标准最多 30 条，事件中产物引用最多 256 项。正文及引用字段各有边界；所有对象拒绝未知字段，返回重新构造的对象。大段工具输出与完整检查点通过受控存储读取。

此版本不定义 usage 传输；已有 Token 报告继续读取本地账本。服务模式需要独立固定版本的执行报告/usage 协议后才能提供完整计费统计，不能将缺失 usage 计为零消耗。

## 准入、幂等与持久化要求

以下为 MR 2–4 的实现契约，本轮分类函数不提供事务、ACK 或外部副作用保证。

### 命令准入

1. Server 校验可信用户身份、目标空间权限、当前 workflow attempt 与 currentExecutionId。
2. 在空间作用域内查 commandId 回执。相同 ID、相同规范化命令返回已有结果；相同 ID、不同内容返回冲突。
3. 对未见命令，在事务中读取权威 ExecutionRecord，调用 classifyRuntimeCommand，核对 revision、状态及待回答调用。
4. 在同一 SQLite 事务内条件更新 execution revision，并插入 pending 命令行。命令表本身就是持久化投递箱（outbox），无需再向另一个消息系统双写。条件更新未命中时整笔事务回滚，不留下可执行命令。
5. Runtime 通过队列行状态与版本的条件更新领取已准入命令，重新确认当前执行及所有权。队列行的 claim revision 与 ExecutionRecord.revision 分开管理；不能用已推进的 execution revision 重复执行准入校验。业务意图变化必须使用新 commandId。

命令通过身份准入后仍可能在排队时被返工废弃。执行前、产生副作用前和提交结果时都要重新确认当前执行；不得只依赖最初的一次检查。

### 事件应用

1. 由受控 Runtime 将原始协议事件写入 SQLite 事件收件箱，Server 轮询读取并解析结构；进程访问权限和资源作用域由服务适配器校验。从数据库装载当前 attempt/execution 和已分配 ownership，不把消息中的 target/ownership 当作权威状态。
2. 在事务内调用 classifyRuntimeEvent。空间、任务、工作流关联或执行过期返回 stale_execution；worker 或 epoch 不符返回 stale_worker。
3. seq 小于等于水位返回 duplicate，存储层仍须验证已保存 eventId 与规范化内容。相同 seq 不同内容、相同 eventId 不同 seq 均为冲突，不能静默 ACK。
4. seq 大于水位加一返回 gap，暂缓应用并补拉；不跳过缺失事件推进业务状态。终态后新事件返回 invalid_state。
5. 对 apply，在同一 SQLite 事务中保存已应用事件、更新业务投影和消费水位，并将收件箱行标为 applied；这里的 ACK 是数据库处理回执。命令执行结果的回执也用数据库状态提交，不删除原始命令。重新投递沿用原 eventId、seq 和内容。

message.delta 的丢失会破坏文本重建，因此本轮协议不允许随意丢增量或合并后跳过 seq。事件序号分配和收件箱插入必须在同一事务内完成，独立于 Server 的已应用水位。后续若引入限流/快照重建，应先扩展协议。SQLite 中的事件和检查点提供恢复依据；SSE 或内存唤醒只是通知，缺少所需历史时明确报告 gap。

### 生命周期

queued → running → waiting_input → running；running → finished / failed / cancelled。queued、waiting_input 也可被取消或收口为失败。unknown 表示进程失联或副作用不确定，需要明确处理后创建新执行，不能自动认定失败并重放。

分类函数的事件游标含状态：只有 running 能应用进度、检查点、等待输入和 finished；started/failed/cancelled 允许 queued/running/waiting_input。终态上的已保存重复事件仍按回执核对。服务层根据已准入命令区分首次 started、合法恢复与非法重复启动，并原子维护 pendingInputCallId。

ownership 字段与过期事件检查不等于分布式租约已实现，也不能阻止旧进程访问宿主文件。Runtime 必须使用策略选定的受控执行目录、受限凭据和受控副作用接口；MR 3 的复制适配按 execution 隔离，后续 Git 开发目录复用还需独立绑定、单写入者和每次执行的精确输入，详见 [工作区策略目标](../platform-goals.md#工作区策略与开发目录目标)；租约续期、失效、epoch 分配及外部幂等由后续实现负责。

## 本地模式与数据兼容

| 现有能力 | MR 1 行为 | 服务模式后续处理 |
| --- | --- | --- |
| v1 Task / WorkflowRun 与 seq | 不修改字段、解码器和状态语义 | 用单独的平台元数据关联，显式迁移 |
| .taskweave 文件、回执、检查记录 | 不改路径，不写入默认 user/space/execution | 导入时校验身份、引用和内容，重复导入可识别 |
| CLI run/resume/accept 等 | 原有本地行为 | 新增明确的服务连接模式；连接失败不回退本地执行 |
| 只读 HTTP API / Web Demo | 保持现有 API v1 与只读语义 | 写入入口独立增加，需认证和权限校验 |
| Artifact path/hash/bytes | 不伪造快照，不改旧记录 | 新交付保存 blob；旧内容缺失仍明确不可用 |

本轮不提供自动迁移脚本。未来导入已完成任务不能补造人工验收、历史产物字节或新协议事件；本地文件锁继续只约束本地执行。也不能让本地 CLI 和服务端 Worker 同时管理同一可写目录。

新协议 protocolVersion、旧检查点 version、HTTP apiVersion 独立演进。发布包版本仍为 v0.5.0-alpha.1，不因新增契约就宣称 v0.6 服务能力可用。

## 后续 MR 与验收

- MR 2：SQLite、CAS、数据库命令队列/事件收件箱/回执和本地迁移；验证并发准入、重复内容冲突、事务回滚与队列故障窗口。
- MR 3：不可变产物、输入基线与执行目录隔离；验证旧产物保留和返工污染边界。
- MR 4：同机 Runtime 与数据库队列轮询；验证领取/回执前后崩溃、事件重复/缺失、待输入恢复、过期执行及所有权；控制轮询不被模型调用阻塞。
- MR 4.1：工作区策略、开发目录绑定与受控 Git worktree；验证同任务串行复用、并行写入隔离、外部修改与分支漂移、固定版本评审和旧执行失效，现有复制适配及产物引用保持兼容。
- MR 5：登录、控制 API 与 Web/SSE；验证权限、重复操作、会话重连和服务模式显式选择。
- MR 6：零外部数据库服务的本地启动、SQLite 与文件一致备份/恢复、迁移验证、真实模型与故障基线；可选 Compose，补齐 usage/报告服务协议并给出指标完整性说明。

本轮提供 contracts 单元测试，覆盖三种命令、各类事件、字段边界、错误脱敏、证据引用、过期身份、重复/缺口、所有权和终态。它们只验证消息结构与纯准入分类，不能证明数据库一致性或真实执行恢复。
