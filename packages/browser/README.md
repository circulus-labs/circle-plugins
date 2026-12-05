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
| `browser_handoff` | 请用户在 Circle 的“浏览器”面板里亲自操作一下（验证码、“确认是你本人”、手机验证、只有用户能选的东西）：对话里弹“需要你在浏览器里操作”卡片，调用一直等到用户点“完成”、在面板里交还或跳过。需要 `CIRCLE_GATEWAY_URL` 和 agent 凭证 |

## 审批

打开、查看、点击、输入、选择、按键、标签页、后退、滚动、截图、`secrets_list` 和 `browser_handoff` **不经过 dsh 的 Auto 审查**：插件在 `tools/pre-execute` 里排在 Auto 前面放行（名单是代码里的 `NO_REVIEW`，新加的工具默认要审查）。**`browser_fill_secret`、`secrets_request`、`browser_upload` 仍经过 Auto。** 不管是否经过 Auto，browserd 的规则都在：

- 付款一律拒绝，交给用户；
- 删除要第二次带 `confirm` 的点击；
- 发送、发布、提交类的写操作和上传，先弹审批卡片；只有刚填完同一条密钥的账号和密码、在那个简单登录表单上点“Submit / 提交”时放行一次；
- 设成“每次先问我”的密钥，填之前先弹审批卡片。

配置里写 `autoReview: true` 让全部工具都经过 Auto。

工具集合沿用 DS Bot 的 "refs" 浏览器插件（Apache-2.0，<https://github.com/Fei2411/DS-Bot>）；会话逻辑移植在 browserd 里。

## 用户接管

用户在“浏览器”面板里点画面就接管了浏览器（browserd 管，见 circle-docs/browser-secrets.md）。这期间除了 `browser_snapshot`、`browser_screenshot`、`browser_tabs` 列表和 `secrets_list`，其他工具都会收到“用户正在用浏览器”的报错，提示模型等用户交还或在对话里问。

## 测试

```bash
node --test test/
```

用一个假的 browserd socket 测：没有 socket 时不注册工具、工具调用和报错、审批卡片和带令牌重试、截图存成附件、按网站查登录、哪些工具跳过 Auto 审查。
