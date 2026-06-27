# s01 · Agent Loop —— 章节教程

> 本教程讲清一件事：**一个能干活的 AI Agent，核心只是一个 `while` 循环。** 这是整个项目的地基，后面所有章节都在这个循环周围叠加机制，循环骨架本身始终不变。

---

## 🌳 主干一句话

**AI Agent 的本质 = 一个 `while` 循环**：把对话历史喂给模型 → 模型决定「调用工具」还是「停止」→ 要工具就执行，并把结果回灌进历史 → 再循环 → 模型说停就停。

```python
def agent_loop(messages):
    while True:
        response = LLM(messages, tools)          # 1. 模型决策
        messages.append(assistant_turn)          # 2. 记录决策
        if not wants_tool(response):              # 3. 模型说停 → 退出
            return
        results = execute_tools(response)         # 4. 执行副作用
        messages.append(tool_results)             # 5. 回灌，进入下一轮
```

---

## 🔬 核心代码精读（架构决策级，逐行看「为什么」）

整章只有 `agent_loop` 这 20 行是骨架，必须逐行读懂。其余代码是实现细节，本节末尾用行号引用一笔带过。

```python
def agent_loop(messages: list):
    while True:                                          # ① 一帧 = 一轮「决策 → 执行」，循环直到模型不再要工具
        response = client.messages.create(              # ② 模型只决策：基于完整历史 + 可用工具，产出下一步
            model=MODEL, system=SYSTEM, messages=messages,
            tools=TOOLS, max_tokens=8000,
        )
        messages.append(                                # ③ 把模型这轮的产出追加进唯一状态源（无隐藏状态）
            {"role": "assistant", "content": response.content}
        )
        if response.stop_reason != "tool_use":          # ④ 控制反转开关：模型说「不要工具了」就交还控制权
            return
        results = []
        for block in response.content:                  # ⑤ 一轮可能要求调用多个工具，逐个取出
            if block.type == "tool_use":
                output = run_bash(block.input["command"])   # ⑥ 受控副作用层：代码忠实执行模型的决策
                results.append({
                    "type": "tool_result",              # ⑦ 结果包成 tool_result，并用 tool_use_id 与请求配对
                    "tool_use_id": block.id,
                    "content": output,
                })
        messages.append({"role": "user", "content": results})  # ⑧ 回灌：工具结果作为下一轮的输入，循环继续
```

**逐行要点：**

| 行 | 在做什么 | 架构含义（为什么这么写） |
|---|---|---|
| ① `while True` | 无限循环 | agent 干几步不由代码定，由模型在循环里自己决定；唯一出口是 ④ |
| ② `messages.create` | 调模型 | 决策与执行**分离**——这一步只产出「想做什么」，绝不碰真实世界 |
| ③ append assistant | 记录决策 | 状态自增长，模型下一轮能看到自己上一轮说过什么 |
| ④ `stop_reason` 判断 | 退出条件 | **全章灵魂**：控制反转。不要工具 = 任务完成或要交回用户，统一 return |
| ⑤ `for block` | 遍历工具调用 | 一轮允许多个工具调用（为 s02 多工具、并发埋下结构） |
| ⑥ `run_bash(...)` | 真正执行 | 受控副作用层。s02 会把这行换成 `TOOL_HANDLERS[name](...)`，循环其余不动 |
| ⑦ `tool_use_id` 配对 | 绑定请求与结果 | 模型靠 id 知道「哪条结果对应哪次调用」，多工具时不可省 |
| ⑧ append `role:"user"` | 回灌 | 结果伪装成用户消息喂回去，驱动下一帧。这是循环转起来的齿轮 |

