# s08 · Context Compact —— 章节教程

> 本教程讲清一件事：**上下文窗口总会满,要在每次调 LLM 前用四层压缩管线自动腾地方——便宜的策略先跑,贵的后跑。** 它直接回答 s07 的遗留问题:load_skill 拉进来的大段内容、read_file 的输出,都会堆在 messages 里,不压缩 agent 无法在长项目里持续工作。格言:上下文总会满,要有办法腾地方。

---

## 🌳 主干一句话

在 `agent_loop` 每次调 LLM 之前,按 **L3 → L1 → L2 → (可选 L4)** 顺序预处理 `messages[]`;仍超阈值或 API 报 `prompt_too_long` 时,再调 LLM 做全量摘要或应急压缩。核心原则:**cheap first, expensive last**。

```python
def agent_loop(messages):
    while True:
        messages[:] = tool_result_budget(messages)   # L3: 大结果落盘 (0 API)
        messages[:] = snip_compact(messages)         # L1: 裁中间消息 (0 API)
        messages[:] = micro_compact(messages)        # L2: 旧结果占位 (0 API)
        if estimate_size(messages) > CONTEXT_LIMIT:
            messages[:] = compact_history(messages)  # L4: LLM 摘要 (1 API)
        try:
            response = LLM(messages, tools)
        except prompt_too_long:
            messages[:] = reactive_compact(messages) # 应急 (1 API)
            continue
        ...
```

---

## 🔬 核心代码精读（架构决策级,逐行看「为什么」）

### 1. 四层压缩 + 应急,各解决什么问题

| 层 | 函数 | 针对问题 | 成本 | 手段 |
|---|---|---|---|---|
| **L3** | `tool_result_budget` | 单条 tool_result 体积过大 | 0 API | 落盘 `.task_outputs/`,上下文留 preview |
| **L1** | `snip_compact` | 消息条数过多 | 0 API | 保留头 3 + 尾 47,中间替换成占位 |
| **L2** | `micro_compact` | 多条旧 tool_result 仍占空间 | 0 API | 只保留最近 3 条完整,更早变占位符 |
| **L4** | `compact_history` | L1–L3 仍不够 | 1 API | LLM 生成语义摘要,整段 history 替换 |
| **应急** | `reactive_compact` | API 仍报 too long | 1 API | 摘要 + 保留最近 5 条,比 L4 更激进 |

**执行顺序 L3 → L1 → L2 的原因:**
- L3 先拆「单条炸弹」(一条 500KB 的 cat 输出),否则后面裁条数无意义
- L1 再定「哪些消息还在」,L2 再压缩「还在的消息里的旧内容」
- 与 s03 闸门同源:按问题类型 + 成本排序,能零成本解决的不先调 LLM

### 2. L1 snip:裁消息,但不拆 tool 配对

```python
def snip_compact(messages, max_messages=50):
    head_end, tail_start = 3, len(messages) - (max_messages - 3)
    # 边界保护:不能把 assistant(tool_use) 和 user(tool_result) 拆开
    if _message_has_tool_use(messages[head_end - 1]):
        while head_end < len(messages) and _is_tool_result_message(messages[head_end]):
            head_end += 1
    ...
    return messages[:head_end] + [{"role": "user", "content": f"[snipped {snipped} messages]"}] + messages[tail_start:]
```

裁的是无关旧对话,但**结构完整性**优先——协议要求 tool_use 与 tool_result 成对存在。

### 3. L2 micro:旧结果占位,可逆降级

```python
def micro_compact(messages):
    tool_results = collect_tool_results(messages)
    if len(tool_results) <= KEEP_RECENT: return messages
    for _, _, block in tool_results[:-KEEP_RECENT]:
        if len(block.get("content", "")) > 120:
            block["content"] = "[Earlier tool result compacted. Re-run if needed.]"
    return messages
```

不是删除,是替换成一行提示。模型需要时可重新 read/bash——**压缩 = 可逆的信息降级**。

### 4. L3 budget:大结果外置(热/冷分离)

```python
def persist_large_output(tool_use_id, output):
    if len(output) <= PERSIST_THRESHOLD: return output
    path = TOOL_RESULTS_DIR / f"{tool_use_id}.txt"
    path.write_text(output)
    return f"<persisted-output>\nFull output: {path}\nPreview:\n{output[:2000]}\n</persisted-output>"
```

与 s07 两层加载同源:**热数据在上下文,冷数据在磁盘**。模型看到标记知道完整内容在哪。

