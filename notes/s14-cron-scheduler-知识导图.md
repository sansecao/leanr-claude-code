# s14 · Cron Scheduler —— 章节教程

> 本教程讲清一件事:**定时任务不能靠人每次来推——独立调度线程按 cron 表达式自动入队,queue processor 在 Agent 空闲时交付,agent_loop 只消费已触发的任务。** 格言:按时间表生产工作,调度与执行解耦。

---

## 🌳 主干一句话

四层解耦:**Scheduler**(daemon 线程,1s 轮询,时间到了写 `cron_queue`) → **Queue**(线程安全缓冲) → **Queue Processor**(Agent 空闲时 `agent_lock` 非阻塞抢占,拉起一轮) → **Consumer**(`agent_loop` 开头 `consume_cron_queue`,注入 `[Scheduled] prompt`)。任务定义可 **durable** 持久化到 `.scheduled_tasks.json`,进程重启后恢复;但调度器本身随进程生死——不是系统 crontab。

```python
# Layer 1: 调度线程 — 只负责「时间到了 → 入队」
if cron_matches(job.cron, now) and _last_fired[job.id] != minute_marker:
    cron_queue.append(job)

# Layer 3: 队列处理器 — 只负责「有活且空闲 → 唤醒 Agent」
if has_cron_queue() and agent_lock.acquire(blocking=False):
    run_agent_turn_locked()

# Layer 4: 消费者 — 只负责「从队列拿活 → 注入 messages」
for job in consume_cron_queue():
    messages.append({"role": "user", "content": f"[Scheduled] {job.prompt}"})
```

---

## 🔬 核心代码精读（架构决策级,逐行看「为什么」）

### 1. CronJob: 任务定义 vs 触发实例

```python
@dataclass
class CronJob:
    id: str
    cron: str        # "0 9 * * *" 五段式
    prompt: str      # 触发时注入给 Agent 的消息
    recurring: bool  # True=周期, False=一次性
    durable: bool    # True=写 .scheduled_tasks.json
```

| 字段 | 架构含义 |
|---|---|
| `cron` | 调度规则,与 prompt 分离——「何时」与「做什么」解耦 |
| `recurring` | 一次性任务触发后从 `scheduled_jobs` 删除,避免重复 |
| `durable` | 定义跨重启保留;**不等于**「进程关了也跑」 |

### 2. cron_matches: 标准 cron 语义 + DOM/DOW OR

```python
def cron_matches(cron_expr, dt):
    # 分钟、小时、月: 必须全部匹配
    if not (m and h and month_ok):
        return False
    # 日(DOM) 与 星期(DOW): 两者都被约束时,任一匹配即可(OR)
    if dom_unconstrained and dow_unconstrained:
        return True
    ...
    return dom_ok or dow_ok   # 两者都约束 → OR
```

这是 Unix cron 50 年来的标准语义,不是教学简化。架构师要记:**DOM 和 DOW 不是 AND**。

### 3. minute_marker: 防重复触发,又不漏第二天

```python
minute_marker = now.strftime("%Y-%m-%d %H:%M")   # 带日期
if _last_fired.get(job.id) != minute_marker:
    cron_queue.append(job)
    _last_fired[job.id] = minute_marker
```

| 设计 | 为何 |
|---|---|
| 带 `%Y-%m-%d` | 纯 `"HH:MM"` 会在第二天同一分钟被误判为「已触发」而跳过 |
| 同一分钟内只 fire 一次 | 调度线程 1s 轮询,同一分钟会命中 60 次,需去重 |
| `_last_fired` 内存 dict | 教学够用;生产 CC 有更完整的 last-run 追踪 |

### 4. 调度线程: 独立于 agent_loop 生存

```python
def cron_scheduler_loop():
    while True:
        time.sleep(1)
        with cron_lock:
            for job in list(scheduled_jobs.values()):
                try:
                    if cron_matches(...): ...
                except Exception as e:
                    print(f"[cron error] {job.id}: {e}")  # 单 job 不杀线程
```

| 设计 | 架构含义 |
|---|---|
| daemon 线程 | 主进程退出调度跟着停 |
| 与 agent_loop 无关 | 用户在睡觉、Agent 在跑长命令,闹钟照样响(入队) |
| per-job try/except | 坏 cron / 坏数据不能拖垮整个调度器 |
| `list(scheduled_jobs.values())` | 迭代时可能 pop 一次性 job,拷贝防并发修改 |

### 5. Queue Processor + agent_lock: 交付与互斥

```python
def queue_processor_loop():
    while True:
        time.sleep(0.2)
        if not has_cron_queue():
            continue
        if not agent_lock.acquire(blocking=False):  # Agent 忙 → 等下轮
            continue
        try:
            if has_cron_queue():                      # 双重检查
                run_agent_turn_locked()               # user_query=None
        finally:
            agent_lock.release()
```

| 角色 | 职责边界 |
|---|---|
| Scheduler | 只看钟,不管 Agent 在不在 |
| Queue Processor | 只看队列 + Agent 是否空闲,不看 cron |
| agent_loop | 只消费队列,不看钟 |
| `agent_lock` | 用户输入 turn 与 cron 交付 turn 互斥,避免并发改 `session_history` |

