# s12 · Task System —— 章节教程

> 本教程讲清一件事:**大目标要拆成带依赖关系的持久化任务图,而不是会话内的 Todo 清单。** s05 的 TodoWrite 是 agent 自己的执行步骤;s12 的 Task System 是落盘在 `.tasks/` 的可恢复目标系统,带 `blockedBy` DAG、认领(claim)与解锁,为多 agent 协作打地基。格言:大目标拆成小任务,排好序,持久化。

---

## 🌳 主干一句话

每个任务是一个 `.tasks/{id}.json` 文件,用 `blockedBy` 声明依赖;**只有依赖全部 completed 才能 claim**;complete 后扫描下游并报告「刚解锁的任务」。五个任务工具通过 dispatch map 接入,agent loop 本身不变。

```python
# 状态机: pending ──claim──→ in_progress ──complete──→ completed
create_task(subject, blockedBy=[...])  →  save_task → .tasks/*.json
claim_task(id)   → can_start? → owner + in_progress
complete_task(id) → completed + report unblocked downstream
```

---

## 🔬 核心代码精读（架构决策级,逐行看「为什么」）

### 1. Task 数据结构

```python
@dataclass
class Task:
    id: str
    subject: str
    description: str
    status: str          # pending | in_progress | completed
    owner: str | None    # 多 agent 场景:谁在做
    blockedBy: list[str] # 依赖的任务 ID 列表
```

| 字段 | 架构含义 |
|---|---|
| `id` | 全局唯一标识,依赖边用 ID 连接 |
| `blockedBy` | 有向依赖边;A 的 blockedBy 含 B → B 必须先 complete |
| `owner` | 认领制,防多 agent 重复做同一任务(s15 会用到) |
| 磁盘 JSON | **跨会话持久化**;进程重启、上下文 compact 后仍在 |

### 2. can_start:依赖检查(claim 的前置门)

```python
def can_start(task_id: str) -> bool:
    for dep_id in task.blockedBy:
        if not _task_path(dep_id).exists():
            return False   # 缺失依赖 = blocked
        if load_task(dep_id).status != "completed":
            return False
    return True
```

**只有 blockedBy 全部 completed 才可开始。** 缺失的依赖 ID 也视为 blocked( fail-safe,不崩溃)。

### 3. claim_task / complete_task

```python
def claim_task(task_id, owner="agent"):
    if task.status != "pending": return "cannot claim"
    if not can_start(task_id): return f"Blocked by: {deps}"
    task.owner = owner; task.status = "in_progress"; save_task(task)

def complete_task(task_id):
    task.status = "completed"; save_task(task)
    unblocked = [t.subject for t in list_tasks()
                   if t.status == "pending" and can_start(t.id)]
    return f"Completed ...\nUnblocked: {unblocked}"
```

| 动作 | 状态变迁 | 架构含义 |
|---|---|---|
| claim | pending → in_progress | 显式「开始做这个任务」,设 owner |
| complete | in_progress → completed | 完成 + **主动报告下游解锁**,引导 agent 下一步 |

教学版无 `release`(in_progress → pending);生产 CC 在 teammate 终止时会 unassign。

### 4. 五个任务工具(又一次 dispatch map 扩展)

```python
TOOL_HANDLERS = {
    ...,
    "create_task": run_create_task,
    "list_tasks": run_list_tasks,
    "get_task": run_get_task,      # 完整 JSON,跨会话恢复用
    "claim_task": run_claim_task,
    "complete_task": run_complete_task,
}
```

`list_tasks` 一行摘要;`get_task` 完整细节——**列表 vs 详情分离**,与 s07 目录/正文两层同源。

### 5. 示例 DAG

```
schema (无依赖)
  ├─→ endpoints ──→ tests
  └─→ docs
```

完成 schema → 解锁 endpoints 和 docs;完成 endpoints → 解锁 tests。

**实现细节（不必精读,按需跳源码）:**
- `TASKS_DIR = .tasks/`（`s12_task_system/code.py:52`）
- 教学版省略 s11 完整错误恢复,聚焦任务层（文件头注释）
- 无环检测;教学版只演示 blockedBy 检查

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| Todo 无法表达先后 | `blockedBy` 依赖图 | 盖屋顶前必须先打地基;DAG 编码执行顺序 |
| 会话结束进度丢失 | `.tasks/{id}.json` 落盘 | 目标与进度在 harness 外部,不绑 messages |
| 依赖未完成就开工 | `can_start` + claim 前检查 | 硬约束优于靠模型自觉 |
| 做完一个不知下一个 | complete 报告 unblocked | 主动推送「可认领队列」,减模型推理负担 |
| Todo vs Task 区别 | Todo=会话内步骤;Task=可认领持久目标 | s05 管「怎么做」;s12 管「做什么、按什么顺序、谁在做」 |
| 与 s11 关系 | 任务层与错误恢复独立 | tasks.ts 只管 CRUD;withRetry 只管 API 错误;可组合 |

---

## 🧩 通用工程类比

| s12 概念 | 工程界的等价物 |
|---|---|
| Task + blockedBy | DAG / Makefile 依赖 / CI pipeline stages |
| can_start | 拓扑排序后的「就绪节点」/ 门禁检查 |
| claim + owner | 分布式锁 / issue assign / 工单认领 |
| complete + unblocked | 依赖图下游节点激活 / 事件驱动 workflow |
| `.tasks/*.json` | 持久化 job store / 工单数据库 |
| pending/in_progress/completed | 有限状态机 / Kanban 三列 |

**s05 TodoWrite vs s12 Task System:**

| | s05 TodoWrite | s12 Task System |
|---|---|---|
| 存储 | 进程内 CURRENT_TODOS | `.tasks/*.json` |
| 依赖 | 无 | blockedBy DAG |
| 生命周期 | 当前会话 | 跨会话 |
| 分工 | agent 自用清单 | owner/claim,可多 agent |
| 粒度 | 执行步骤 | 可追踪、可解锁的目标 |

---

## 🎤 一段话讲清这一章

> 「s12 解决大项目里任务有先后、s05 Todo 又只在内存里、会话一关就丢的问题。每个任务是一个 JSON 文件,blockedBy 声明依赖,形成 DAG。can_start 检查所有依赖是否 completed,claim 才能把 pending 变 in_progress 并设 owner;complete 变 completed 并报告刚解锁的下游任务。五个工具走 dispatch map,循环不变。和 s05 的区别:s05 是当前任务的执行清单,s12 是落盘、可认领、带依赖、跨会话的目标系统,也是后面多 agent 协作的基础。Demo 测试时,README 里四条 prompt 要在同一次 REPL 会话里按顺序输入,才能看到创建→列表→认领完成→解锁的完整链路。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:持久目标与执行步骤分离;依赖用图表达,用 can_start 硬约束;进度落盘,不绑上下文。
- **记忆锚点**:pending → claim → in_progress → complete → completed。blockedBy = 边。complete 报 unblocked。Todo 在内存,Task 在磁盘。
