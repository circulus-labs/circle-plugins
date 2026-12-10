# @circle/dsh-notion

Circle 的 Notion connector。用户在 Notion 里自己建一个 internal integration（notion.so/profile/integrations），把 secret 粘贴到 Circle，再在 Notion 里把要给 Circle 看的页面「连接」到这个 integration；circulus lab 不提供公共 integration。

| 工具 | 作用 | 默认 |
| --- | --- | --- |
| `notion_search` | 按标题搜页面和数据库 | 允许 |
| `notion_read_page` | 读页面属性和正文（Markdown） | 允许 |
| `notion_query_database` | 查数据库里的条目 | 允许 |
| `notion_create_page` | 新建页面 | 先问 |
| `notion_append` | 在页面末尾追加内容 | 先问 |
| `notion_edit_page` | 把页面里的某段内容换成新的（精确匹配原文） | 先问 |

页面正文的读写都走 Notion 自己的 Markdown 接口（`GET`/`PATCH /v1/pages/{id}/markdown`、`POST /v1/pages` 的 `markdown`，Notion-Version `2026-03-11`，`markdown_version: v2`，即 Notion-flavored Markdown），表格、代码块、callout、toggle、颜色和 mention 都由 Notion 解析，插件不再自己转换 block。搜索、属性和数据库查询仍用 `2022-06-28`，和网关校验 token 时一致。
