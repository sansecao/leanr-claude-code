# s09 · Memory —— 章节教程

> 本教程讲清一件事：**s08 压缩会丢细节、新会话会丢一切,需要一层不参与压缩、跨会话保留的持久记忆。** 存储选文件系统(`.memory/` + 索引),读写分三条路径:索引常驻、内容按需注入、轮次结束自动提取与定期整理。格言:压缩会丢细节,要有一层不丢的。

---

## 🌳 主干一句话

在 s08 压缩管线之上,增加**文件型记忆系统**:每个记忆一个 `.md` 文件(YAML frontmatter + 正文),`MEMORY.md` 作索引注入 SYSTEM;每轮开始时**筛选相关记忆**注入当前 user turn,轮次结束时从**压缩前快照**提取新记忆,文件过多时**合并去重**。记忆在磁盘,不在会被 compact 的 messages 里。

```python
# 读:索引在 SYSTEM,正文按需注入 user turn
system = build_system()                    # MEMORY.md 目录(便宜,常驻)
memories = load_memories(messages)         # side-query 选相关文件 → 注入本轮 user 消息

# 写:轮次结束从 pre_compress 提取,不读压缩后的 messages
pre_compress = copy(messages)
... compress + LLM ...
extract_memories(pre_compress)             # 提取新记忆 → .memory/*.md
consolidate_memories()                     # 文件 ≥ 阈值 → LLM 合并去重
```

---

## 🔬 核心代码精读（架构决策级,逐行看「为什么」）

### 1. 存储:Markdown 文件 + 自动重建索引

```python
MEMORY_DIR = WORKDIR / ".memory"
MEMORY_INDEX = MEMORY_DIR / "MEMORY.md"

def write_memory_file(name, mem_type, description, body):
    filepath = MEMORY_DIR / f"{slug}.md"
    filepath.write_text(f"---\nname: ...\ntype: ...\n---\n\n{body}")
    _rebuild_index()   # 写文件后自动更新 MEMORY.md

def _rebuild_index():
    for f in MEMORY_DIR.glob("*.md"):
        if f.name == "MEMORY.md": continue
        lines.append(f"- [{name}]({f.name}) — {desc}")
    MEMORY_INDEX.write_text("\n".join(lines))
```

| 设计 | 架构含义 |
|---|---|
| 一记忆一文件 | 可版本控制、可人工编辑、可独立删除 |
| YAML frontmatter | name/description/type 供索引与筛选,正文存细节 |
| MEMORY.md 索引 | cheap layer:模型每轮知道「有什么记忆」,不必读全文 |

四类记忆类型:

| type | 回答什么 | 示例 |
|---|---|---|
| `user` | 用户是谁/偏好 | 「用 tab 不用空格」 |
| `feedback` | 怎么做事 | 「别 mock 数据库」 |
| `project` | 项目背景 | 「auth 重写是合规驱动」 |
| `reference` | 东西在哪 | 「pipeline bug 在 Linear INGEST」 |

### 2. 加载:两条路径(复刻 s07 两层模式)

**路径一 — 索引常驻 SYSTEM:**

```python
def build_system() -> str:
    index = read_memory_index()
    return f"You are a coding agent... Memories available:\n{index}\n..."
```

**路径二 — 相关记忆按需注入当前 user turn:**

```python
def select_relevant_memories(messages, max_items=5):
    # side-query: 最近对话 + 记忆目录 → LLM 返回相关 index
    # 失败则降级为 name/description 关键词匹配

def load_memories(messages) -> str:
    selected = select_relevant_memories(messages)
    return "<relevant_memories>\n" + 各文件全文 + "</relevant_memories>"
```

注入位置刻意选在 **user turn**,而非 SYSTEM:

```python
request_messages[memory_turn]["content"] = memories_content + "\n\n" + 原 user 内容
```

**为何不进 SYSTEM?** SYSTEM 相对稳定,利于 prompt cache;每轮按需变的记忆正文放在 user 消息,不破坏 cache 前缀。

### 3. 写入:轮次结束从 pre_compress 提取

```python
def agent_loop(messages):
    memories_content = load_memories(messages)
    while True:
        pre_compress = copy(messages)          # ① 压缩前先快照
        messages[:] = tool_result_budget(...)  # s08 压缩管线
        ...
        if not message.tool_calls:
            extract_memories(pre_compress)     # ② 从快照提取,不是压缩后
            consolidate_memories()
            return
```

| 行 | 架构含义 |
|---|---|
| ① pre_compress | L4 摘要会丢「用 tab 不用空格」这类细节;提取必须读**压缩前**的完整对话 |
| ② extract_memories | LLM 从最近 10 条对话 + 已有记忆列表 → JSON `[{name,type,description,body}]`,有新才写文件 |

