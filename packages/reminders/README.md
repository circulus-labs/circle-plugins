# @circle/dsh-reminders

用户的提醒事项（日程）：一个 dsh（cordis）插件，形态像 Apple 的提醒事项。每一条可以不带日期、只带某一天，或者带具体时间。

| 工具 | 作用 |
|---|---|
| `reminders_list` | 列出未完成的提醒（可选带上最近完成的、按关键词筛），每条带 id；开头写当前时间和时区，方便模型算"明天下午三点" |
| `reminders_add` | 一次加 1–50 条：`title`、可选 `notes`、可选 `due` |
| `reminders_update` | 改标题、备注、日期时间，或标为完成 / 未完成；空字符串清掉备注或日期 |
| `reminders_delete` | 彻底删除（完成一件事用 `reminders_update` 标完成，不是删除） |

`due` 的写法：`2026-11-25` 是某一天（不提醒）；`2026-11-25T14:00` 是用户本地时间（容器的 `TZ`，Circle 镜像是 `Asia/Singapore`）；带 `Z` 或 `+08:00` 就是那个确切时刻；`+10m`、`+2h`、`+1d` 是从现在起精确多久（"十分钟后"用这个，否则模型只能写到分钟，会提前几十秒）；空字符串清掉。

## 两种存储

**在 Circle 里**（容器环境里有 `CIRCLE_GATEWAY_URL` / `CIRCLE_CONNECTORS_URL` 和 agent 凭证，和 `@circle/dsh-gmail` 一样）：列表存在网关，插件通过网关 agent 入口的 `/v1/agent/reminders` 读写。

- 客户端的"日程"面板读写同一份列表（`/v1/reminders`），agent 离线或容器休眠时也能看、能勾选。
- 带时间的提醒到点时，网关在对话里记一条 `reminder_due`，再给 agent 发一条 `<circle-reminder>` 消息（agent 不在线就排在发件箱里，上线后送达），由 agent 用自己的话提醒用户。客户端在后台时，agent 的这条回复会变成系统通知。
- 改了时间的提醒会再提醒一次；已完成的不提醒；网关停机期间错过的，12 小时内的补发（消息里注明晚了），更早的不再提醒。

**在普通 dsh 里**：存在一个 JSON 文件里，默认 `$DSH_HOME/circle-reminders.json`，可以用插件配置 `file` 改。规则相同，但没有东西会在到点时提醒，工具描述里也会这样告诉模型。以后可以接 dsh 自带的 `dsh-schedule` 来做到点提醒。

## 开发

```bash
pnpm test     # 在 circle-plugins 根目录，或本目录下 node --test test/
```

测试用假的 dsh 上下文和假网关，不需要网络。网关一侧的行为（列表、实时推送、到点提醒）在 circle-gateway 的 `test/reminders.test.js` 里测。
