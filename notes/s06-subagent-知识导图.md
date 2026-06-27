# s06 · Subagent —— 章节教程

> 本教程讲清一件事：**大任务为什么要派生子 agent,且子 agent 必须用全新的 `messages[]`,最后只把摘要带回来。** 它和 s05 形成一正一反:s05 往上下文里加有用信息(计划),s06 把噪声挡在上下文外(中间过程)。格言:大任务拆小,每个小任务干净的上下文。

---

## 🌳 主干一句话

父 agent 通过 `task` 工具调用 `spawn_subagent(description)`,子 agent 从**只含任务描述**的 fresh `messages[]` 起步,在内部跑完整的 agent loop,干完后**只 return 最后一段文本摘要**——中间所有工具调用、试错、文件内容全部丢弃,不污染父 agent 的上下文。

```python
def spawn_subagent(description: str) -> str:
    messages = [{"role": "user", "content": description}]  # fresh, 无父历史
    for _ in range(30):                                      # 安全阀:最多 30 轮
        response = LLM(messages, SUB_TOOLS)                  # 嵌套的 s01 循环
        if not wants_tool(response): break
        execute_tools(...)
    return extract_text(messages[-1])                        # 只带摘要, history 丢弃
```

---

## 🔬 核心代码精读（架构决策级，逐行看「为什么」）

### 1. 主循环零改动:task 只是又一个工具

```python
TOOLS.append({"name": "task", "description": "Launch a subagent...", ...})
TOOL_HANDLERS["task"] = spawn_subagent
# agent_loop 一行没动 —— task 通过 dispatch map 自动分发
```

新增子 agent 能力 = 加一个 handler 函数 + 注册到查表。再次印证 s02 扩展点:s06 的「派生子 agent」对主循环来说,和「调 bash」没有本质区别。

### 2. 子 agent = 嵌套的完整 agent loop

```python
def spawn_subagent(description: str) -> str:
    messages = [{"role": "user", "content": description}]   # ① fresh context
    for _ in range(30):                                      # ② 硬上限,防死循环
        response = client.messages.create(
            model=MODEL, system=SUB_SYSTEM,                 # ③ 独立 system prompt
            messages=messages, tools=SUB_TOOLS, ...           # ④ 独立工具集(无 task)
        )
        messages.append(assistant_turn)
        if response.stop_reason != "tool_use":
            break
        for block in tool_use_blocks:
            blocked = trigger_hooks("PreToolUse", block)     # ⑤ 权限 hook 仍然生效
            ...
            output = SUB_HANDLERS[block.name](**block.input)
            trigger_hooks("PostToolUse", block, output)
            results.append(tool_result)
        messages.append({"role": "user", "content": results})
    return extract_text(messages[-1]["content"])             # ⑥ 只 return 摘要
```

| 行 | 在做什么 | 架构含义 |
|---|---|---|
| ① fresh messages | 子 agent 看不到父历史 | **上下文隔离**:子任务在干净工作台执行,不被父 agent 主线/噪声干扰 |
| ② max 30 turns | 硬上限强制退出 | 模型有自由(s01 控制反转),harness 必须有兜底——单个子 agent 不能无限消耗 |
| ③ SUB_SYSTEM | 独立 system prompt | 「完成子任务、返回简洁摘要、不要再派生」——角色与父 agent 不同 |
| ④ SUB_TOOLS 无 task | 工具白名单不含 task | **禁止递归**:子 agent 不能再派子 agent,防无限嵌套/token 爆炸 |
| ⑤ hooks 仍生效 | PreToolUse/PostToolUse 照跑 | **隔离的是上下文,不是安全边界**——子 agent 不是法外之地 |
| ⑥ return 摘要 | 丢弃整个子 messages | **信息压缩**:用「结论」换「上下文卫生」,中间过程不回灌父 agent |

### 3. 三个刻意的设计约束

```python
SUB_TOOLS = [bash, read_file, write_file, edit_file, glob]  # 没有 task
SUB_HANDLERS = {bash, read, write, edit, glob}              # 没有 spawn_subagent
# NO "task" tool — prevent recursive spawning
```

| 约束 | 机制 | 防什么 |
|---|---|---|
| fresh messages | 子 agent 从 `[task]` 起步 | 上下文污染、注意力稀释、token 浪费 |
| summary only | 只 return 最后文本 | 中间试错/大文件内容回灌父 agent |
| 禁止递归 | SUB_TOOLS 无 task | 子派子派子…无限嵌套 |
| max 30 turns | for 循环硬上限 | 单个子 agent 工具调用死循环 |
| hooks 仍生效 | 子 loop 内 trigger_hooks | 安全边界不因隔离而放松 |

