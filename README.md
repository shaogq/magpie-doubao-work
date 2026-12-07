# Magpie 豆包工作插件（本地改进版）· Doubao Work Plugin

[`magpie-doubao-work`](https://github.com/3294798852/magpie-doubao-work) 的一个改进副本，为 [Magpie](https://github.com/yetone/magpie) 提供豆包工作供应商 `doubaowork`。

在 **上游 v0.6.5** 的基础上加了三样东西：

1. **服务端多轮续接** —— 豆包在服务端持有会话上下文，调用方不必每轮重发整段历史
2. **余额同步修复** —— 上游读不出豆包的金额（见下），额度面板一直显示「余额待同步」
3. **多一种自助登录** —— 在上游的浏览器登录之外，加了「粘贴 Cookie 登录」

上游的模型发现、文本对话、function 工具调用、流式输出、额度和签到能力全部保留。

## 安装

```sh
magpie plugin add github:<本仓库>
magpie plugin use github:<本仓库> doubaowork   # 若之前装的是上游插件
```

登录：面板「供应商 → 豆包工作 → 添加另一个账号」，可选浏览器登录或粘贴 Cookie。

## 与上游的差异

### 1. 服务端多轮续接

上游每个请求都是新会话（`need_create_conversation:true`），多轮上下文只能靠调用方把整段历史重发。

本副本让豆包在服务端持有上下文。

**为什么这样实现**：Magpie 网关只把标准字段交给供应商插件——请求里的自定义字段会被丢弃，助手消息只保留 `{role, content}`，响应里插件自定义的字段和响应头也会被剥掉。网关自己写着：`previous_interaction_id is not supported: magpie keeps no interactions. Send the whole conversation in input`。所以会话句柄无法穿过网关，能穿过去的只有整段对话。

实现是**插件侧记忆**（`native/conversation-memory.mjs`）：

- 插件记住「我开的那个会话在哪 + 当时的轮次原文」
- 下次请求进来，把调用方的历史与记住的轮次**逐字比对**（角色 + 文本 + 顺序完全一致）
- 命中即续接（`need_create_conversation:false`），**只发新增的那一条**，历史不再重发
- **比对必须严格**：不匹配就回退老路（整段重发），不猜。记忆按账号隔离，上限 64 条，插件进程重启即失效

**验证**：第一轮「记住数字 N」；第二轮只发「我刚才让你记的数字是多少？」→ 答 N。捕获上游实际收到的 payload 确认：第二轮**不含 N**、`need_create_conversation:false`、带服务端会话 id —— 答案只可能来自服务端上下文。

### 2. 余额同步修复

上游的金额解析把豆包返回的**带千分位逗号的字符串**（`"8,500"`）直接交给 `Number()` → `NaN` → 余额永远算不出来，面板一直显示「余额待同步」。同一个问题里百分比侥幸没中招（`used_percent` 不带逗号），所以看起来只有余额坏了。

修法：解析前剥掉分隔符；并改读豆包自己的 `quota_balance_overview`（有分类余额和总额）。

### 3. 多一种自助登录

上游只有浏览器登录。本副本在其基础上加了「粘贴 Cookie 登录」（浏览器登录仍保留）。

### 没有做的事

- **`reasoning_effort`**：豆包工作这批模型的目录里没有任何 effort 档位，只有 `deepThink`（模型身份）。没有档位可映射，不给猜的映射。
- 会话列表 / 删除 / 导出：不是模型供应商的职责。
- 本地文件与命令执行：Magpie 是模型网关，工具由调用方 agent 自己执行。

## 测试

```sh
node --test test/*.test.mjs      # 108 项（上游 86 + 本地 22）
```

## 来源与许可证

本仓库是 [`3294798852/magpie-doubao-work`](https://github.com/3294798852/magpie-doubao-work) v0.6.5 的改进副本。

上游的 **Magpie 集成部分采用 MIT 许可证**（`magpie/LICENSE`），本地改动沿用同一范围。**继承代码**（豆包原生协议、浏览器登录等，来自 [doubao-work-gateway](https://github.com/3294798852/doubao-work-gateway)）**上游未授予仓库级复用许可**，保留其原始来源与声明。

范围见 [LICENSE](LICENSE) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。上游原始说明见 [README.upstream.md](README.upstream.md)。
