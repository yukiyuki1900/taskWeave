# CAS 与 SQLite 本地任务队列

状态：v0.6 的设计与边界说明。MR 2 已提供 SQLite 事务、CAS、队列、事件与回执适配，尚未接入现有执行链路；文件隔离、独立 Runtime、服务入口和恢复流程在 MR 3–6 完成。实际 API 与实现范围以 SQLite 适配指南为准。

## 决策与运行方式

默认采用 SQLite + 本地文件 + 数据库任务队列。Server 和 Runtime 可以是不同进程，运行在同一主机，访问受控的同一本地数据库和执行文件目录。已有离线 CLI 保持文件存储，不隐式切换模式。

| 能力 | 默认实现 | 后续扩展 |
| --- | --- | --- |
| 任务、工作流、执行状态 | SQLite，带业务 revision 与身份约束 | 按需求增加 PostgreSQL 适配 |
| 命令投递、回执、去重 | SQLite commands 表兼任 outbox，Runtime 轮询领取 | 按需求增加独立消息传输适配 |
| Runtime 事件传输 | SQLite 收件箱，Server 校验后应用 | 可选 Redis Streams |
| 状态展示与事件续读 | SQLite 已应用事件 + Server 查询/SSE | 保持对外协议 |
| 检查点、附件与产物字节 | 本地受控文件，数据库登记引用和 hash | 可选对象存储 |

Web/CLI → Server 保存业务状态与命令 → Runtime 轮询领取 → 执行模型/工具 → 持久化检查点与事件 → Server 校验、应用事件 → Web 观察或验收。

对话、空间、权限、Skill/MCP 和产物工作台的平台目标保持不变。数据库和传输适配器的选择不改变 Runtime v1 的消息含义。

## CAS 在本项目中的含义

CAS 是 Compare-And-Swap：数据仍满足预期版本和条件时才更新。数据库实现应把比较和修改放在同一条条件 UPDATE 或同一事务中，并检查实际更新行数。

| 场景 | 预期条件 | 冲突时的行为 | 当前实现状态 |
| --- | --- | --- | --- |
| 启动、取消或回答 | 当前 execution、revision、状态；回答还需匹配 callId | 返回版本或状态冲突，重新读取；不直接覆盖 | MR 2 有事务适配，服务接入待完成 |
| 队列命令认领 | 命令仍为 pending，claim revision 未变化 | 未命中者不执行该命令 | MR 2 有条件领取；Runtime 轮询待接入 |
| 人工验收与返工竞争 | workflow/node 当前 attempt、业务 revision、验证与产物版本仍有效 | 旧验收失效，不能推进下游 | 本地模式已有锁与 attempt 校验；数据库 CAS 待实现 |
| 迟到的 Runtime 结果 | 当前 attempt/execution、workerId/epoch 与预期一致 | 拒绝旧结果，不覆盖新执行 | MR 2 校验当前指针并事务应用；服务接入待完成 |
| 事件重复或并发消费 | 已应用水位仍为前一 seq，eventId 与内容符合唯一约束 | 相同已存事件复用；内容冲突拒绝；缺口不跳过 | MR 2 有收件箱、投影与回执持久化 |
| Agent 文件修改 | 文件当前 hash 等于读取时的 expected hash | 返回 CONTENT_CONFLICT，重新读取并决定 | 已有 hash 校验和工具工作区锁；并非跨外部进程的原子 CAS |

revision 表示记录修改版本，attemptId 表示工作流的一次逻辑尝试，executionId 标识实际执行，epoch 表示执行所有权代次，seq 表示事件顺序。它们分别校验不同的过期来源，不能互相替代。

### 示例一：两个启动请求都读到 revision=3

两个不同 commandId 的请求都可能通过内存中的 classifyRuntimeCommand。只有在数据库中原子执行下面的条件更新，才能保证其中一个成功。

```sql
-- 示意 SQL；正式表结构、参数绑定和事务封装由 MR 2 实现。
UPDATE executions
SET revision = revision + 1
WHERE space_id = :space_id
  AND id = :execution_id
  AND task_id = :task_id
  AND revision = 3
  AND status = 'queued';
```

