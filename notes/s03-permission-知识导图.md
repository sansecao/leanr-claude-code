# s03 · Permission —— 章节教程

> 本教程讲清一件事：**如何在工具执行之前插入一道统一的安全闸门，且不把检查散落进每个工具内部。** 它回答了 s02 留下的痛点——`safe_path` 是长在工具里的局部补丁，而 bash 这类万能工具根本关不住。s03 把安全从「工具内部」提到「工具外部的统一管线」。

---

## 🌳 主干一句话

在「查表分发」和「真正执行」之间，插入一条**三道闸门的权限管线**：硬禁止 → 规则匹配 → 人工审批。循环只多了一行 `if not check_permission(...): continue`。

```python
# s02:  查表 → 执行
# s03:  查表 → 【过权限管线】→ 执行
if not check_permission(tool_name, args):
    append("Permission denied."); continue
output = TOOL_HANDLERS[tool_name](**args)
```

---

## 🔬 核心代码精读（架构决策级，逐行看「为什么」）

### 1. 循环里唯一的改动

```python
# s03 change: 在执行前过一遍权限管线
if not check_permission(tool_name, args):              # ① 不通过 → 不执行
    messages.append({"role": "tool",
                     "tool_call_id": tool_call.id,
                     "content": "Permission denied."})  # ② 把「被拒」当成工具结果回灌
    continue
handler = TOOL_HANDLERS.get(tool_name)                 # ③ 通过了才查表执行（s02 逻辑不变）
output = handler(**args) if handler else f"Unknown: {tool_name}"
```

| 行 | 在做什么 | 架构含义 |
|---|---|---|
| ① `check_permission` | 执行前拦截 | 安全检查从工具内部抽出来，变成所有工具共用的前置闸门 |
| ② 回灌 "Permission denied." | 被拒也要告诉模型 | 拒绝不是静默丢弃——把结果回灌，模型才能据此换方案，而非以为成功了 |
| ③ 通过才执行 | 闸门在前、执行在后 | 顺序即安全：先判断能不能做，再做 |

### 2. 三道闸门管线（本章灵魂）

```python
def check_permission(tool_name: str, args: dict) -> bool:
    if tool_name == "bash":
        reason = check_deny_list(args.get("command", ""))   # Gate 1：硬禁止黑名单
        if reason:
            return False                                     # 直接拒，不商量
    reason = check_rules(tool_name, args)                    # Gate 2：上下文规则匹配
    if reason:
        decision = ask_user(tool_name, args, reason)         # Gate 3：升级到人工审批
        if decision == "deny":
            return False
    return True                                              # 三道全过 → 放行
```

| 闸门 | 函数 | 性质 | 命中后 |
|---|---|---|---|
| Gate 1 硬禁止 | `check_deny_list` | 无需上下文，纯黑名单字符串匹配 | 无条件拒绝 |
| Gate 2 规则匹配 | `check_rules` | 需要 args 上下文（写到工作区外？破坏性命令？） | 升级到 Gate 3 |
| Gate 3 人工审批 | `ask_user` | 需要人的判断 | 用户 y/N 说了算 |

三道闸门是一个**漏斗 + 短路求值**：绝大多数操作三道全过直接放行；按「成本/严厉度」排序——便宜且严厉的 Gate 1 先跑，能拦就不往下走；最贵的（阻塞等人的）Gate 3 最后才到。

### 3. 规则即数据（策略与机制分离）

```python
PERMISSION_RULES = [                                   # 策略：可随意增删的数据
    {"tools": ["write_file", "edit_file"],
     "check": lambda args: not (WORKDIR / args.get("path","")).resolve().is_relative_to(WORKDIR),
     "message": "Writing outside workspace"},          # ← s02 的 safe_path 逻辑被搬到这里
    {"tools": ["bash"],
     "check": lambda args: any(kw in args.get("command","") for kw in ["rm ", "> /etc/", "chmod 777"]),
     "message": "Potentially destructive command"},
]

def check_rules(tool_name, args):                      # 机制：稳定不动的匹配器
    for rule in PERMISSION_RULES:
        if tool_name in rule["tools"] and rule["check"](args):   # 名字匹配 + check 为真 → 命中
            return rule["message"]
    return None
```

