# AGENTS.md

给在本 repo 里工作的编程 agent 看的说明。

- 先读 README.md，再读 ../circle-docs/architecture.md 和 ../circle-docs/roadmap.md：Circle 是建在 dsh（DeepSeek Harness）之上的产品，dsh 是每个用户容器里的 agent 引擎，Circle 负责客户端、网关、服务端和少量 dsh 插件。
- 跨 repo 的接口（客户端协议、容器协议）以 circle-docs/architecture.md 为准；改接口要同步更新那里。
- README 里"待定"的技术选型由团队决定，不要自行选定后大规模搭骨架；先提出建议。
- 文档用中文；代码标识符和注释用英文。
- 不要把密码、key、token 写进代码、日志或测试。
- 改完代码要自己运行一遍并确认结果。