### 5. L4 auto:先存档,再语义摘要

```python
def compact_history(messages):
    transcript_path = write_transcript(messages)   # ① 先写 jsonl 存档
    summary = summarize_history(messages)        # ② 调 LLM 摘要(保留 goal/decisions/files/remaining work)
    return [{"role": "user", "content": f"[Compacted]\n\n{summary}"}]
```

| 行 | 架构含义 |
|---|---|
| ① transcript | 压缩丢的是上下文副本,不是唯一真相——审计/恢复靠存档 |
| ② 结构化摘要 prompt | L1–L3 是机械压缩;L4 是语义压缩,保「可继续工作的理解」 |

模型也可主动调 `compact` 工具触发 L4——控制反转:模型觉得太满,自己要求压缩。

**实现细节（不必精读,按需跳源码）:**
- 常量 `CONTEXT_LIMIT / KEEP_RECENT / PERSIST_THRESHOLD`（`s08_context_compact/code.py:286`）
- `reactive_compact` 应急路径（`s08_context_compact/code.py:415`）
- 子 agent 无压缩管线（`SUB_SYSTEM` 注释 no compact）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 上下文满了 API 拒绝 | 调 LLM 前跑压缩管线 | 压缩是 harness 职责;模型无法感知 token 预算 |
| 为什么 L3 最先? | 先处理单条超大 tool_result | 一条 500KB 输出能单独打满窗口;先 snip 条数解决不了 |
| 为什么需要 L4 LLM 摘要? | L1–L3 只机械腾空间,不理解语义 | 长任务需保留 goal/decisions/files;摘要是有损但语义导向的压缩 |
| 摘要丢细节怎么办? | 压缩前 write_transcript | 上下文=工作记忆(短);transcript=审计记录(长) |
| load_skill 内容一直占 token? | L2/L4 会处理 | s07 按需加载的内容进 history 后,靠 s08 腾地方——两章衔接 |
| 子 agent 为何无压缩? | 靠 fresh context + max 30 turns | 子任务 scoped、短生命周期;重子任务需在 spawn 内加 L3/L2 或源头限流 |

---

## 🧩 通用工程类比

| s08 概念 | 工程界的等价物 |
|---|---|
| 四层压缩管线 | GC 分代回收 / 缓存逐出策略(LRU) / 日志轮转 |
| L3 落盘 | swap to disk / spill to object storage / 外部化大 blob |
| L1 snip | 滑动窗口 / ring buffer 保留头尾 |
| L2 micro | 弱引用 / 过期条目占位 |
| L4 LLM 摘要 | checkpoint + 状态快照 / 分布式 trace 聚合 |
| transcript 存档 | WAL / 审计日志 / event sourcing 原始事件 |
| reactive_compact | OOM killer / 降级熔断 |
| cheap first, expensive last | s03 闸门排序 / 短路求值 / fail-fast |

**上下文管理三角（s05 / s06 / s07 / s08）:**

| 章 | 策略 | 一句话 |
|---|---|---|
| s05 | 往上下文**加**计划 | 方向盘 |
| s06 | 把噪声**挡在**外 | 隔音间(子 agent 摘要) |
| s07 | **按需拉**知识 | 目录常驻、正文懒加载 |
| s08 | **腾**地方 | 满了就压缩,便宜的先跑 |

---

## 🎤 一段话讲清这一章

> 「s08 解决 agent 跑长任务时上下文爆炸:读大文件、跑长命令、load_skill 的内容全堆在 messages 里,窗口满了 API 直接 prompt_too_long。s08 在每次调 LLM 前插一条四层压缩管线:L3 把超大 tool_result 落盘只留 preview,L1 裁掉中间无关消息但保护 tool 配对,L2 把旧 tool_result 替换成占位符——这三层零 API 成本;仍超阈值才 L4 调 LLM 做语义摘要,且压缩前先 write_transcript 存档。API 还报错就走 reactive 应急。顺序是 L3→L1→L2,因为要先拆单条炸弹再裁条数再清旧内容,和 s03 闸门一样遵循 cheap first expensive last。子 agent 故意不压缩,靠短生命周期兜底;重子任务需在 spawn 内加 L3/L2。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:上下文是稀缺资源;压缩分机械(L1–L3,零 API)与语义(L4,一次 API);先存档再压缩;便宜的先跑,贵的后跑。
- **记忆锚点**:L3→L1→L2→L4→reactive。transcript 保审计,摘要保可持续。热在上下文,冷在磁盘。
