# @circle/dsh-browser

agent 的浏览器和用户的网站密钥，作为 dsh 工具。它只是一层很薄的客户端：Chromium 和密钥都在 Circle 的 browserd 里（circle-agent `browserd/`），那是容器里另一个系统用户的进程，这个插件通过本机 socket（`$CIRCLE_BROWSER_SOCKET`）调用它。没有这个环境变量时（普通 dsh），插件不注册任何工具。设计见 circle-docs/browser-secrets.md。

## 工具

| 工具 | 作用 |
|---|---|
| `browser_open`、`browser_snapshot`、`browser_back`、`browser_scroll`、`browser_tabs` | 打开网页、拿 ARIA 快照（带元素引用）、后退、滚动、标签页 |
| `browser_click`、`browser_type`、`browser_select`、`browser_press` | 按引用操作页面。删除要第二次带 `confirm` 的点击；提交、发布、上传会先在客户端弹审批卡片；付款一律交给用户 |
| `browser_upload` | 从 `/workspace` 上传文件，先问用户 |
| `browser_screenshot` | 截图，作为图片附件给模型 |
| `secrets_list` | 某个网站有没有保存的登录（不传 `site` 就查浏览器当前页面所在的网站）：句柄、名称、绑定的网站。没有用户名和密码 |
| `browser_fill_secret` | 按句柄把用户名、密码或当前的两步验证码填进输入框。browserd 按元素所在 frame 的真实网址核对绑定的网站，不对就拒绝；模型看不到值，快照里显示成 `[secret:…]`。用户把这条设成“每次先问我”时先弹审批卡片 |
| `secrets_request` | 请用户填一份没保存过的登录：Circle 在对话里弹“需要登录信息”卡片，用户在设备上填写（可选保存）。调用一直等到用户提交或跳过（请求挂在 Circle 网关上，没有轮询），返回句柄；需要 `CIRCLE_GATEWAY_URL` 和 agent 凭证 |

## connector 优先

大部分网站的登录页都有机器人检测，这个浏览器去输账密基本会被拦。所以输入账密之前先看 Circle 有没有覆盖这个网站的 connector（网关的 `GET /v1/agent/connectors/for-site`）：

- `browser_open` 和 `secrets_list` 的结果前面加一段提示：已连接就让模型用 connector 的工具（比如 `gmail_search`），没连接就让模型请用户到 设置 → 连接器 连接，授权失效就请用户重新连接。
- 对这样的网站，第一次 `secrets_request` 不弹卡片，只返回这段提示；15 分钟内对同一网站再调一次才弹账密卡片（connector 做不到的事，比如改 Gmail 设置）。
- 没有 connector、网关里没有对应的 OAuth 应用、用户把 connector 的工具全设成"不允许"、或者网关太旧不认识这个接口（404）、5 秒内没回应时，一切照旧。

## 审批

打开、查看、点击、输入、选择、按键、标签页、后退、滚动、截图和 `secrets_list` **不经过 dsh 的 Auto 审查**：插件在 `tools/pre-execute` 里排在 Auto 前面放行（名单是代码里的 `NO_REVIEW`，新加的工具默认要审查）。**`browser_fill_secret`、`secrets_request`、`browser_upload` 仍经过 Auto。** 不管是否经过 Auto，browserd 的规则都在：

- 付款一律拒绝，交给用户；
- 删除要第二次带 `confirm` 的点击；
- 发送、发布、提交类的写操作和上传，先弹审批卡片；只有刚填完同一条密钥的账号和密码、在那个简单登录表单上点“Submit / 提交”时放行一次；
- 设成“每次先问我”的密钥，填之前先弹审批卡片。

配置里写 `autoReview: true` 让全部工具都经过 Auto。

工具集合沿用 DS Bot 的 "refs" 浏览器插件（Apache-2.0，<https://github.com/Fei2411/DS-Bot>）；会话逻辑移植在 browserd 里。

## 测试

```bash
node --test test/
```

用一个假的 browserd socket 测：没有 socket 时不注册工具、工具调用和报错、审批卡片和带令牌重试、截图存成附件、按网站查登录、哪些工具跳过 Auto 审查，以及 connector 优先：各种 connector 状态下给模型的提示、`browser_open` / `secrets_list` 带上提示、第一次 `secrets_request` 只返回提示而第二次才弹卡片、网关不认识查询接口时照旧。（Windows 上 Unix socket 不能监听，这些测试要在 Linux / macOS 或容器里跑。）
