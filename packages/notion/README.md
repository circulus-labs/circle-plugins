# @circle/dsh-notion

Circle 的 Notion connector。用户在 Notion 里自己建一个 internal integration（notion.so/profile/integrations），把 secret 粘贴到 Circle，再在 Notion 里把要给 Circle 看的页面「连接」到这个 integration；circulus lab 不提供公共 integration。

| 工具 | 作用 | 默认 |
| --- | --- | --- |
| `notion_search` | 按标题搜页面和数据库 | 允许 |
| `notion_read_page` | 读页面正文（转成文本） | 允许 |
| `notion_query_database` | 查数据库里的条目 | 允许 |
| `notion_create_page` | 新建页面 | 先问 |
| `notion_append` | 在页面末尾追加内容 | 先问 |
