# s10 · System Prompt —— 章节教程

> 本教程讲清一件事：**system prompt 不应是一坨硬编码字符串,而应在运行时按真实状态分段组装、按需拼接,并缓存结果。** 它解决 s01–s09 能力越叠越多后 prompt 难维护、难扩展、浪费 token 的问题。格言:prompt 是组装出来的,不是写死的。

---

## 🌳 主干一句话

把硬编码的 `SYSTEM = "..."` 拆成 **`PROMPT_SECTIONS` 字典**,用 `assemble_system_prompt(context)` 按当前真实状态选段拼接,`get_system_prompt(context)` 在 context 未变时返回缓存——循环里用 `get_system_prompt(context)` 替代固定 SYSTEM。

```python
PROMPT_SECTIONS = {
    "identity": "You are a coding agent. Act, don't explain.",
    "tools": "Available tools: bash, read_file, write_file.",
    "workspace": f"Working directory: {WORKDIR}",
    "memory": "Relevant memories are injected below when available.",
}

def agent_loop(messages, context):
    system = get_system_prompt(context)   # 组装 + 缓存,非硬编码
    while True:
        response = LLM(system=system, messages=messages, tools=TOOLS)
        ...
        context = update_context(context, messages)
        system = get_system_prompt(context)   # 状态变了才重拼
```

---

## 🔬 核心代码精读（架构决策级,逐行看「为什么」）

### 1. 分段定义:PROMPT_SECTIONS

```python
PROMPT_SECTIONS = {
    "identity": "...",
    "tools": "...",
    "workspace": "...",
    "memory": "...",
}
```

| 设计 | 架构含义 |
|---|---|
| 按主题拆段 | 改 tools 不动 identity;加 memory 不动 workspace——**关注点分离** |
| 字典而非单字符串 | section 是可独立演进、可条件加载的**模块**,不是不可分割的 blob |

### 2. 按需拼接:assemble_system_prompt

```python
def assemble_system_prompt(context: dict) -> str:
    sections = []
    sections.append(PROMPT_SECTIONS["identity"])    # 始终
    sections.append(PROMPT_SECTIONS["tools"])       # 始终
    sections.append(PROMPT_SECTIONS["workspace"])    # 始终
    if context.get("memories"):                      # 按需
        sections.append(f"Relevant memories:\n{memories}")
    return "\n\n".join(sections)
```

| section | 策略 | 判断依据 |
|---|---|---|
| identity / tools / workspace | **始终加载** | 每轮都需要:身份、能力、环境 |
| memory | **按需加载** | `.memory/MEMORY.md` 有内容才拼——无记忆文件时不浪费 token |

**关键:加载与否看真实状态,不是扫 messages 关键词。** `MEMORY_INDEX.exists()` 且非空 → 才加 memory 段。避免「用户随口提到 memory」就误加载。

### 3. 缓存:get_system_prompt

```python
def get_system_prompt(context: dict) -> str:
    key = json.dumps(context, sort_keys=True, ensure_ascii=False, default=str)
    if key == _last_context_key and _last_prompt:
        return _last_prompt   # cache hit
    _last_prompt = assemble_system_prompt(context)
    return _last_prompt
```

| 点 | 架构含义 |
|---|---|
| `json.dumps` 作 cache key | 确定性、可序列化;不用 `hash()`(进程随机化、嵌套结构不可 hash) |
| 进程内缓存 | 同一轮多步 tool 调用 context 不变 → 避免重复字符串拼接 |
| 与 API prompt cache 区别 | 教学版只省本地组装;生产 CC 还用 `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` 分离静态/动态,静态段命中 API 级 global cache |

### 4. 真实状态:update_context

```python
def update_context(context, messages) -> dict:
    memories = ""
    if MEMORY_INDEX.exists():
        content = MEMORY_INDEX.read_text().strip()
        if content:
            memories = content
    return {
        "enabled_tools": list(TOOL_HANDLERS.keys()),
        "workspace": str(WORKDIR),
        "memories": memories,
    }
```

