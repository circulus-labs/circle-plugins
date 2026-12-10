# @circle/dsh-recap

回顾：用户离开一段时间（默认 2 小时，从最后一条消息算起）后，插件派一个**只能读**的 subagent 看用户最近的工作，写一份回顾发到对话里：最近做了什么、需要留意的、可能漏掉的、安全问题。每次离开最多一份。

只读是靠结构保证的，不是靠提示词：subagent 是插件里的一个模型循环，只能调用 `READ_TOOLS` 里列出的读取工具（GitHub、Notion、Hugging Face、Gmail 的读取工具和 `reminders_list`），而且只有账号已连接、用户把那个工具设成「允许」时才给。写入工具从不出现在它的工具列表里，模型硬要调用也会被拒绝。一次最多 12 轮工具调用。

| 工具 | 作用 | 默认 |
| --- | --- | --- |
| `recap_latest` | 读上一次回顾 | 允许 |
| `recap_run` | 现在就在后台回顾一次 | 允许 |

在 Circle 里：每 5 分钟问一次网关 `GET /v1/agent/activity`（最后一条用户消息、最后一次回顾、用户选的模型、时区），满足条件就跑，结果 `POST /v1/agent/recap`，网关存成对话里的 `recap` 事件并推送。用户可以在 设置 → 插件 → 回顾 关掉它。状态存在 `$DSH_HOME/circle-recap.json`。

配置（可选）：`idleHours`（默认 2）、`checkEveryMs`、`file`。
