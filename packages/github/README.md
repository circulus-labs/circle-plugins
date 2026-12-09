# @circle/dsh-github

Circle 的 GitHub connector。用户在 GitHub 上自己建一个 personal access token（推荐 fine-grained、只读），粘贴到 Circle（设置 → Connectors → GitHub）；circulus lab 不注册任何 GitHub App。token 由网关加密保存，插件每次向网关要（`POST /v1/agent/connectors/github/token`），不写进日志。

| 工具 | 作用 | 默认 |
| --- | --- | --- |
| `github_activity` | 最近的推送、PR、issue、评论 | 允许 |
| `github_notifications` | 通知：被提到、请你审查、CI 失败 | 允许 |
| `github_search` | 搜仓库、issue/PR、代码 | 允许 |
| `github_repo` | 仓库概况、最近提交和 CI | 允许 |
| `github_read_file` | 读文件或列目录 | 允许 |
| `github_issues` | 列 issue/PR，或读一个和它的评论 | 允许 |
| `github_security_alerts` | Dependabot、代码扫描、密钥扫描警报 | 允许 |
| `github_create_issue` | 开 issue | 先问 |
| `github_comment` | 在 issue/PR 下评论 | 先问 |

工具只在 GitHub 已连接时提供；每个工具的权限由用户在 Circle 里设（`deny` 的不提供，`ask` 一定弹卡片）。`lib/connector.js` 和 notion、huggingface 里的那份相同，改的时候一起改。
