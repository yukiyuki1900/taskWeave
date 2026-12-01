# v0.6 MR 2：SQLite 平台存储

状态：MR 2 的存储/队列在 MR 4 接入同机 Runtime、Agent Loop 与独立操作者 CLI；既有本地 CLI 和只读 Server/Web 不切换存储。本轮未执行测试、类型检查、依赖边界检查或构建。完整业务与 Web 控制仍待接入，见 [Runtime 指南](runtime.md)。

## 运行要求与入口

`@taskweave/adapters/sqlite` 使用 Node 内置 `node:sqlite`，要求 Node 22.13+，不增加 npm 驱动或原生编译依赖。该版本的内置模块仍处于开发稳定性阶段，可能输出实验性提示；适配器仅使用同步数据库、绑定参数、exec 与 close 的基础 API。见 [Node 22.13 SQLite 文档](https://nodejs.org/download/release/v22.13.0/docs/api/sqlite.html)。

现有适配器根入口不加载 SQLite；本地 CLI 保持 Node 20.19+ 与 JSON/JSONL 文件模式。打开平台数据库不会迁移或读取旧任务，不会因为数据库失败自动回退文件模式。当前也没有新增 `--storage`、服务连接或数据库启动命令。

```ts
import { SqlitePlatformStore } from '@taskweave/adapters/sqlite';

// 目录由宿主配置，不能接受模型提供的任意主机路径。
const store = await SqlitePlatformStore.open('.cache/platform-example');
try {
  store.transaction(tx => {
    tx.createTask({
      id: 'task_example', spaceId: 'space_example', ownerId: 'user_example',
      kind: 'code', goal: '实现标题规范化', acceptanceCriteria: ['覆盖空白输入'],
      status: 'pending', revision: 0
    });
    tx.createExecution({
      spaceId: 'space_example', taskId: 'task_example', executionId: 'execution_example',
      requestedBy: 'user_example', status: 'queued', revision: 0, lastEventSeq: 0,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    }, 0);
    // 如需启动，可在同一事务中 enqueueCommand，携带完整 Runtime v1 ExecutionSpec。
  });
  console.log(store.getExecution('space_example', 'execution_example'));
} finally { store.close(); }
```

该示例只保存状态，不调用模型或运行代码；复用目录再次创建相同 ID 会冲突。实际服务必须先验证调用者、空间与资源权限，不能把这里的 API 直接暴露给客户端。

## 数据布局与事务

受控目录中创建 `platform.sqlite`，启用 WAL、外键、`synchronous=FULL`，新文件权限为 0600、新目录为 0700；已存在父目录及其访问控制由宿主负责，最终目录和数据库文件拒绝符号链接。数据库仅放在同机本地磁盘，不能通过网络共享文件实现跨主机 Worker。

| 表 | 本次实现 |
| --- | --- |
| schema_migrations | 迁移版本与内容摘要；校验 application_id、user_version，拒绝未来版本或非空未知数据库 |
| tasks | 平台任务、revision 和 currentExecutionId；内部更新使用条件 UPDATE |
| workflow_node_heads | 空间/run/node 的当前 attempt 指针和 revision；完整 workflow_runs 聚合与调度接入待后续实现 |
| executions | 执行记录、所有权、revision、已应用水位；独立保存 producer seq |
| commands | 命令正文/摘要、唯一逻辑意图、队列状态、领取版本、领取者及回执；兼任 outbox |
| runtime_event_inbox | Runtime 原始事件、唯一 ID/seq、内容摘要、待应用/已应用/拒绝标记 |
| events | 已接受的执行事实，供后续查询/SSE 续读；未通过校验的原始事件不进入此表 |
| runtime_sessions（v3） | 独立 session revision、当前检查点、细粒度水位与阶段耗时 |
| runtime_effects（v3） | 模型、普通工具与检查命令的持久意图、输入摘要和结果 |
| runtime_observations（v3） | Agent Loop 细粒度 trace；不直接暴露为公开视图 |

事务 API 采用同步 `BEGIN IMMEDIATE`，共享任务/执行 CAS、命令和事件写入边界。一次回调失败全部回滚；即使调用者捕获了某个持久化操作的异常，事务也不会提交先前的部分修改。拒绝 async、返回 thenable、嵌套事务及事务结束后的句柄调用。

默认 busy 等待 2 秒，可通过 `busyTimeoutMs` 设置为 0–5 秒；超限返回 `SQLITE_BUSY`，调用者重新读取后再决定是否重试。适配器不会自动重跑事务回调。模型、工具、网络、文件复制和独立检查必须在事务外执行；同步回调本身不能保证调用方没有错误地执行阻塞操作。

迁移摘要用于校验迁移记录，不是对数据库文件篡改的完整性认证。用户、空间、成员权限、完整工作流与备份命令不在本 MR 接入范围内；MR 3 新增产物快照、基线、交付和确认表，详见 [产物指南](immutable-artifacts.md)。

## 命令准入与领取

1. 调用者完成授权后，将命令交给 `enqueueCommand`；入口重新解析 Runtime v1 白名单字段。
2. 同一空间/commandId 重复请求比较规范化内容与摘要；完全一致返回已保存记录，即使其 expectedRevision 已过期。返回记录包含原 admittedRevision 和当前队列状态/回执。
3. 新命令检查任务当前 execution、工作流当前 attempt、执行 revision、状态和待回答 callId。启动 spec 的目标与验收条件必须匹配任务。
4. 条件更新 execution revision 并插入 pending 命令，同事务提交。每个 execution 只有一个 start、一个 cancel、每个 callId 一个 answer，防止换 commandId 后重复表达同一意图。
5. `claimNext(workerId, types?, target?)` 使用队列状态/claimRevision 原子领取，重新检查目标和状态。start 分配首次 ownership `{workerId, epoch: 1}`；控制命令仅交给该所有者。支持单独过滤 cancel/answer，供 Runtime 独立轮询；可按 spaceId/executionId 过滤，优先处理同一执行的取消。
6. `finishCommand` 核对领取者与 claimRevision，持久化 completed/rejected/unknown 回执；重复回执必须内容相同。completed 表示命令已处理，不等于执行完成或任务验收。

队列领取版本不复用 execution revision。首次实现不提供超时重排、自动接管或分布式租约；workerId 由可信 Runtime 宿主配置，不是客户端自行声明的权限凭据。

unknown 回执不重新排队；生成水位等于已应用水位且执行仍活跃时，同事务标记 execution 为 unknown。有待应用事件则保留执行投影，先处理已保存事实，不能丢弃可能已保存的完成结果。宿主确认旧执行器已退出、核对副作用并收口收件箱后，可用 `markExecutionUnknown(target, ownership, expectedRevision)` 显式退役活跃执行；有待处理事件、旧版本或错误所有者时拒绝。该接口也可退役已被新 attempt 替代的旧执行，不会修改新执行或任务状态。

## 事件生成与应用

`appendEvent` 接受不含 seq 的事件草稿，在同一事务中分配下一个 producer seq 并插入收件箱。重试须复用 eventId、createdAt、目标、所有权与正文；内容变化返回冲突。新事件校验当前 attempt/execution、workerId/epoch 和活跃状态。

Server 通过 `applyEvent` 检查完整目标、所有权、已应用水位和状态，并原子提交 execution 投影、events 与收件箱标记。缺口返回 `gap`，保持待应用；旧目标/所有权或非法状态记录拒绝。对已应用事件重放核对 eventId、seq、正文和摘要后返回 duplicate，不重复修改 revision。

开始事件须对应同一 Worker 已领取/处理的 start；等待输入后的恢复开始须对应已领取/处理的 answer，且匹配原 callId。命令回执为 unknown 时仍可处理之前持久化的开始/完成事实。finished 只记录执行及验证引用，不批准业务任务或创建下游节点；产物与检查点仍是逻辑引用，文件真实性与不可变内容由后续适配验证。

MR 4 在完成事务中写入事件、应用执行投影并保存最终命令回执；已增加工具/检查/模型副作用账本、产物提交与单 execution usage 报告。未知副作用不重放；命令回执仍不是外部副作用的 exactly-once 保证。业务任务审批和工作流调度未接入。

## 文件模式兼容与后续

`WorkspaceLock` 与 `LocalStateData` 已拆开，旧 `StateStore` 保持两者的组合接口，TaskStore 委托 `FileWorkspaceLock` 使用原有 run.lock 格式。旧引擎仍在执行期间持有工作区锁；新 SQLite 事务不借用该长锁，也不把它当作数据库锁或租约。

MR 3 已提供内部不可变产物与独立目录适配，schema v2 从 v1 追加迁移，现有数据不变；MR 4 已接入同机 Runtime 轮询、检查点和恢复，追加 schema v3 且保持 v1/v2 迁移摘要不变；MR 5 接入认证、控制 API 与 Web。备份必须覆盖一致数据库快照及引用文件，不能在运行中仅复制主数据库文件；相关命令仍在 MR 6 交付。

新增用例覆盖两进程竞争领取/应用事件、CAS、逻辑意图去重、回滚、重启、旧 attempt、错误 Worker、未知结果、内容冲突和迁移不兼容。本轮只做源码审阅与差异格式检查，没有执行这些用例。

评审/CI 请在 Node 22.13+ 执行：

```bash
node --import tsx --test packages/adapters/test/sqlite-platform.test.ts
npm test
npm run typecheck
npm run check:boundaries
```

Node 20 上新增 SQLite 集成用例会明确跳过，并单独验证不支持版本的错误；不能把跳过解释为 SQLite 功能验证通过。
