# s07 · Skill Loading —— 章节教程

> 本教程讲清一件事：**领域知识不能全塞进 system prompt,而要分成「目录(便宜、常驻) + 内容(昂贵、按需)」两层加载。** Agent 启动时只知道「有什么技能、各自一句话是干什么的」,真正需要时再调 `load_skill` 把完整 SKILL.md 拉进对话。格言:用到时再加载,别全塞 prompt 里。

---

## 🌳 主干一句话

启动时 harness 扫描 `skills/*/SKILL.md`,把 **name + description** 注入 SYSTEM(目录层);运行时模型按需调用 `load_skill(name)`,通过 **tool_result** 把完整内容回灌进 messages(内容层)。主循环不变,`load_skill` 只是 dispatch map 里的又一个 handler。

```python
# Layer 1 (启动, ~100 tokens/skill, 每轮都带)
SYSTEM = build_system()  # "Skills available:\n- code-review: ...\n- pdf: ..."

# Layer 2 (按需, ~2000 tokens/skill, 只在调用时进历史)
def load_skill(name: str) -> str:
    return SKILL_REGISTRY[name]["content"]  # 完整 SKILL.md → tool_result
```

---

## 🔬 核心代码精读（架构决策级，逐行看「为什么」）

### 1. 启动扫描:构建 SKILL_REGISTRY

```python
SKILL_REGISTRY: dict[str, dict] = {}

def _scan_skills():
    for d in sorted(SKILLS_DIR.iterdir()):
        manifest = d / "SKILL.md"
        if manifest.exists():
            raw = manifest.read_text()
            meta, body = _parse_frontmatter(raw)           # ① 解析 YAML frontmatter
            name = meta.get("name", d.name)
            desc = meta.get("description", ...)
            SKILL_REGISTRY[name] = {                       # ② 注册表: name/desc/content 三件套
                "name": name, "description": desc, "content": raw
            }

_scan_skills()  # 启动时跑一次
```

每个 skill 的 `SKILL.md` 头部是 YAML frontmatter:

```yaml
---
name: code-review
description: Perform thorough code reviews with security, performance...
---
# Code Review Skill
(正文: checklist、命令示例、流程...)
```

| 行 | 在做什么 | 架构含义 |
|---|---|---|
| ① frontmatter 解析 | 只读 meta 里的 name/description | 目录层与内容层分离:启动只需 metadata,正文懒加载 |
| ② SKILL_REGISTRY | 内存注册表,按 name 查 | **白名单查表**,不是 `open(f"skills/{name}/...")` —— 防路径穿越,与 s03 safe_path 同类思路 |
| `_scan_skills()` 启动一次 | 扫描磁盘 → 内存 | 目录在进程生命周期内稳定;新增 skill = 加目录 + 重启(或热加载) |

### 2. Layer 1:目录注入 SYSTEM

```python
def list_skills() -> str:
    return "\n".join(f"- **{s['name']}**: {s['description']}"
                       for s in SKILL_REGISTRY.values())

def build_system() -> str:
    catalog = list_skills()
    return (
        f"You are a coding agent at {WORKDIR}. "
        f"Skills available:\n{catalog}\n"
        "Use load_skill to get full details when needed."
    )

SYSTEM = build_system()
```

模型**每轮**都能看到「我有哪些技能、各自干什么的」,但**看不到**正文。代价低(~100 tokens/skill),且不需要额外 API 调用——目录是 harness 在启动时组装的,不是模型自己去读的。

### 3. Layer 2:按需加载完整内容

```python
def load_skill(name: str) -> str:
    skill = SKILL_REGISTRY.get(name)
    if not skill:
        return f"Skill not found: {name}"
    return skill["content"]   # 完整 SKILL.md 原文

TOOLS += [load_skill schema]
TOOL_HANDLERS["load_skill"] = load_skill
# agent_loop 一行没动
```

模型决定需要某 skill → 调 `load_skill("code-review")` → 完整 ~2000 token 内容作为 **tool_result** 进 messages → 下一轮模型基于这份专业知识继续推理。

**关键:知识通过 tool_result 注入,不是塞进 system prompt。** 与 s05 todo_write 同源——控制喂给模型的上下文,而非改模型本身。

### 4. 子 agent 不带 skill(有意设计)

