# s11 · Error Recovery —— 章节教程

> 本教程讲清一件事:**生产环境里 API 错误是常态,不是异常——harness 必须在 LLM 调用外包一层分类恢复,让 agent 遇错能续跑而不是直接崩溃。** 三条恢复路径对应三种最常见故障:输出截断、上下文超限、临时过载。格言:错误不是终点,是重试的起点。

---

## 🌳 主干一句话

把 LLM 调用包在 **try/except + with_retry** 里,按错误类型走不同恢复路径,恢复后 `continue` 回循环开头;用 **RecoveryState** 跟踪升级/压缩/529/模型切换,防止无限重试。

```python
state = RecoveryState()
while True:
    try:
        response = with_retry(lambda: LLM(..., max_tokens, model=state.current_model), state)
    except prompt_too_long:
        if not state.has_attempted_reactive_compact:
            messages[:] = reactive_compact(messages); continue
        return  # 不可恢复
    if finish_reason == "length":          # Path 1: 8K→64K, 再续写最多 3 次
        ...
    # 正常: 工具执行 → 下一轮
```

---

## 🔬 核心代码精读（架构决策级,逐行看「为什么」）

### 1. RecoveryState:跨轮次跟踪恢复尝试

```python
class RecoveryState:
    def __init__(self):
        self.has_escalated = False              # max_tokens 是否已升到 64K
        self.recovery_count = 0                 # 续写次数
        self.consecutive_529 = 0                # 连续 529 计数
        self.has_attempted_reactive_compact = False  # reactive 只试一次
        self.current_model = PRIMARY_MODEL      # 可切 FALLBACK_MODEL
```

每种恢复都有**上限**,state 防止无限循环:升级一次、compact 一次、续写三次、退避最多 10 次。

### 2. 路径 3:429/529 — with_retry + 指数退避

```python
def with_retry(fn, state):
    for attempt in range(MAX_RETRIES):
        try:
            result = fn()
            state.consecutive_529 = 0
            return result
        except Exception as e:
            if "429" in msg:                     # 限流
                time.sleep(retry_delay(attempt))
                continue
            if "529" in msg or "overloaded" in msg:  # 过载
                state.consecutive_529 += 1
                if state.consecutive_529 >= 3 and FALLBACK_MODEL:
                    state.current_model = FALLBACK_MODEL
                time.sleep(retry_delay(attempt))
                continue
            raise   # 非瞬时错误 → 交给外层 handler
```

```python
def retry_delay(attempt, retry_after=None):
    if retry_after: return retry_after          # 服务端 Retry-After 优先
    base = min(500 * (2 ** attempt), 32000) / 1000
    return base + random.uniform(0, base * 0.25)  # 指数退避 + jitter
```

| 设计 | 架构含义 |
|---|---|
| 指数退避 | 429/529 是容量问题,立刻重试雪上加霜 |
| jitter | 避免多客户端同时重试造成「惊群」 |
| 连续 529 → fallback model | 主模型过载时降级到备用,而非无限等 |
| 非瞬时错误 re-raise | 分类处理:可重试 vs 需外层专门路径 |

### 3. 路径 2:prompt_too_long — reactive compact(一次)

```python
except Exception as e:
    if is_prompt_too_long_error(e):
        if not state.has_attempted_reactive_compact:
            messages[:] = reactive_compact(messages)  # 保留尾部 + 占位
            state.has_attempted_reactive_compact = True
            continue
        return  # 压过一次仍超限 → 不可恢复
```

s08 四层压缩是**预防**;reactive 是**应急**(API 已拒绝)。教学版简化为保留最后 5 条;生产 CC 会调 LLM 摘要再重试。**只试一次**——再 compact 通常不会更小。

### 4. 路径 1:finish_reason == "length" — 升级 + 续写

```python
if finish_reason == "length":
    if not state.has_escalated:
        max_tokens = 64000                      # 第一次:升档重试,不 append 截断内容
        state.has_escalated = True
        continue
    messages.append(assistant_truncated)
    if state.recovery_count < 3:
        messages.append({"role": "user", "content": CONTINUATION_PROMPT})
        state.recovery_count += 1
        continue
    return
```

