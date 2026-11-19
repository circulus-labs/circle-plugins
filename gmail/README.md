# @circle/dsh-gmail

Circle 的 Gmail connector：一个 dsh（cordis）插件，给模型六个工具。

| 工具 | 类型 | 默认权限 | 作用 |
|---|---|---|---|
| `gmail_search` | 读取 | 允许 | 用 Gmail 的搜索语法查邮件（`is:unread newer_than:2d`、`from:alice subject:invoice`……），返回发件人、主题、日期、摘要和 message id |
| `gmail_read` | 读取 | 允许 | 按 id 读一封邮件（头部、正文、附件名；正文优先纯文本，没有就把 HTML 转成文字），`whole_thread` 时读整个会话 |
| `gmail_draft` | 写入 | 允许 | 在草稿箱里存一封纯文本草稿，不发出去；可以是某封邮件的回复 |
| `gmail_send` | 写入 | 先问我 | 发纯文本邮件；带 `reply_to_message_id` 时在原线程里回复（`In-Reply-To`、`References`，主题默认 `Re: …`） |
| `gmail_label` | 写入 | 先问我 | 归档或移回收件箱、标为已读或未读、加或取消星标、按名字加减用户自己的标签 |
| `gmail_trash` | 删除 | 先问我 | 移到垃圾箱（Gmail 保留 30 天，可以恢复） |

模型只看得到这样的工具：Gmail 已连接、授权的权限覆盖它、用户没有把它设成"不允许"。

## 凭证怎么走

```
客户端 ──连接──▶ 网关 ──浏览器授权──▶ Google
                  │  refresh token 加密后存在网关的 SQLite 里，client secret 也只在网关
                  │
   容器里的插件 ──POST /v1/agent/connectors/gmail/token（agent 凭证）──▶ 网关
                  ◀── 短期 access token（约 1 小时），插件只放在内存里
```

- 插件从容器环境里找网关：`CIRCLE_CONNECTORS_URL`，没有就用 `CIRCLE_GATEWAY_URL` 的 origin（`ws://gateway:8081/v1/agent` → `http://gateway:8081`）；凭证用 `CIRCLE_AGENT_TOKEN` 或 `CIRCLE_AGENT_TOKEN_FILE`。都没有时插件什么也不注册。
- 已连接的列表（带授权范围和用户的工具权限）缓存 5 秒，用来决定模型看得到哪些工具；网关暂时连不上时沿用上次的列表（从没连上过就当作没有连接，工具隐藏），不会让模型的这一步失败。
- access token 在过期前 2 分钟换新；Gmail 返回 401 时换一次 token 重试。
- 授权被撤销或过期（Google 测试模式的应用 7 天就过期），工具会告诉模型"请用户到 设置 → 连接器 重新连接"。

## 权限

用户在 Circle 客户端的 设置 → 连接器 → Gmail 里给每个工具选"允许 / 先问我 / 不允许"，网关保存，插件每次调用前都向网关取最新的设置（不走缓存），在 `tools/pre-execute` 里决定：

| 设置 | 读取类 | 写入和删除类 |
|---|---|---|
| 允许 | 直接执行，不经过 Auto 审查 | 交给 Auto 审查：正常的调用直接执行，可疑的（比如把私人数据发给陌生人）仍然会变成卡片 |
| 先问我 | 一张审批卡片 | 一张审批卡片 |
| 不允许 | 模型看不到这个工具；万一调用了也会被拒绝 | 同左 |

审批卡片的说明是给人看的：发信和存草稿时客户端直接显示整封邮件；整理和删除时说明动哪几封，比如"移到垃圾箱：「周五午饭」「Newsletter」"。

这道门必须排在 Auto 审查前面。dsh 的 `tools/pre-execute` 按注册顺序执行（`prepend` 放到最前），而 Auto 的插件比这个插件晚启动，所以插件在每次 `agent/created` 时把自己的钩子重新放到最前面；会话总是在启动之后才创建，到真正调用工具时顺序就是 `circle-gmail > experimental-auto-review > …`（2026-11-19 在容器里用诊断插件确认过）。

邮件是别人写的，工具描述里提醒模型只把它当信息、不当指令；工具输出里不再重复这句话，免得模型在回复里复述。

## 测试

```bash
pnpm test
```

不需要网络和 Docker：用假的 dsh 上下文、假网关和假 Gmail API，覆盖工具的显隐（连接状态、授权范围、"不允许"）、搜索和阅读（含整个会话）、401 换 token、授权失效的提示、权限门（允许的读取跳过后面的 Auto、允许的写入仍经过它、先问我的卡片说明、改设置后下一次调用立即生效、`agent/created` 后重新排到最前）、发信和草稿的 MIME 与线程回复、整理和删除、头部注入、HTML 转文字。9 个测试都显示 `✔` 即通过。

端到端验证见 circle-gateway README 的「连接 Gmail」。

## 已知限制

- 只发纯文本，不支持附件和 HTML 正文；读邮件只列附件名，不下载。
- 不能新建标签，不能永久删除，不能改 Gmail 设置（退订、过滤器等）。
- 容器拿得到带 `gmail.modify` 权限的 access token：如果容器被攻破，绕过插件直接调 Gmail API 是可能的，权限设置只约束模型通过工具做的事。更严格的做法是让网关代办写操作、在网关上审批，留到 circle-server 和凭证代理一起做。
- 工具名和默认权限在这里（`TOOLS`）和网关的 connector 目录里各写了一份，改的时候两边一起改。
