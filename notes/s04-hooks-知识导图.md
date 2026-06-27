# s04 · Hooks —— 章节教程

> 本教程讲清一件事：**如何把扩展逻辑从主循环里搬出去，挂到一组生命周期事件上，让主循环永远保持干净。** 关键证据：s04 相比 s03 **功能没增加一点**——它只是把 s03 写在循环里的权限检查「搬家」到一个 hook 上，借此暴露 hook 系统的全部价值。格言：挂在循环上，不写进循环里。

---

## 🌳 主干一句话

主循环在几个固定时间点「广播」事件（UserPromptSubmit / PreToolUse / PostToolUse / Stop），任何扩展逻辑都注册成这些事件的回调；循环本身只剩「在某时间点触发事件」，不再知道权限、日志、格式化这些具体功能的存在。

```python
# s03:  if not check_permission(block): ...     # 循环直接调用具体功能
# s04:  if trigger_hooks("PreToolUse", block): ... # 循环只广播事件，谁订阅谁跑
```

---

## 🔬 核心代码精读（架构决策级，逐行看「为什么」）

### 1. 极简事件系统（全章灵魂，不到 10 行）

```python
HOOKS = {"UserPromptSubmit": [], "PreToolUse": [], "PostToolUse": [], "Stop": []}  # 事件 → 回调列表

def register_hook(event, callback):
    HOOKS[event].append(callback)                  # 订阅：往该事件的列表追加回调

def trigger_hooks(event, *args):
    for callback in HOOKS[event]:                  # ① 按注册顺序依次调用所有订阅者
        result = callback(*args)
        if result is not None:                     # ② 返回值即控制信号：非 None = 拦截
            return result                          #    短路：后面的 hook 不再执行
    return None
```

| 行 | 在做什么 | 架构含义 |
|---|---|---|
| `HOOKS = {...}` | 事件名 → 回调**列表** | 和 s02 dispatch map 同源，但 value 从「单个函数」升级为「函数列表」——支持 1:N |
| ① `for callback` | 依次跑同一事件的所有回调 | 同一时间点允许多个互不相关的关注点介入（权限+日志+指标） |
| ② `if result is not None: return` | 返回值当控制信号 | 一套机制兼容两种 hook：返回 None = 纯观察放行；返回非 None = 拦截并把原因回灌 |

### 2. 主循环：从「调用功能」变成「广播事件」

```python
def agent_loop(messages):
    while True:
        response = LLM(...)
        messages.append(assistant_turn)
        if response.stop_reason != "tool_use":
            force = trigger_hooks("Stop", messages)        # 退出前广播 Stop
            if force: ...; continue
            return
        for block in tool_use_blocks:
            blocked = trigger_hooks("PreToolUse", block)   # ① 执行前广播：权限/日志在此订阅
            if blocked:                                     # ② hook 返回非 None → 拦截，回灌原因
                results.append(tool_result(block.id, str(blocked))); continue
            output = TOOL_HANDLERS[block.name](**block.input)
            trigger_hooks("PostToolUse", block, output)    # ③ 执行后广播：大输出告警/格式化在此订阅
            results.append(tool_result(block.id, output))
        messages.append({"role": "user", "content": results})
```

主循环从此只认识「四个时间点」，不认识任何具体扩展。

### 3. 权限逻辑「搬家」：从循环内到 hook 上

```python
def permission_hook(block):              # s03 的 check_permission 逻辑，原样搬进来
    if block.name == "bash":
        for pattern in DENY_LIST: ...     # 命中 → return "Permission denied..."（拦截信号）
    ...
    return None                           # 放行

register_hook("PreToolUse", permission_hook)   # 注册：权限 = PreToolUse 的一个订阅者
register_hook("PreToolUse", log_hook)          # 同一事件再挂一个：日志
```

**四个生命周期事件 + 示例订阅者：**

| 事件 | 触发时机 | 示例 hook |
|---|---|---|
| `UserPromptSubmit` | 用户输入进入 LLM 前 | `context_inject_hook`（注入上下文/时间） |
| `PreToolUse` | 工具执行前 | `permission_hook`（可拦截）、`log_hook`（纯观察） |
| `PostToolUse` | 工具执行后 | `large_output_hook`（大输出告警） |
| `Stop` | 循环准备退出时 | `summary_hook`（统计本次工具调用次数） |

