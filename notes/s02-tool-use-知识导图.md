# s02 · Tool Use —— 章节教程

> 本教程讲清一件事：**如何在不改动核心循环的前提下，把工具从 1 个扩展到 N 个。** 答案是一个扩展点——分发映射（dispatch map）。这是 s01「机制在变、循环不变」的第一次实证。

---

## 🌳 主干一句话

把 s01 里硬编码的 `run_bash(...)` 调用，换成一张**「工具名 → 处理函数」的查找表**，于是新增工具 = 加一个函数 + 加一个表项，`agent_loop` 一行都不用动。

```python
TOOL_HANDLERS = {                      # 名字 → 实现 的分发表
    "bash": run_bash, "read_file": run_read, "write_file": run_write,
    "edit_file": run_edit, "glob": run_glob,
}
# 循环里只有这一行变了：
output = TOOL_HANDLERS[name](**args)   # 查表 → 执行，而非写死某一个函数
```

---

## 🔬 核心代码精读（架构决策级，逐行看「为什么」）

### 1. 唯一的循环改动（s01 → s02）

整章对核心循环的改动只有一行，作者在源码注释里直接点明：

```python
# s01: output = run_bash(block.input["command"])        # 写死一个工具
# s02: output = TOOL_HANDLERS[block.name](**block.input) # 查表分发到任意工具
```

```python
for block in response.content:
    if block.type == "tool_use":
        handler = TOOL_HANDLERS.get(block.name)              # ① 按名字查表，查不到返回 None
        output = handler(**block.input) if handler else f"Unknown: {block.name}"  # ② 优雅降级，不崩
        results.append({"type": "tool_result",
                        "tool_use_id": block.id, "content": output})
```

| 行 | 在做什么 | 架构含义 |
|---|---|---|
| ① `TOOL_HANDLERS.get(name)` | 用模型给的工具名查表 | 把「调哪个函数」从编译期写死，推迟到运行期按数据决定——这就是分发/策略模式 |
| ② `handler(**block.input)` | 把参数对象展开成关键字参数传入 | 所有工具遵循「统一调用约定」，循环无需知道任何工具的具体签名 |
| ② `if handler else "Unknown"` | 查不到时返回错误字符串而非抛异常 | 优雅降级：模型幻觉出不存在的工具名时，agent 不崩，错误还能回灌让模型自我纠正 |

### 2. 工具契约的「两半」

每个工具其实是一对东西，分别写给两个不同的读者：

```python
TOOLS = [                                  # 真相来源 A —— 给「模型」看的菜单（schema）
  {"name": "read_file", "description": "...",
   "input_schema": {"type":"object","properties":{"path":{"type":"string"}}, "required":["path"]}},
  ...
]
TOOL_HANDLERS = {"read_file": run_read, ...}   # 真相来源 B —— 给「代码」看的查表
```

- `TOOLS`：告诉**模型**有哪些工具、参数长什么样，模型据此决策。
- `TOOL_HANDLERS`：告诉**代码**某个名字对应哪个函数，代码据此执行。
- 两者靠 `name` 字符串严格对齐——这是声明（给决策方）与实现（给执行方）的**契约分离**。

### 3. 工具内的局部安全：`safe_path`

```python
def safe_path(p: str) -> Path:
    path = (WORKDIR / p).resolve()                 # 解析成绝对路径（消除 ../ 等）
    if not path.is_relative_to(WORKDIR):           # 越出工作区就拒绝
        raise ValueError(f"Path escapes workspace: {p}")
    return path
```

`read/write/edit/glob` 都先过 `safe_path`，把文件操作关在工作区内。

**实现细节（不必精读，按需跳源码）：**
- 四个新工具实现 `run_read / run_write / run_edit / run_glob`（`s02_tool_use/code.py:73`）
- 危险命令黑名单仍在 `run_bash`（`s02_tool_use/code.py:46`）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 怎么加工具又不动循环？ | dispatch map：`TOOL_HANDLERS[name](**args)` | 把「决定调用哪个函数」从代码分支变成数据查表，扩展从「改逻辑」降级为「加数据」——开闭原则（对扩展开放，对修改关闭） |
| schema 和实现的关系？ | `TOOLS`（给模型）与 `TOOL_HANDLERS`（给代码）分离，靠 `name` 对齐 | 决策方与执行方解耦；但代价是**双真相来源**，名字要人肉保持同步 |
| 名字写错会怎样？ | `.get()` 查不到 → 返回 `Unknown` | 错误在**运行期**才暴露（不是定义期），且只在该工具被真正调用那一刻触发——比启动即崩更隐蔽。生产级做法应从单一注册表派生两者 |
| 文件操作如何防越权？ | `safe_path` 校验路径不逃出工作区 | 把信任边界落到工具内部。但这是**局部补丁**：只能护住「路径是结构化参数」的工具 |
| 为什么 bash 不套 `safe_path`？ | 故意不套 | bash 参数是自由文本命令，路径校验对它无效（它能联网、起进程、跑任意代码）。这是有意留的痛点，引出 s03 的统一权限层 |

---

## 🧩 通用工程类比

| s02 概念 | 工程界的等价物 |
|---|---|
| `TOOL_HANDLERS` 分发表 | 路由表（URL → handler）/ reducer 的 action map / 策略模式 / 插件注册表 |
| `handler(**args)` 统一调用 | 统一接口 + 多态：调用方不关心具体实现，只按约定传参 |
| `TOOLS` schema | 接口声明 / IDL / OpenAPI 定义 / 函数签名的对外契约 |
| 双真相来源（schema vs handler） | DRY 反例：同一标识符两处手写，应由单一来源派生 |
| `safe_path` | 输入校验 / 路径穿越（path traversal）防护 / chroot 思想的轻量版 |
| bash 关不住 | 「能力越通用越难沙箱」——任意命令执行天然无法靠参数校验约束 |

**最关键的对比——开闭原则：**
- s01 的 `run_bash(...)`：要加工具就得改循环里的执行逻辑（对修改开放，坏）。
- s02 的 dispatch map：加工具只往表里加数据，核心逻辑封闭不动（对扩展开放，好）。这与「用配置/注册表替代 if-else 分支」是同一种工程直觉。

---

## 🎤 一段话讲清这一章

> 「s01 的循环里写死了只调 bash。s02 想支持多个工具，但绝不动那个循环——做法是把『调用哪个函数』从代码里的写死，改成一张 `名字 → 函数` 的查找表。于是新增一个工具，只要写个函数、往表里加一行、再给模型的菜单（schema）里加一条声明就行，循环一个字都不用改。这就是 dispatch map，本质是路由表/策略模式，体现的是开闭原则。它也带来两个要警惕的点：schema 和查表是**双真相来源**，名字写错要到运行时才暴露；以及 `safe_path` 这种长在工具内部的安全检查只是局部补丁，像 bash 这种任意命令工具根本关不住——这正是下一章要用统一权限层解决的痛点。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**：扩展靠加数据（表项），不靠改逻辑（循环）。机制在变，循环不变——开闭原则的第一次落地。
- **记忆锚点**：dispatch map = 路由表。schema 给模型、handler 给代码、`name` 是它们之间唯一的契约。局部安全补丁救不了 bash → 引出 s03。