**实现细节（不必精读,按需跳源码）:**
- `extract_text()` 从 content blocks 提取纯文本,含 30 轮耗尽时的 fallback（`s06_subagent/code.py:205`）
- 父 agent SYSTEM 引导「复杂子问题用 task 工具」（`s06_subagent/code.py:52`）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 子任务中间过程会污染父上下文吗？ | fresh `messages[]` + summary only | 子 agent 的 20 轮工具调用、报错、大文件内容是「过程噪声」,父 agent 只需「结论」。传过程 = 上下文膨胀 + 注意力稀释 |
| 为什么不把父历史传给子 agent？ | 子 agent 只看 task description | 父历史与当前子任务无关,占 token 且分散注意力。隔离 = 给子任务一块干净工作台 |
| 摘要 vs 全量 history 怎么选？ | 默认只传摘要 | **信息压缩**的权衡:摘要损失细节但保卫生;全量有细节但 token 爆炸。生产补救:结构化摘要或按需追问,而非默认回灌全量 |
| 子 agent 能再派子 agent 吗？ | SUB_TOOLS 无 task,硬编码 max_depth=1 | 防无限递归/成本失控。若要多层需 depth 参数 + 总预算 + 随深度缩权限,单 depth 不够 |
| 子 agent 还受权限约束吗？ | 子 loop 内仍跑 PreToolUse hooks | 隔离上下文 ≠ 放松安全。横切关注点(权限/日志)在所有 agent 实例上统一生效 |
| 子 agent 死循环怎么办？ | max 30 turns + extract_text fallback | 控制反转(模型决定停)需 harness 兜底(硬上限强制停)——s01 与 s06 的互补 |

---

## 🧩 通用工程类比

| s06 概念 | 工程界的等价物 |
|---|---|
| spawn_subagent | 子进程 fork + exec / 微服务拆调用 / MapReduce 的 map 阶段 |
| fresh messages[] | 进程隔离的独立地址空间 / 沙箱环境 / 无共享状态的 worker |
| summary only 返回 | RPC 只返回结果,不传内部日志 / 函数返回值 vs 全量 stack trace |
| 禁止递归 (无 task) | 递归深度限制 / 调用栈深度 guard / 禁止 fork bomb |
| max 30 turns | 超时 / watchdog / 资源配额 (quota) |
| SUB_SYSTEM 独立 prompt | 不同角色/权限的 worker 配置 |
| hooks 在子 loop 生效 | 安全策略全局生效,不因进程隔离而豁免 |

**最关键的对比——s05 vs s06(上下文工程的两面):**

| | s05 TodoWrite | s06 Subagent |
|---|---|---|
| 策略 | **往上下文加**有用信息 | **把噪声挡在上下文外** |
| 手段 | 计划写进 messages,反复喂回 | 子 agent 用 fresh messages,只带摘要回来 |
| 对抗的问题 | 目标漂移(忘记计划) | 上下文污染(过程淹没主线) |
| 工具类型 | 认知型(改 agent 内部状态) | 调度型(派生另一个 agent 实例) |

**递归治理的多维控制(若将来要支持多层):**
- 深度上限(max_depth)
- 总调用预算(max subagents per session)
- 单实例轮数上限(max turns,已有)
- 工具白名单随深度变化(depth≥1 无 task)
- 派生本身需审批(task 走 PreToolUse)

---

## 🎤 一段话讲清这一章

> 「s06 解决的是复杂任务里的上下文污染:子任务往往要试很多次、读很多文件,这些中间过程如果全回灌给父 agent,会迅速占满上下文并分散注意力。s06 的做法是派生子 agent——父 agent 调 task 工具,背后 spawn 一个拥有 fresh messages[] 的子 agent,它只看到任务描述,在内部跑完整的 agent loop,干完后只 return 最后一段摘要,中间 20 轮工具调用全部丢弃。主循环一行没动,task 只是 dispatch map 里的又一个 handler。三个硬约束:fresh context(隔离)、summary only(压缩)、禁止递归(SUB_TOOLS 没有 task)。子 agent 仍走权限 hook,隔离的是上下文不是安全边界。这和 s05 形成一正一反:s05 往上下文加计划当方向盘,s06 把噪声挡在隔音间外——都在管理同一个稀缺资源:上下文窗口。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:跨 agent 边界传信息,默认传「结论」不传「过程」;子 agent 用 fresh context 隔离噪声,用 summary 压缩回灌。
- **记忆锚点**:fresh messages = 干净工作台。summary only = 信息压缩。无 task in SUB_TOOLS = 禁止递归。隔离上下文 ≠ 放松安全。