**实现细节（不必精读，按需跳源码）：**
- 各 hook 实现 `permission_hook / log_hook / large_output_hook / summary_hook`（`s04_hooks/code.py:176`）
- 注册集中在一处 `register_hook(...)`（`s04_hooks/code.py:225`）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 怎么加横切逻辑又不改循环？ | 主循环广播事件，扩展注册回调 | 把开闭原则从「工具层」提升到「生命周期层」：加权限/日志/格式化/审计都只是订阅事件，循环永远不变 |
| 循环要不要知道有哪些扩展？ | 不知道，只 `trigger_hooks(event)` | 控制反转 + 解耦：循环只负责「在对的时间点喊一嗓子」，谁响应是订阅方的事（观察者模式） |
| 为什么 hook 是列表（1:N），工具是单值（1:1）？ | `HOOKS[event]` 是列表 | 「做什么」是单选（工具互斥）；「在这一刻顺便做什么」是多选（多个独立关注点都想介入同一时刻） |
| 一套机制怎么兼容「观察」和「拦截」两种 hook？ | 返回值即控制信号：None=放行，非 None=拦截 | 用返回值区分意图，无需两套 API。拦截原因会被回灌给模型，模型可据此换路 |
| 多个 hook 的执行顺序谁定？ | 注册顺序 = 执行顺序，且首个非 None 短路 | 教学最小实现的软肋：顺序是隐式全局状态。生产级需显式优先级，或区分「纯观察（永远执行）vs 可拦截」 |

---

## 🧩 通用工程类比

| s04 概念 | 工程界的等价物 |
|---|---|
| HOOKS 事件注册表 | 发布-订阅 / 事件总线（EventEmitter）/ 观察者模式 |
| PreToolUse / PostToolUse | 拦截器（Interceptor）/ AOP 的 @Before @After / Express 中间件 / Axios 拦截器 |
| 生命周期事件 | React 组件生命周期 / Servlet Filter / Git hooks（pre-commit）/ Webpack/Vite 插件钩子 |
| 返回值拦截 + 短路 | 中间件链的 `next()` 与提前返回 / 责任链模式 |
| 注册顺序即执行顺序的软肋 | 中间件顺序敏感、插件优先级问题（需显式 priority/phase） |

**最关键的对比——主动调用 vs 被动广播：**
- s03：循环**主动**调用 `check_permission`——循环必须知道有「权限」这件事。
- s04：循环**广播** `PreToolUse`——循环不知道有谁在听。耦合方向反转，扩展性从「改循环」降为「加订阅」。

---

## 🎤 一段话讲清这一章

> 「s04 有意思的地方是它功能上没加任何东西，只把 s03 写在循环里的权限检查搬到了一个 hook 上。借这次搬家它展示了一个事件系统：主循环在四个固定时间点广播事件——用户输入前、工具执行前、工具执行后、循环退出前——任何扩展逻辑（权限、日志、格式化、审计）都注册成这些事件的回调。于是主循环只剩『在对的时间点喊一嗓子』，再也不认识任何具体功能，这就是观察者模式/事件驱动，把开闭原则从工具层提升到了生命周期层。一个巧妙点是用返回值当控制信号：hook 返回 None 就是纯观察放行，返回非 None 就是拦截并把原因回灌给模型，一套机制兼容两类钩子。它的软肋也很经典：同一事件多个 hook 靠注册顺序执行且首个拦截就短路，顺序成了隐式全局状态——生产级要用显式优先级来治理。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**：扩展逻辑挂在循环上、不写进循环里。循环只广播生命周期事件，功能靠订阅——开闭原则从「工具层」升到「生命周期层」。
- **记忆锚点**：HOOKS = 事件→回调列表（1:N）。返回值即控制信号（None 放行 / 非 None 拦截 + 短路）。顺序是隐式全局状态，是 hook 系统的天生软肋。