**手动输入路径**(`__main__`)同样 `agent_lock.acquire(blocking=True)` → 与 queue processor 共享同一把锁。

### 6. validate_cron: 注册时拦截,启动时跳过

```python
def schedule_job(cron, prompt, ...):
    err = validate_cron(cron)
    if err:
        return err          # 返回错误字符串,不注册

def load_durable_jobs():
    err = validate_cron(job.cron)
    if err:
        print(f"skipping invalid job ...")
        continue            # 坏 job 不杀启动
```

**防御性设计**:调度器是长期运行的基础设施,一个非法表达式不应 crash 整个进程。

### 7. Durable 的边界(重要前提)

```
Durable = 任务定义写磁盘,重启后 load_durable_jobs 恢复
≠ 进程关闭后仍定时执行
```

要「应用关了也跑」→ 系统 crontab / systemd timer 拉起进程。本章 durable 解决的是:**Agent 重启不丢已注册的 cron 定义**。

**实现细节（不必精读,按需跳源码）:**
- 三工具:`schedule_cron` / `list_crons` / `cancel_cron`（`s14_cron_scheduler/code.py:567`）
- s12 任务系统 + s13 后台执行完整保留
- 启动顺序:`load_durable_jobs()` → `cron_scheduler_loop` 线程 → `queue_processor_loop` 线程（`main` 里）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| s13 一切靠用户推 | 独立调度线程 + cron 表达式 | 「每天早上 9 点跑测试」不该需要人每天说一遍 |
| 调度与执行耦合会怎样 | 四层:Scheduler → Queue → Processor → Consumer | 各层单一职责;改轮询频率不影响 Agent 逻辑 |
| Agent 忙时 cron 到了怎么办 | 先入 `cron_queue`,Processor 等 `agent_lock` | 队列缓冲;不丢触发,不并发两个 turn |
| 1s 轮询同一分钟重复 fire | `_last_fired` + date-aware minute_marker | 简单去重,比 event-driven timer 易教 |
| 坏 cron 表达式 | `validate_cron` 注册拦截 + 加载跳过 | 基础设施要容错,单点失败隔离 |
| 一次性提醒 | `recurring=False`,触发后 pop | 语义清晰,不残留垃圾 job |
| 重启丢任务 | durable → `.scheduled_tasks.json` | 定义持久化;调度器进程内重建 |
| cron 触发 vs 用户输入 | 同一 `agent_loop`,`[Scheduled]` 前缀 | 统一消费路径;模型能区分来源 |

---

## 🧩 通用工程类比

| s14 概念 | 工程界的等价物 |
|---|---|
| cron_scheduler_loop | OS timer / Quartz / node-cron 轮询 |
| cron_queue | 消息队列 / 待办 inbox / 事件缓冲 |
| queue_processor_loop | worker 从队列取活,资源空闲才跑 |
| agent_lock | 单线程 executor / 分布式锁 / 互斥量 |
| minute_marker 去重 | idempotency key / 幂等消费 |
| validate_cron | schema 校验 / 启动 health check |
| durable JSON | 配置持久化 / etcd 快照(简化版) |
| `[Scheduled] prompt` | 系统事件注入 / webhook payload |

**手动 vs 定时(s13 → s14):**

| | s13 手动 | s14 定时 |
|---|---|---|
| 触发者 | 用户 stdin | 调度 daemon 线程 |
| 时机 | 随时 | cron 五段式 |
| Agent 空闲交付 | 不适用 | queue processor + agent_lock |
| 持久性 | — | durable 跨重启(定义,非进程) |

**与 s13 后台线程对比:**

| | s13 background | s14 cron |
|---|---|---|
| 线程目的 | 跑慢 bash,不阻塞 loop | 看钟入队 + 空闲时交付 |
| 与 agent_loop 关系 | loop 内发起,轮询收集 | loop 外独立,queue 注入 |
| 队列 | background_results | cron_queue |

---

## 🎤 一段话讲清这一章

> 「s14 解决 Agent 只能等人推、没法按时间表自动干活的问题。核心是四层解耦:daemon 调度线程每秒看钟,匹配 cron 就把 CronJob 推进 cron_queue;queue processor 每 0.2s 看队列,Agent 空闲(agent_lock 非阻塞拿到锁)就自动跑一轮 agent_loop;agent_loop 开头 consume_cron_queue,把 prompt 包成 `[Scheduled] ...` 注入 messages,后面和手动输入走同一条路。防重复靠带日期的 minute_marker;防崩溃靠 validate_cron 和 per-job try/except;durable 把定义写到 .scheduled_tasks.json 重启可恢复——但调度器随进程生死,不是系统 crontab。相对 s13:多了时间维度的生产者,执行层(s12 任务 + s13 后台)不变。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:时间触发的生产者与执行消费者必须解耦——调度只入队,交付看空闲,消费只读队列;各层不越界。
- **记忆锚点**:四层 Scheduler → Queue → Processor → Consumer。`agent_lock` 互斥手动与定时。Durable 存定义不存进程。DOM/DOW 是 OR。