**实现细节（不必精读，按需跳源码）：**
- `run_bash()`：命令执行 + 危险命令黑名单 + 超时（`s01_agent_loop/code.py:69`）
- `TOOLS`：bash 工具的 schema 声明，给模型看（`s01_agent_loop/code.py:57`）
- `__main__` REPL：读取输入、调用 `agent_loop`、打印最终文本（`s01_agent_loop/code.py:117`）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 谁决定 agent 干几步、何时停？ | `if response.stop_reason != "tool_use": return` | **控制反转**：把控制权交给模型而非代码。Agency（智能）来自模型训练，代码若写死步数/关键词，就阉割了模型按情况自主决策的能力 |
| agent 的「记忆」放在哪？ | 单一 `messages: list`，每轮 append | **单一状态源、无隐藏状态**。整个 agent 的状态可被完整序列化、快照、恢复——这是后续「持久化 / 压缩 / 子 agent 隔离」能成立的前提 |
| 工具执行结果怎么让模型看到？ | 包装成消息 append 回 `messages`，下一轮再喂入 | 「回灌」是驱动循环的齿轮。模型本轮的输出 + 工具结果都进同一个历史，下一轮模型基于完整上下文继续推理 |
| 正常完成 vs 模型卡住，要不要分别处理？ | **不区分**，统一走 `return` | 刻意「少管」：harness 不揣测模型为何停，只要它不再要工具，就把控制权还给用户。少即是多，降低 harness 的耦合 |

---

## 🧩 通用工程类比（帮助理解，不限某一端）

这个循环不是新发明，它是多个成熟工程范式的共同形态：

| Agent Loop 概念 | 工程界的等价物 |
|---|---|
| `while True` 主循环 | 操作系统的事件循环 / 游戏引擎的主循环（game loop）/ REPL 的 read-eval-print |
| `messages[]` 单一状态 | 状态机的当前状态 / 前端单一状态源（store）/ 后端请求上下文（context） |
| `LLM(messages, tools)` | 一次纯函数式的「输入状态 → 输出下一步动作」，类似 reducer：`(state, input) -> action` |
| `stop_reason` 退出判断 | 声明式调度的终止条件——控制权在运行时，而非调用方手写流程 |
| 工具执行 | 受控的副作用层（I/O、系统调用、外部 API），与「决策层」分离 |
| 结果回灌 | 反馈控制系统（control loop）：把执行结果作为下一轮的观测输入（sense → plan → act → sense） |

**最关键的一个对比——命令式 vs 声明式：**
- 「代码写死步数/分支」= **命令式**：调用方逐步编排流程，掌控每一步。
- 「`stop_reason` 由模型决定」= **声明式 / 控制反转**：调用方只提供能力（工具）与状态，运行时（模型）决定如何推进与何时终止。这与「框架 vs 库」「依赖注入 vs 手动 new」是同一种思想。

---

## 🔌 协议差异：同一个循环的两种落地

同一套循环可以接在不同模型供应商的协议上，**骨架不变，只有协议细节不同**：

| 环节 | Anthropic 风格 | OpenAI 兼容风格 | 性质 |
|---|---|---|---|
| 调用入口 | `messages.create(...)` | `chat.completions.create(...)` | 实现细节 |
| system 提示词 | 独立的 `system=` 参数 | 作为 `messages[0]` 注入 | 协议细节 |
| 是否要工具 | `stop_reason != "tool_use"` | `message.tool_calls` 是否为空 | **逻辑等价，骨架不变** |
| 结果回灌身份 | `role: "user"`（伪装成用户反馈） | `role: "tool"`（显式工具角色，需 `tool_call_id` 配对） | 协议细节 |

**衍生结论**：表达力更强的协议（如 `role:"tool"` + 强制 `tool_call_id` 配对）通常约束更硬、容错更差——这是「表达力 vs 简洁性」的经典权衡，在 API 设计、类型系统、schema 校验中反复出现。

---

## 🎤 一段话讲清这一章

> 「AI Agent 听起来玄，拆开就是一个 while 循环：把历史对话发给模型，模型要么回话、要么要求调用工具。要工具，代码就执行、把结果塞回历史，继续循环；模型说不用了就停。**关键在于「停不停」是模型说了算，不是代码写死的——这叫控制反转，因为智能来自模型训练，不来自外层代码。** 正因如此，换个模型供应商、换个工具、换个协议格式，这个循环骨架一行都不用改，变的全是实现细节。一句话：**循环属于 agent，机制属于 harness。**」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**：换模型、换工具、换协议，循环不变；变的永远是实现细节。骨架恒为 **感知 → 决策 → 执行 → 回灌**。
- **记忆锚点**：`stop_reason` 是控制反转的开关。**循环属于 agent，机制属于 harness。**