更新 1 行：取得本次命令准入权，在同一事务中插入 pending 命令；此时不提前把执行状态改为 running。更新 0 行：记录不存在、状态或版本已经变化，回滚，不插入命令。

同一个 commandId 的重复请求先查回执，比较规范化命令内容后返回原结果。CAS 解决并发覆盖，commandId 唯一约束解决请求去重，两者都需要。

CAS 本身不能阻止客户端重新读取 revision=4 后，用另一个 commandId 再次启动仍为 queued 的执行。存储层还需保证每个 execution 只有一个逻辑 start 意图；同一待回答 callId 也只能提交一次回答。通过唯一约束或事务内待处理标记阻止这类重复，不能只依赖 revision。父任务的 currentExecutionId 和工作流当前 attempt 也需在同一准入事务内校验。

### 示例二：验收与返工同时发生

评审者打开的是 requirements 的 attempt A。另一个操作已将该节点返工为 attempt B。旧页面的“通过”请求仍携带 A；服务层必须在提交审批时核对当前 attempt 和业务 revision，更新未命中就拒绝，不能把 B 一起批准。

如果验收需要重新运行检查，检查在数据库事务外执行，绑定不可变产物版本与证据。检查完成后，以原 attempt/revision/证据引用做短事务提交；期间发生返工则审批不生效。运行检查期间不占用 SQLite 写事务。

人工验收属于 Server 业务操作，不增加 execution.accept Runtime 命令。现有本地 WorkflowEngine 在工作区锁内检查 attempt；本轮没有将这段逻辑改为数据库事务。

### 示例三：两个消费者都准备应用 seq=18

假设当前 lastEventSeq=17，两个消费者都可能在内存判断事件可应用。最终事务必须条件更新水位（WHERE last_event_seq=17），同时保存唯一事件、业务投影和收件箱处理结果；其中一个事务提交，另一个重新读取并核对已存事件。

同一事件不能重复累计 Token、推进节点或创建下游。相同 seq 不同内容属于冲突；seq=19 先到时属于缺口，需要补齐 18，不能直接将水位改到 19。

v0.6 默认单个事件应用者；规则仍用于崩溃后重放，也为以后增加消费者保留正确边界。

## 数据库任务队列

以下是完整服务的职责划分；MR 2 Schema 只实现 tasks、workflow_node_heads、executions、commands、runtime_event_inbox、events 和迁移记录。完整工作流、成员权限及产物元数据仍按后续阶段交付。

- commands：命令正文、规范化内容摘要、队列状态、claim revision、领取者和结果回执。唯一键包含空间及 commandId。
- runtime_event_inbox：Runtime 持久化的原始事件及处理标记，Server 在应用前核对身份、所有权和顺序。待校验事件不直接暴露给 Web 或用于业务统计。
- events：Server 已应用的事件，保证 execution 内 seq 以及 eventId 的一致性，供续读和审计使用。
- tasks / workflow_node_heads / executions：MR 2 的任务、当前 attempt/execution、所有权和已应用水位；完整 workflow_runs 聚合与调度仍需服务接入。
- artifact_revisions / checkpoint 元数据：不可变文件的逻辑引用、归属、hash 与提交状态。

持久化接口应支持共享事务边界，保证跨上述记录的条件更新与插入可以一起提交。队列状态 pending/claimed/completed/rejected/unknown 与 ExecutionStatus 分开；队列领取版本也不复用 execution revision。

### 入队与领取

1. Server 校验操作者、目标空间、当前 attempt/execution 和命令内容。
2. 短事务中查询命令回执、做业务 CAS、插入 pending 命令，一起提交。commands 已是 outbox，不需要另起消息服务，也不需要再插入一份相同投递记录。
3. Runtime 轮询待执行命令，以队列状态和 claim revision 的条件更新完成领取；仅更新成功者进入执行准备。
4. 领取后再次核对目标是否仍有效，通过受控认领流程确认 workerId/epoch。排队期间已被返工的命令不执行副作用。
5. 模型调用、命令检查与文件写入都在数据库事务外执行；独立轮询控制命令，不能等待模型请求结束才读取 cancel。
6. 将执行结果与命令回执持久化。SQLite 中的回执状态就是 ACK；进程内通知丢失后仍可轮询发现命令或事件。

