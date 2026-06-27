# s13 · Background Tasks —— 章节教程

> 本教程讲清一件事:**慢操作不能阻塞 agent 主循环——扔到后台线程跑,立刻回占位,完成后用通知注入结果,agent 继续干别的。** 就像洗衣机:按下启动就去做饭,好了再「滴滴」提醒你。格言:慢操作丢后台,agent 继续处理。

---

## 🌳 主干一句话

在工具执行层分叉:**快操作同步执行**;**慢操作** `start_background_task` 丢进 daemon 线程,立刻回 `[Background task bg_XXXX started]` 占位;每轮工具结束后 `collect_background_results`,把完成的 `<task_notification>` 注入 user 消息。判断走后台:模型显式 `run_in_background=true` 优先,关键词启发式兜底。

```python
if should_run_background(name, input):
    bg_id = start_background_task(block)
    results.append(tool_result(block.id, f"[Background {bg_id} started]..."))
else:
    results.append(tool_result(block.id, execute_tool(block)))

bg_notifications = collect_background_results()   # 本轮已完成的
messages.append({"role": "user", "content": results + notifications})
```

---

## 🔬 核心代码精读（架构决策级,逐行看「为什么」）

### 1. 是否走后台:显式优先,启发式兜底

```python
def should_run_background(tool_name, tool_input):
    if tool_input.get("run_in_background"):    # ① 模型显式请求(主路径)
        return True
    return is_slow_operation(tool_name, tool_input)  # ② 关键词兜底

def is_slow_operation(tool_name, tool_input):
    slow_keywords = ["install", "build", "test", "deploy", "pip install", ...]
    return tool_name == "bash" and any(kw in cmd for kw in slow_keywords)
```

| 策略 | 架构含义 |
|---|---|
| ① 显式参数 | 控制反转:模型决定哪些命令后台跑,harness 执行 |
| ② 启发式 | 教学兜底;生产 CC 主要靠 schema 里的 `run_in_background: boolean` |

### 2. start_background_task:线程 + 生命周期追踪

```python
background_tasks: dict = {}    # bg_id → {tool_use_id, command, status}
background_results: dict = {}  # bg_id → output
background_lock = threading.Lock()

def start_background_task(block) -> str:
    bg_id = f"bg_{counter:04d}"
    def worker():
        result = execute_tool(block)
        with background_lock:
            background_tasks[bg_id]["status"] = "completed"
            background_results[bg_id] = result
    thread = threading.Thread(target=worker, daemon=True)
    thread.start()
    return bg_id
```

| 设计 | 架构含义 |
|---|---|
| daemon 线程 | 主进程退出时线程跟着退,不挂死 |
| Lock | 多线程写 `background_tasks/results`,需互斥 |
| 返回 bg_id | 占位 tool_result 可引用,模型知道「哪个后台任务」 |
| 内存 dict | 教学简化;生产 CC 输出落文件,支持 stop/read 等完整生命周期 |

### 3. 占位 vs 通知:两个不同的「回灌」时刻

**立刻(同步路径上):**

```python
results.append({"type": "tool_result", "tool_use_id": block.id,
                "content": f"[Background task {bg_id} started] ..."})
```

满足 API 契约:**一个 tool_use 对应一个 tool_result**,但内容是「已启动」占位,不是最终结果。

**稍后(异步完成时):**

```python
def collect_background_results():
    # 收集 status==completed 的 bg_id
    notifications.append(
        f"<task_notification>\n"
        f"  <task_id>{bg_id}</task_id>\n"
        f"  <status>completed</status>\n"
        f"  <summary>{output[:200]}</summary>\n"
        f"</task_notification>")
```

**不复用 tool_use_id**——后台完成是独立事件,用 `<task_notification>` 文本块注入,而非第二个 tool_result。这是 Messages API 配对语义的刻意设计。

### 4. 循环集成

```python
for block in tool_use_blocks:
    if should_run_background(...):
        start_background_task(block) → 占位 tool_result
    else:
        execute_tool(block) → 完整 tool_result

user_content = results + collect_background_results()  # 同一条 user 消息
messages.append({"role": "user", "content": user_content})
```

教学版在**每轮工具循环末尾**轮询已完成后台任务;生产 CC 用通知队列,后台完成可跨 turn 推送。

**实现细节（不必精读,按需跳源码）:**
- bash schema 新增 `run_in_background`（`s13_background_tasks/code.py:256`）
- s12 任务系统完整保留（`s13_background_tasks/code.py:47`）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| pip install 10 分钟 agent 空转 | 后台线程 + 占位 | LLM 按 token 计费,干等=浪费;agent 应继续推理/调其他工具 |
| 怎么知道该后台跑 | run_in_background 显式 + 启发式 | 模型最懂命令耗时;harness 提供参数,不替模型猜(启发式仅兜底) |
| tool_use 还没结果怎么办 | 立刻回占位 tool_result | API 要求配对;占位告知「已启动,稍后通知」 |
| 真正结果怎么给模型 | task_notification 独立注入 | 完成是**新事件**,不能复用 tool_use_id 再塞 tool_result |
| 线程安全 | Lock + 双 dict | worker 写结果,主循环读/收集,需互斥 |
| 与 s12 任务系统关系 | 独立层,可组合 | s12 管「做什么任务」;s13 管「慢命令怎么执行」 |

---

## 🧩 通用工程类比

| s13 概念 | 工程界的等价物 |
|---|---|
| 后台线程 | async/await / job queue / 线程池 submit |
| 占位 tool_result | HTTP 202 Accepted / 异步任务 ID |
| task_notification | webhook callback / push notification / 事件总线 |
| daemon thread | 守护进程,随主程序生命周期 |
| should_run_background | 显式 async flag + 超时/heuristic 兜底 |
| collect 每轮轮询 | 短 polling;生产用 event-driven 队列 |

**同步 vs 后台(s12 → s13):**

| | s12 同步 | s13 后台 |
|---|---|---|
| 慢命令 | agent 阻塞等待 | 线程执行,agent 继续 |
| 结果时机 | 同一轮 tool_result | 占位 + 后续 notification |
| 适用 | read/write/快 bash | install/build/test 等分钟级 |

---

## 🎤 一段话讲清这一章

> 「s13 解决 agent 跑 npm install 这类慢命令时干等 10 分钟的问题。做法是把慢操作丢进 daemon 后台线程,主循环立刻回一条占位 tool_result 告诉模型『bg_0001 已启动』;模型可以接着读文件、做别的。后台跑完后,collect_background_results 把结果包成 task_notification 注入下一轮 user 消息——注意这不是第二个 tool_result,而是独立通知,因为 API 要求一个 tool_use 只配一个 tool_result。是否走后台:模型通过 bash 的 run_in_background 显式决定,教学版还有 install/build 等关键词启发式兜底。线程安全靠 Lock 和两个 dict 追踪生命周期。工具和任务系统数量不变,变的是执行策略:快同步、慢异步。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:阻塞主循环的操作必须异步化;立刻满足 API 配对(占位),真正结果用独立通知通道回灌。
- **记忆锚点**:占位 tool_result + task_notification 两阶段。run_in_background 显式优先。一个 tool_use 只一个 tool_result,完成通知不复用 id。