context 来自**运行态事实**:注册了哪些工具、工作目录、记忆索引是否存在——不是从对话里猜意图。

### 5. 循环集成

```python
def agent_loop(messages, context):
    system = get_system_prompt(context)
    while True:
        response = LLM(system=system, ...)
        ...
        context = update_context(context, messages)
        system = get_system_prompt(context)   # 工具轮结束后重评 context
```

主循环不变;变的是 SYSTEM 从常量变成 **`f(context)` 的组装结果**。

**实现细节（不必精读,按需跳源码）:**
- s10 为聚焦 prompt 机制,精简了 s08/s09 完整实现（`s10_system_prompt/code.py` 约 220 行）
- memory 正文在 s09 注入 user turn;s10 把**索引**放进 system 的 memory section

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 能力越多 prompt 越长 | 拆成 section,按需拼接 | 不全加载:无记忆时不带 memory 段,省 token、减噪音 |
| 改一处牵动全局 | PROMPT_SECTIONS 分主题 | 模块化维护;与 s02 dispatch map「加能力加表项」同构 |
| 换项目要重写 prompt | context 驱动组装 | 换 workspace/工具集/记忆状态 → 自动拼不同 prompt |
| 同轮多次调用重复拼 | get_system_prompt 缓存 | context 不变则 cache hit;用 json.dumps 稳定 key |
| 按关键词还是按状态? | update_context 读真实状态 | 文件存在、工具注册是事实;关键词猜测易误判 |
| 与 s09 memory 关系 | memory section 载索引 | s09:索引进 SYSTEM、正文进 user;s10 把「何时加载 memory 段」显式化 |

---

## 🧩 通用工程类比

| s10 概念 | 工程界的等价物 |
|---|---|
| PROMPT_SECTIONS | 配置片段 / 模板 partials / 中间件栈的可选层 |
| assemble_system_prompt | 模板引擎 render / 按条件 include 片段 |
| update_context | 依赖注入容器的 runtime 状态 / 环境探测 |
| get_system_prompt 缓存 | memoization / 内容寻址缓存( key = 状态快照 ) |
| 始终 vs 按需 section | 核心配置 vs 特性开关(feature flag) |
| 静态/动态 boundary(生产) | CDN 边缘缓存 vs 动态个性化区块 |

**与 s07 / s09 的「两层加载」同族:**

| 层 | s07 Skill | s09 Memory | s10 System Prompt |
|---|---|---|---|
| 便宜常驻 | skill 目录进 SYSTEM | MEMORY.md 索引 | identity/tools/workspace 始终段 |
| 昂贵按需 | load_skill 正文 | 相关记忆注入 user | memory section(有索引才加载) |

s10 把「什么进 SYSTEM、何时进」从隐式硬编码,提升为**可配置的组装管线**。

---

## 🎤 一段话讲清这一章

> 「从 s01 到 s09,system prompt 越写越长,换项目要整段重写,加一个能力就多粘一段,而且每轮都带着用不到的内容。s10 把它拆成 PROMPT_SECTIONS:identity、tools、workspace 始终加载,memory 只在 .memory/MEMORY.md 真有内容时才拼。assemble_system_prompt 根据 update_context 返回的真实状态选段拼接,get_system_prompt 用 json.dumps(context) 做 cache key,context 没变就直接返回上次结果。循环里不再用硬编码 SYSTEM,而是 get_system_prompt(context)。section 加载看文件是否存在、工具是否注册,不看对话关键词。这和 s07 目录、s09 索引是同一思路:分段、按需、缓存——prompt 是组装出来的,不是写死的。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:system prompt = `f(真实运行态)` 的组装产物;分段 + 按需 + 缓存;状态驱动,非关键词驱动。
- **记忆锚点**:PROMPT_SECTIONS → assemble → get_system_prompt(cache)。始终段 vs 按需段。json.dumps 作 key,不是 hash()。