### 事件持久化与应用

Runtime 在短事务中校验已分配所有权、分配事件 seq 并插入事件收件箱，避免序号已递增但事件不存在。生成端序号与 Server 已应用水位分开；重新投递复用原 eventId、seq 和内容。

Server 在应用事务内核对当前 attempt/execution 和 ownership，分类重复、缺口及终态；持久化已应用事件、业务投影、水位及处理标记。存在冲突或缺口时不伪造成功回执。

新 ownership 不能直接绕过旧事件缺口。首次服务实现不自动接管运行中的执行；需先收口旧执行和待处理事件，再按明确恢复策略分配所有权或创建新 execution。

### 崩溃恢复

- 命令仍为 pending：下次轮询可以继续领取。
- 已领取但未记录任何副作用意图：确认旧执行器退出，并检查持久化账本后，才决定是否重新排队。
- 已记录工具/检查 started，未记录完成结果：保留 unknown，由用户或明确恢复策略处理；不能仅因领取超时而重放。
- 结果或事件已保存但尚未应用：从持久记录继续，核对唯一键、内容和水位。
- 单 Runtime 的认领记录不能被称为已实现分布式租约；后续跨主机需要独立的租约、fencing 和副作用幂等设计。

## SQLite 与本地文件的一致性

数据库事务不能包住文件系统或外部服务副作用。检查点与产物先写临时文件、计算 hash，再通过受控原子替换形成不可变文件，最后短事务登记 ready 引用。文件写入后数据库提交前崩溃，可以留下未引用文件，但不能留下指向未完成文件的已验收产物。清理前核对引用和活跃执行。

已有 write_file 的 hash 比较与 rename 之间仍可能被外部编辑器修改；当前工作区锁只约束遵循该锁的 TaskWeave 执行器。MR 3 的复制适配通过独立 execution 目录和不可变交付版本减少外部写入影响；后续工作区策略允许受控 Git 开发目录串行复用，但须校验单写入者并记录每 execution 的实际输入，详见 [工作区目标](../platform-goals.md#工作区策略与开发目录目标)。目录隔离和文件 hash 校验均不构成操作系统原子 CAS。

数据库使用同机本地磁盘，启用 WAL、外键和有界 busy 等待/重试。所有写入保持短事务；需要提前获取写入资格的多步更新可以使用 BEGIN IMMEDIATE，遇到忙或读快照冲突时重开事务并重新判断条件。不能在模型调用期间持有写事务。[SQLite 事务文档](https://www.sqlite.org/lang_transaction.html)

WAL 模式允许读写并行，但同一时刻只有一个写事务；Server 和 Runtime 应位于同一主机，不通过网络文件系统共享数据库。[SQLite WAL 文档](https://www.sqlite.org/wal.html)

备份应取得数据库的一致快照及其引用的不可变文件，并防止备份期间这些文件被清理；不在运行中仅复制 taskweave.db 就宣称备份完整。具体备份、恢复命令和持久化参数在 MR 6 验证。[SQLite 备份文档](https://www.sqlite.org/backup.html)

## 本轮变更与后续验收

MR 2 新增 SQLite 适配和用例，拆分本地锁职责并更新目标、Skill 演进与路线图。Runtime v1 消息保持原样；当前 CLI 仍使用本地文件模式。没有增加或改变现有 Skill 可调用的命令、参数或授权方式，预置 Skill 集合另行交付。

MR 2 已补充迁移、CAS、队列、事件和回执源码与并发/恢复用例，本轮未执行测试。MR 3 实现不可变文件与执行目录隔离；MR 4 接入轮询 Runtime 与控制命令；MR 5 提供身份、Web 操作和 SSE；MR 6 验证本地启动、升级迁移、备份恢复和故障基线。