「升级」的判定在 `check_rules`（名字匹配 + check 为真），「升级」的动作在 `check_permission`（`if reason: ask_user(...)`）。规则数据只声明意图，机制代码负责执行——加一条规则不用碰任何机制。

**实现细节（不必精读，按需跳源码）：**
- 三个闸门各自实现 `check_deny_list / check_rules / ask_user`（`s03_permission/code.py:157`）
- `ask_user` 阻塞等终端输入（`s03_permission/code.py:185`）
- 无人值守开关 `AUTO_APPROVE` 让 Gate 3 自动放行（可插拔审批者的轻量版）

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 安全检查放工具里还是工具外？ | 抽成统一的 `check_permission` 前置管线 | 横切关注点（安全/权限）不该散落在每个工具里。bash 这类万能工具用工具内校验根本关不住 |
| 为什么拆成三道独立闸门？ | deny / rule / approval 各管一件事，串联 | 单一职责 + 可组合 + 可独立替换；并按「成本/严厉度」排序，短路求值，便宜的先跑 |
| 规则为什么是数据不是 if？ | `PERMISSION_RULES` 列表，逐条匹配 | 策略与机制分离：加规则=加数据，机制不动（开闭原则）。代价：lambda 是「代码塞进数据」，难序列化/审计——生产级会用纯数据策略 DSL |
| 被拒后怎么办？ | 回灌 "Permission denied." 给模型 | 拒绝要让模型「看见」，它才能换路子，而非误以为成功 |
| 无人值守时 Gate 3 卡死怎么办？ | 阻塞等待要有超时 + 可插拔响应方 + 安全默认值 | `ask_user` 把「谁审批」硬编码成终端的人。正确做法是审批者可注入（人工/自动/远程/父 agent），且超时默认 default-deny |

---

## 🧩 通用工程类比

| s03 概念 | 工程界的等价物 |
|---|---|
| 三道闸门管线 | 中间件链 / 责任链模式（Chain of Responsibility）/ 网络请求的拦截器栈 |
| Gate 1 硬禁止黑名单 | 防火墙 DROP 规则 / WAF 黑名单 |
| Gate 2 规则匹配 | 风控规则引擎 / AWS IAM Policy / Open Policy Agent(Rego) |
| Gate 3 人工审批 | 危险操作二次确认弹窗 / 运维审批工单 / 4-eyes principle |
| 规则即数据 | 策略即数据（policy as data），与硬编码 if 相对 |
| 闸门按成本排序、短路 | 短路求值 / 快速失败（fail-fast）/ 廉价检查前置 |
| `AUTO_APPROVE` 开关 | `--dangerously-skip-permissions` / 无人值守模式 / CI 自动批准 |

**最关键的对比——策略 vs 机制：**
- **策略**（要不要管、什么条件管）= `DENY_LIST` + `PERMISSION_RULES` 数据，随业务增删。
- **机制**（怎么匹配、怎么问、怎么短路）= `check_*` 函数，稳定通用。
- 两者解耦，才能各自独立演进——这是可治理安全系统的根基。

---

## 🎤 一段话讲清这一章

> 「s02 的安全检查（safe_path）是长在每个工具内部的局部补丁，bash 这种能跑任意命令的万能工具根本关不住。s03 的做法是把安全从工具内部提到工具外部，做成一道统一的前置管线，插在『查表』和『执行』之间，循环只多一行 `if not check_permission: continue`。这道管线是三道闸门的漏斗：先过最便宜最严厉的硬禁止黑名单（直接拒），再过需要上下文的规则匹配（命中就升级），最后才是阻塞等人的人工审批——按成本排序、能拦就短路。规则本身是数据不是 if，所以加策略只加数据、机制不动，这叫策略与机制分离。它也暴露一个生产级议题：人工审批把『谁来批』硬编码成了面前的人，无人值守会卡死——正解是审批者可插拔、超时 default-deny。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**：横切关注点（安全/权限）要从「散落在工具内」抽到「统一的前置管线」；策略用数据表达、机制保持稳定。
- **记忆锚点**：三道闸门漏斗 = deny（直接拒）→ rule（命中升级）→ ask（问人），按成本排序短路。bash 关不住 → 必须前置统一管线。