```python
SUB_SYSTEM = "Complete the task... Do not delegate further."
SUB_TOOLS = [bash, read_file, write_file, edit_file, glob]  # 无 load_skill
```

子 agent 专注子任务,不背整本技能库。若子任务确实需要某 skill,应在派生时把相关要点写进 `description`,或给特定角色的子 agent 单独配置工具白名单。

**实现细节（不必精读,按需跳源码）:**
- `_parse_frontmatter()` YAML 解析（`s07_skill_loading/code.py:58`）
- `skills/` 目录结构与示例 skill（项目根 `skills/code-review/SKILL.md` 等）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 6500 行文档全塞 SYSTEM? | 两层:目录在 SYSTEM,内容在 tool_result | SYSTEM 每轮计费;99% 知识与当前任务无关。全塞 = token 浪费 + 注意力稀释 |
| 模型怎么知道有哪些 skill? | 启动扫描 → catalog 注入 SYSTEM | 「知道有什么可用」成本低,应常驻;「具体怎么做」成本高,应按需 |
| 为什么内容走 tool_result 而非 SYSTEM? | load_skill → tool_result → messages | 只有真正需要时才占上下文;且加载时机由模型决定(控制反转) |
| 怎么防路径穿越? | SKILL_REGISTRY 查表,不直接 open 路径 | 注册表 = 白名单;name 必须在扫描时已登记 |
| load 完的内容一直占上下文? | 会,直到压缩或会话结束 | 与 s06「过程噪声」同类问题;缓解靠 s08 压缩,或「用完即弃」策略 |
| 子 agent 为何无 load_skill? | SUB_TOOLS 白名单不含 skill | 子 agent 角色更窄;知识应在派生时注入 description,或按角色配置工具集 |

---

## 🧩 通用工程类比

| s07 概念 | 工程界的等价物 |
|---|---|
| Layer 1 目录 (SYSTEM) | 包管理器的 `package list` / API 目录页 / 类库的 export 列表 |
| Layer 2 内容 (tool_result) | `import` 时才加载模块 / lazy load / 按需 fetch 文档 |
| SKILL_REGISTRY | 服务注册表 / 插件注册表 / classpath 扫描 |
| YAML frontmatter | package.json 的 name+description vs README 正文 |
| load_skill via tool_result | RPC 拉取完整 spec / 运行时动态加载配置 |
| 子 agent 无 skill | 最小权限 worker:只给完成任务所需工具 |

**最关键的对比——前置堆满 vs 两层按需:**

| | 全塞 SYSTEM | 两层按需 (s07) |
|---|---|---|
| 启动成本 | 全部文档每轮都带 | 只有目录每轮带 |
| 按需成本 | 无(已全在) | 调用 load_skill 时才加载正文 |
| 模型决策 | 被动携带全部知识 | 主动选择加载哪个 skill |
| 扩展方式 | 改 SYSTEM 拼接逻辑 | 加 skills/ 目录,重启扫描 |

**与 s05/s06 的上下文三角:**

- **s05**:往上下文**加**有用信息(计划)
- **s06**:把噪声**挡在**上下文外(子 agent 摘要)
- **s07**:把知识**按需拉进**上下文(目录常驻、正文懒加载)

---

## 🎤 一段话讲清这一章

> 「s07 解决的是领域知识怎么喂给 agent:如果把 React 规范、SQL 指南、API 文档全塞进 system prompt,6500 行每轮都带着,99% 和当前任务无关,白白烧 token。s07 用两层设计:启动时 harness 扫描 skills/ 目录,只把每个 skill 的 name 和 description 注入 SYSTEM,让模型知道『有什么可用』;真正需要时,模型主动调 load_skill,完整 SKILL.md 通过 tool_result 回灌进 messages。主循环一行没动,load_skill 只是 dispatch map 里的 handler。这和 s05 的上下文工程、s06 的隔离压缩形成三角:s05 加计划、s06 挡噪声、s07 按需拉知识。子 agent 故意不带 load_skill——角色更窄,知识应在派生时写进 task description,或按角色配工具白名单。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:知识分「知道有什么」(便宜,常驻目录)和「知道怎么做」(昂贵,按需加载);控制加载时机 = 控制上下文预算。
- **记忆锚点**:Layer 1 目录在 SYSTEM,Layer 2 内容在 tool_result。SKILL_REGISTRY 查表防穿越。load_skill = 懒加载,不是前置堆满。