### 4. 整理:文件过多时合并去重(Dream 简化版)

```python
CONSOLIDATE_THRESHOLD = 10

def consolidate_memories():
    if len(files) < CONSOLIDATE_THRESHOLD: return
    # LLM 读全部记忆 → 去重、合并矛盾、删过时 → 重写所有 .md 文件
```

记忆会**积累**;提取只增不减。整理是**低频 GC**:合并重复、淘汰过时,控制索引规模。

**实现细节（不必精读,按需跳源码）:**
- `select_relevant_memories` side-query + 关键词降级（`s09_memory/code.py:139`）
- s08 压缩管线完整保留（`s09_memory/code.py:632`）
- 生产 CC 的 Dream 有四层门控;教学版简化为文件数阈值

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| s08 压缩丢细节 | 持久化到 `.memory/` 文件 | 压缩管的是 messages(工作记忆);memory 管磁盘(长期知识),不参与 compact |
| 新会话全忘 | 文件跨 session 保留 | LLM 无状态;跨会话 continuity 只能靠 harness 外部存储 |
| 全塞 SYSTEM 太贵 | 索引在 SYSTEM,正文按需注入 | 与 s07 skill 同源:目录便宜常驻,内容昂贵按需 |
| 正文为何注入 user 而非 SYSTEM | load_memories 拼到当前 user turn | 保护 SYSTEM 稳定前缀,利于 prompt cache |
| 从哪提取新记忆 | pre_compress 快照 | 压缩后对话已失真;提取要读「真实发生过的」对话 |
| 记忆越来越多 | consolidate_memories | 提取是 append-only;整理是 GC,防索引膨胀与矛盾 |
| Memory vs session memory | Memory=跨会话;compact 摘要=同会话续接 | 长期知识落盘;单次会话连续性靠 s08 摘要,两者互补 |

---

## 🧩 通用工程类比

| s09 概念 | 工程界的等价物 |
|---|---|
| `.memory/*.md` | 知识库 / CMS 条目 / wiki 页面 |
| MEMORY.md 索引 | 数据库索引 / catalog / sitemap |
| select + load | 检索(RAG 的 retrieve 步) / 相关文档召回 |
| extract_memories | ETL 抽取 / 事件 sourcing 写入 |
| consolidate_memories | 日志 compaction / GC / 索引 merge |
| pre_compress 快照 | 写 WAL 前读原始事件,不读聚合视图 |
| 索引在 SYSTEM,正文在 user | CDN 边缘缓存 vs 按需 fetch 完整资源 |

**与 s07 / s08 的关系:**

| 章 | 管什么 | 存储 | 生命周期 |
|---|---|---|---|
| s07 Skill | 领域知识(产品提供) | `skills/` | 部署时扫描,较稳定 |
| s08 Compact | 单次会话上下文 | messages(内存) | 会话内,有损 |
| s09 Memory | 从对话沉淀的偏好/事实 | `.memory/` | 跨会话,持久 |

**三个子系统(README 关键词):**

```
selection   → select_relevant_memories + load_memories  (读:按需召回)
extraction  → extract_memories                          (写:轮次结束提取)
consolidation → consolidate_memories                    (维护:合并去重)
```

---

## 🎤 一段话讲清这一章

> 「s08 压缩能腾地方,但有损——『用 tab 不用空格』可能被摘要成『用户有风格偏好』,而且新开会话连摘要都没了。s09 加一层文件型记忆:每个记忆一个 .memory/*.md,MEMORY.md 作索引。读时分两层:索引 cheap 地进 SYSTEM,让模型知道有哪些记忆;正文通过 side-query 筛相关的,最多 5 条,注入当前 user turn 而不是 SYSTEM,保护 prompt cache。写时在每轮结束、模型不再要工具时,从压缩前的 pre_compress 快照调 LLM 提取新偏好/事实,避免读已失真的 messages。文件超过 10 个触发 consolidate 合并去重。记忆在磁盘,不参与 s08 compact,所以跨压缩、跨会话都能保留。和 s07 一样是两层加载,和 s08 是互补:压缩管工作记忆,memory 管长期知识。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:LLM 无持久状态;跨会话、跨压缩的知识必须落在外部存储。读用「索引常驻 + 正文按需」,写用「轮次结束提取 + 定期整理」;提取读 pre_compress,不读 compact 后。
- **记忆锚点**:selection / extraction / consolidation 三子系统。`.memory/` 不参与 compact。索引在 SYSTEM,正文在 user turn。
