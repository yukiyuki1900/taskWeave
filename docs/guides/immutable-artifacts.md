# v0.6 MR 3：输入基线、隔离目录与不可变产物

状态：MR 3 的 `ArtifactService`、`ArtifactFiles` 和 SQLite schema v2 已在 MR 4 接入独立 Runtime、Agent Loop 与操作者 CLI（[指南](runtime.md)）；MR 4 追加 schema v3。既有本地 CLI/Server/Web 和旧 JSON/JSONL 数据不迁移。新增用例未执行，不表示链路已经验收。

## 解决的问题

旧模式中，多个节点或重试使用同一个工作区；历史记录即使保存文件摘要，也不能恢复已被覆盖的字节。下游可能读到返工后的文件，人工确认的路径也可能已变成另一份内容。

本方案采用 **独立目录复制 + 不可变产物存储 + SQLite 版本引用**：

- 源目录先捕获为内容快照；输入基线固定源快照、上游确认记录和上下文版本引用。
- 每个 execution 新建独立工作目录；workflow 的 run/node/attempt 同时绑定在基线与 ready 标记中。同一 attempt 下的不同 execution 也不共用目录。
- 输出保存为按 SHA-256 寻址的独立字节，不对工作文件做硬链接；交付记录保存精确 ArtifactRevision、输出快照和完整变更清单。
- 人工确认绑定 deliveryId，交付与确认都不可原地更新。返工须创建新的 execution，生成新的交付版本。确认动作本身不批准 Task、不推进工作流。
- 下游只导入上游明确交付且已有确认记录的文件，不复制上游临时文件或整个执行目录。同路径不同内容拒绝合并，需要调用方显式选择输入，不能静默覆盖。

## 与后续工作区策略的关系