| 阶段 | 策略 | 为何 |
|---|---|---|
| 首次截断 | 8K→64K,**不改 messages** | 可能只是输出预算不够,不必污染历史 |
| 64K 仍截断 | append 截断文 + 续写 prompt | 让模型从断点继续,最多 3 次 |
| 超限 | return | 续写无实质产出,应停止 |

### 5. 调用栈层次

```
with_retry          → 内层:429/529 瞬时错误,自动 sleep 重试
try/except (outer)  → 外层:prompt_too_long → reactive compact
finish_reason 检查   → 成功响应但输出截断 → 升级/续写
不可恢复            → 写 [Error] 进 messages,return(优雅退出)
```

**实现细节（不必精读,按需跳源码）:**
- s10 prompt 组装完整保留（`s11_error_recovery/code.py:67`）
- `is_prompt_too_long_error` 多模式匹配（`s11_error_recovery/code.py:230`）
- 生产 CC 有 13+ reason code;教学版聚焦三种最常见

---

## 📖 核心设计拆解（问题 → 机制 → 为何如此设计）

| 问题 | 机制 | 为何如此设计 |
|---|---|---|
| 529/429 直接崩溃 | with_retry + 指数退避 | 分布式系统瞬时故障是常态;等待比失败合理 |
| 输出话说一半 | max_tokens 8K→64K,再续写 | 先扩预算(无损),再续写(有损);不一上来就污染 messages |
| 压缩后仍 too long | reactive_compact 一次 | 应急比预防更激进;但重复 compact 无效 |
| 无限重试烧资源 | RecoveryState 各路径有上限 | 韧性 ≠ 死循环;要知道何时放弃 |
| 主模型持续过载 | FALLBACK_MODEL | 降级可用性优于完全不可用 |
| 错误怎么结束 | append [Error] + return | 不可恢复也要优雅退出,留痕给调用方 |

---

## 🧩 通用工程类比

| s11 概念 | 工程界的等价物 |
|---|---|
| with_retry + 退避 | 网络客户端 retry policy / gRPC 重试 |
| jitter | 随机退避防惊群 / AWS 指数退避 |
| fallback model | 熔断降级 / 多 AZ  failover |
| max_tokens 升级 | 动态 buffer 扩容 |
| continuation prompt | 断点续传 / 分片上传续传 |
| reactive compact | OOM 后的 emergency GC |
| RecoveryState | 有状态重试上下文 / circuit breaker 计数器 |
| 错误分类路由 | 异常 hierarchy + 不同 handler |

**与 s08 的分工:**

| | s08 Compact | s11 Recovery |
|---|---|---|
| 时机 | 调 LLM **前**,预防性 | 调 LLM **失败/截断后**,反应性 |
| 手段 | L1–L4 管线 | 升级 token / reactive / 退避 / fallback |
| 关系 | 预防为主 | 预防不够时的最后一道网 |

---

## 🎤 一段话讲清这一章

> 「s11 解决 agent 一碰 API 错误就崩的问题。生产里 429 限流、529 过载、输出截断、上下文超限都是常态,不是 bug。s11 把 LLM 调用包在 with_retry 和 try/except 里,分三条路:finish_reason 为 length 时先 max_tokens 从 8K 升到 64K 重试同一请求,还不行就 append 截断内容加续写 prompt,最多三次;prompt_too_long 时走 reactive compact 保留尾部再试,只试一次;429/529 走指数退避加 jitter,连续三次 529 可切 FALLBACK_MODEL。RecoveryState 跟踪每种恢复是否已用尽,防止无限重试。不可恢复时写 [Error] 优雅退出。这和 s08 预防性压缩互补:s08 在调用前腾地方,s11 在调用失败后再救。」

---

## 🧭 本章元规律 + 记忆锚点

- **元规律**:错误分类路由——不同故障不同恢复策略;每种策略有上限;瞬时错误重试,结构性错误降级或退出。
- **记忆锚点**:三条路径 = length(升级/续写) / too_long(reactive 一次) / 429|529(退避+fallback)。RecoveryState 防死循环。韧性 ≠ 无限重试。
