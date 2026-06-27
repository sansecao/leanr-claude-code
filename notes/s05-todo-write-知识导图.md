# s05 · TodoWrite —— 章节教程

> 本教程讲清一件事：**给 agent 加一个「只能写计划、不能干活」的工具，为什么能显著提升复杂任务的完成率。** 答案不在执行，而在上下文——计划被写进对话历史，每一轮重新喂给模型，成为持续引导它的「方向盘」。格言：没有计划的 agent 走哪算哪。

---

## 🌳 主干一句话

新增一个 `todo_write` 工具，它不读文件、不跑命令、不改变世界，只把任务清单写进内存并回显；再配一个 nag 机制，模型连续若干轮不更新计划就自动注入提醒。计划进入 messages 历史后，反复喂给模型，对抗它在长任务中的目标漂移。

```python
# 一个「副作用仅限 agent 自己脑子」的工具
def run_todo_write(todos):
    CURRENT_TODOS = validate(todos)   # 只校验 + 存 + 回显
    return f"Updated {len(todos)} tasks"
```

---

## 🔬 核心代码精读（架构决策级，逐行看「为什么」）

### 1. 新增工具：零循环改动（再证 s02 扩展点）

```python
TOOLS += [todo_write 的 schema]                 # 给模型看的菜单
TOOL_HANDLERS["todo_write"] = run_todo_write    # 给代码看的查表
# agent_loop 一行没动 —— 新工具自动通过 dispatch map 分发
```

加一个工具 = 加一条 schema + 一个 handler。这正是 s02 dispatch map 的红利在持续兑现。

### 2. 一个「纯状态」的工具

```python
def run_todo_write(todos: list) -> str:
    global CURRENT_TODOS
    todos, error = _normalize_todos(todos)   # ① 严格校验：必须含 content/status，status 限三种枚举
    if error:
        return error                          # ② 校验失败把错误回灌，让模型自己改正
    CURRENT_TODOS = todos                      # ③ 唯一的副作用：覆盖内存里的当前计划
    # ④ 回显成带 ✓/▸/空 图标的清单（人看 + 进入工具结果回灌给模型）
    return f"Updated {len(CURRENT_TODOS)} tasks"
```

| 行 | 在做什么 | 架构含义 |
|---|---|---|
| ① 校验枚举 | 限定 status ∈ {pending, in_progress, completed} | 状态机的合法状态集合，杜绝模型乱填 |
| ② 错误回灌 | 校验失败返回错误字符串 | 工具即「带校验的状态写入接口」，错误也是给模型的反馈 |
| ③ 覆盖 CURRENT_TODOS | 唯一副作用，且只在 agent 内部 | 这是「外部化记忆」的写操作，不触碰真实世界 |
| ④ 回显清单 | 结果进 messages 历史 | 关键：计划被反复喂回模型，形成自我条件化 |

### 3. Nag 提醒：对抗目标漂移的强制函数

```python
rounds_since_todo = 0

def agent_loop(messages):
    while True:
        if rounds_since_todo >= 3 and messages:                  # ① 连续 3 轮没更新计划
            messages.append({"role": "user",
                             "content": "<reminder>Update your todos.</reminder>"})  # ② 注入提醒
            rounds_since_todo = 0
        ...
        rounds_since_todo += 1                                    # ③ 每有工具调用就 +1
        for tool_call in ...:
            ...
            if tool_name == "todo_write":
                rounds_since_todo = 0                             # ④ 调用 todo_write 即清零
```

逻辑闭环：执行推进计数（③）→ 久未规划触发提醒（①②）→ 一旦规划即清零（④）。提醒用 `role:"user"` 注入——延续「把系统信号伪装成用户消息」的老套路（s01 回灌、s03 拒绝、s04 拦截原因同源）。

**实现细节（不必精读，按需跳源码）：**
- `_normalize_todos` 兼容 JSON 字符串 / Python 字面量 / list 三种输入（`s05_todo_write/code.py:128`）
- SYSTEM 提示词加了「多步任务先用 todo_write 规划」的引导（`s05_todo_write/code.py:57`）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 一个不干活的工具凭什么有用？ | 计划写进 messages，每轮重新喂回模型 | 自我条件化 / 外部化记忆：无法直接控制模型「想法」，但能控制喂它的上下文。写下的计划成为后续每步的方向盘 |
| 为什么要「先规划再执行」？ | SYSTEM 引导 + todo_write 工具 | 强制分解大任务，类似 chain-of-thought：先拆解后动手，推理质量更高 |
| 模型自己不会记得更新计划吗？ | nag：3 轮未更新就注入提醒 | 对抗目标漂移 / lost-in-the-middle：长对话里原始目标被工具输出淹没。提醒是强制函数，把规划顶回最新位置 |
| 状态用什么表示进度？ | status 枚举 + in_progress 标记 | 把「现在做到第几步」显式化，防止模型重复劳动或跳步——本质是一个任务状态机 |
| nag 为什么没做成 hook？ | 教学期硬编码在循环里 | 现有 hook 系统缺「PreLLM/每轮开头」事件，且 hook 无法改 messages、不带跨轮状态。要改成 hook 须先扩展框架 |

---

## 🧩 通用工程类比

| s05 概念 | 工程界的等价物 |
|---|---|
| todo_write（纯状态工具） | 写入共享状态 / 更新看板（Kanban）/ 维护 TODO 注释、issue tracker |
| 计划进历史反复喂回 | 自我条件化 / 外部化记忆 / 上下文工程（context engineering） |
| status 三态枚举 | 有限状态机的合法状态集合 |
| nag 提醒 | 强制函数（forcing function）/ 心跳提醒 / 看门狗（watchdog）/ 定期 stand-up review |
| 目标漂移 | 长上下文的注意力衰减 / lost-in-the-middle / 缓存逐出 |
| 改 nag 为 hook 需先加事件 | 框架扩展点不足时先补扩展点，再迁移功能（开闭原则的前置条件） |

**最关键的对比——执行型工具 vs 认知型工具：**
- bash/read/write 等是**执行型**工具：改变外部世界。
- todo_write 是**认知型**工具：只改变 agent 自己的上下文/状态。两者都通过同一个 dispatch map 接入，但作用层次不同——一个给 agent「手」，一个给 agent「自我约束的脑」。

---

## 🎤 一段话讲清这一章

> 「s05 加了个很反直觉的工具 todo_write——它什么实事都不干，不读文件不跑命令，只把任务清单存进内存再回显一遍。但它能明显提升复杂任务的完成率，原因不在执行而在上下文：这份计划会进对话历史，而历史每一轮都重新喂给模型，等于模型在『读着自己写的计划』继续往下做，这叫自我条件化或外部化记忆，是上下文工程的核心招式。配套还有个 nag 机制：模型连续几轮不更新计划，循环就自动注入一条提醒，对抗它在长任务里的目标漂移。从架构看，执行型工具给 agent 一双手，todo_write 这种认知型工具给 agent 一个自我约束的脑，两者走的是同一个 dispatch map。值得注意的是 nag 现在硬编码在循环里而没做成 hook——因为现有 hook 系统缺一个『每轮 LLM 调用前』的事件，而且 hook 还改不了 messages、不带跨轮状态；想把它优雅地挂上去，得先扩展框架本身。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**：你控制不了模型的「想法」，但能控制喂给它的上下文——让它把计划写进上下文，就给后续每一步装了方向盘。
- **记忆锚点**：todo_write = 不干活的认知型工具（写进历史、反复喂回 = 自我条件化）。nag = 对抗目标漂移的强制函数。想把硬编码逻辑挂上扩展点却挂不上 → 先补扩展点。