本指南描述 MR 3 已实现的复制适配，仍然是每 execution 一个独立目录。平台目标已扩展为 [按场景选择工作区策略](../platform-goals.md#工作区策略与开发目录目标)：只读任务不强制创建 worktree，独立产物使用受控目录，仓库写入后续使用任务专属 Git worktree；同一开发任务可在校验归属、单写入者和准确输入后跨 execution 复用开发目录。

上述 Git 与复用模式尚未实现，也不能直接复用当前 `attempts/<execution-key>` 目录来模拟。MR 4 已接入当前复制接口，MR 4.1 再增加独立 workspaceId 绑定和适配；复用时每个 execution 仍保存自己的输入快照、变更清单、交付与确认。现有不可变产物存储及 SQLite 版本引用继续作为所有策略的共同交付机制。

## 入口与调用顺序

文件适配器可在 Node 20.19+ 使用；与 SQLite 组合要求 Node 22.13+。无新依赖，不启动服务或监听端口。

```ts
import { ArtifactService } from '@taskweave/core';
import { LocalArtifactFiles } from '@taskweave/adapters';
import { SqlitePlatformStore } from '@taskweave/adapters/sqlite';

const store = await SqlitePlatformStore.open('.cache/platform/database');
const files = await LocalArtifactFiles.open('.cache/platform/files');
const artifacts = new ArtifactService(store, files);
// task / queued execution 先由业务层创建；省略身份与空间资源授权。
const target = { spaceId: 'space_example', taskId: 'task_example', executionId: 'execution_example' };
try {
  // sourceDirectory 由宿主配置；捕获期间应停止对源目录的写入。
  const source = await artifacts.captureSource(target.spaceId, sourceDirectory);
  const { baseline, directory } = await artifacts.prepareAttempt({
    target, baselineId: 'baseline_example', sourceSnapshotId: source.id,
    upstreamApprovalIds: [], context: [], expectedRevision: 0
  });
  // directory 是唯一受控执行目录。准备基线后 execution revision 已递增。
  // enqueue start 的 workspace 必须是：
  // { id: target.executionId, base: { id: baseline.id, version: '1', sha256: baseline.snapshotId } }
  // 此后由 MR 4 Runtime 领取、启动、处理事件和调用模型。
  // 在停止执行目录写入、完成检查且无待处理收件箱事件后：
  const delivery = await artifacts.publish({
    target, deliveryId: 'delivery_example', paths: ['README.md'],
    ownership: { workerId: 'runtime_example', epoch: 1 }, expectedRevision: currentExecutionRevision
  });
  // finished 事件应用后，人工确认指定交付版本（业务任务验收另行处理）：
  const approval = await artifacts.confirm({
    target, approvalId: 'approval_example', deliveryId: delivery.id, decidedBy: 'user_example',
    expectedTaskRevision: currentTaskRevision, expectedExecutionRevision: finishedExecutionRevision
  });
  // 下游 prepareAttempt 显式传入 upstreamApprovalIds: [approval.id]。
  const bytes = await artifacts.readArtifact(target.spaceId, delivery.id, 'README.md');
} finally { store.close(); }
```

示例中的目录及当前 revision 是调用方提供的值，不是已实现的 CLI 命令。实际顺序必须依据数据库重新读取的状态执行；不能在 queued 状态直接 publish，也不能在 running 状态 confirm。

`captureSource` 保存并登记源快照。`prepareAttempt` 先验证输入字节、保存合并快照并复制到独立目录，然后以当前 execution revision 绑定基线；基线只能在未入队 start、未分配 Worker 的 queued 执行上首次绑定。绑定推进 execution revision。重复相同基线可返回同一已准备目录，不会重新复制或清空正在执行的内容；改变源、上下文或上游确认列表均冲突。

`publish` 要求当前 task/execution/attempt、正确 Worker/epoch、执行 revision、running/finished 状态以及没有待应用事件；原子登记输出快照、交付和递增 execution revision。一 execution 只有一个交付；新增交付须新 execution。重复 deliveryId 必须内容完全一致；如果目录已被修改，重新 publish 会冲突，应使用 getDelivery/readArtifact 读取已保存结果。

`confirm` 要求当前 finished 执行及 task/execution revision。插入确认与递增 task revision 同事务，任务状态不变。一交付只允许一个确认记录；相同 ID/内容可重放。调用方必须核对确认权限和检查结果，不能把这个接口等同于完整业务验收。跨节点失效传播和返工调度在后续 Server 业务接入中集成；显式引用旧确认表示选择该历史版本，不自动跳到最新版本。

`context` 是配置、Skill 等的版本/摘要引用，只冻结引用，不保存完整 Skill 包或检查点字节。Runtime 还需校验实际上下文内容与 start spec；本轮不宣称完整执行环境可复现。

## 文件与数据库布局

本地文件根下按空间 ID 的 SHA-256 分区：

```text
spaces/<space-key>/
  blobs/<sha256>                        # 不可变文件字节，空间内去重
  snapshots/<snapshot-sha256>.json     # 按路径排序的 v1 文件清单
  attempts/<execution-key>/
    workspace/                         # 独立可写副本
    ready.json                         # 目标与输入快照标记，复制完成后写入
```

space-key 和 execution-key 都由对应 ID 哈希派生，避免 ID 中冒号及大小写在不同文件系统上的碰撞。数据库与文件根目录由宿主固定，不能来自模型或客户端的任意路径。

SQLite schema v2 保留原 v1 迁移原文和摘要，在同一事务追加 `content_snapshots`、`input_baselines`、`artifact_deliveries`、`artifact_approvals`，使用空间作用域、外键和逻辑唯一约束。ArtifactRevision 嵌入不可变 delivery JSON，读取 delivery 后按路径定位。没有以路径为键的可变“最新字节”指针。所有元数据写入端口均为内部可信接口；它们不会在数据库事务内访问文件，直接绕过 ArtifactService 写入元数据时，宿主必须自行履行字节校验与持久化前置条件。

## 一致性与失败恢复

SQLite 和文件不是一个原子事务。文件先写入同目录临时文件、fsync，再以排他硬链接发布到内容地址；该硬链接仅用于发布已经复制的临时文件，不链接源工作文件。目标已存在时核对字节，绝不覆盖。最后提交数据库 ready 引用。读取历史产物和确认前重新核对清单、文件摘要与字节数。

崩溃可能产生未引用 blob、快照或部分/完整 attempt 目录；不会提交指向尚未保存字节的成功引用。已存在目录拒绝重新 materialize，部分目录不自动认领、清理或继续。复制完成后若数据库 CAS 失败，也不重新使用该目录；宿主核对状态后应退役该 execution 并创建新 execution。ready.json 只是复制完成标记，执行准入仍以数据库绑定和当前状态为准。GC 与自动恢复工具暂未提供，保留孤立文件作为排查证据。

文件权限默认目录 0700、blob/manifest 0444、工作副本 0600；同 UID 进程仍能改权限，因此只读权限不是物理不可变或安全沙箱。每次读取会校验完整性；需要防恶意进程访问时，后续增加 OS 用户/容器隔离。根目录父级由宿主管理，内部拒绝符号链接与特殊文件；源文件拒绝多硬链接，路径拒绝穿越、Windows 保留名、大小写及父子文件冲突。

捕获排除 `.git`、`.taskweave`、`.worktrees`、`node_modules` 以及 `.env`/`.env.*`（保留 `.env.example`）。这不是敏感数据扫描；其他文件中的密钥仍由调用方处理。首次限 512 文件、单文件 8 MiB、总计 32 MiB，捕获最多遍历 4096 个非排除项、路径层级最多 32；不保留空目录、执行权限、ACL、时间戳或 Git 元数据。二进制文件保存原始字节。捕获不是文件系统原子快照：调用方必须暂停源目录/执行目录写入；逐文件大小和时间变化检测只辅助发现竞争。

备份需协调数据库一致快照与全部被引用文件；不能只复制 SQLite 主文件。自动 GC、备份恢复、跨主机对象存储、Git worktree 适配及大仓库增量复制在后续交付。

## 验证与下一步

新增 14 组用例，覆盖确定性清单、路径/容量限制、变更清单、复制隔离、旧字节、篡改、空间隔离、基线重放、CAS 回滚、旧 attempt/Worker、确认版本、下游输入与冲突、v1 升级、孤立目录和 start 绑定。本轮未执行测试、类型检查、依赖边界检查或构建。

评审/CI 在 Node 22.13+ 执行：

```bash
node --import tsx --test packages/adapters/test/immutable-artifacts.test.ts packages/adapters/test/sqlite-platform.test.ts
npm run typecheck
npm run check:boundaries
```

MR 4 已将这套接口接入独立 Runtime：受控工作目录、固定输入、start、取消/回答、工具/检查/模型账本、检查点、最终产物与 usage。详见 [Runtime 指南](runtime.md)，新增用例未执行；完整业务验收及下游调度仍待接入，必须明确引用已确认版本。MR 4.1 单独扩展工作区策略与 Git worktree；MR 5 接入认证和 Web 操作，只展示已实现且已授权的策略。现有 CLI 与只读 Web 的行为保持原样。
