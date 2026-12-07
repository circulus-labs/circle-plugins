# @circle/dsh-feeds

动态：一个 dsh（cordis）插件。它做两件事：

1. **用户画像 `USER.md`**：放在工作区根目录。插件把它放进系统提示词（每一步都能看到，按文件修改时间缓存），大约每天一次根据新的对话、以及用户在「动态」里点赞和隐藏的内容重写它。用户可以直接改这个文件；agent 在用户说"记住我……"时也会用文件工具改它。
2. **动态（feed）**：每隔几个小时，或者设备上点了刷新，按 `USER.md` 里「关注的话题」搜新闻，让模型挑出最值得看的几条、写标题和摘要，连同文章的预览图发到网关；客户端的「动态」面板用瀑布流卡片展示。

两个后台任务都用用户在 Circle 里选的模型（网关 `GET /v1/agent/feeds/state` 给出），花的是用户自己的 key。

## USER.md 的格式

```markdown
# USER.md
Circle 根据对话整理，你可以直接改。

## 关于我
- NTU 数据科学硕士，在新加坡

## 偏好
- 回答用中文，简洁

## 关注的话题
- 加密货币预测 — crypto price prediction machine learning
- AI 安全 — AI agent security news

## 订阅
- r/LocalLLaMA — 本地大模型
- arxiv:cs.CL — NLP 论文
- https://simonwillison.net/atom/everything/ — Simon Willison

## 不感兴趣
- 娱乐八卦
```

「关注的话题」每行是 `- 话题 — 搜索词`（没有搜索词就用话题本身），最多取 8 个。「订阅」是用户自己要跟的信息源，最多 12 个：`r/<subreddit>`（当天的热门）、`arxiv:<分类>`、`youtube:<频道 id>`，或者任何 RSS / Atom 链接，`— 后面` 是话题名。订阅只由用户（或用户让 agent）改：模型重写 USER.md 时这一节原样放回。重写时模型被要求保留用户写的内容、不写密码 / key / 证件号 / 健康 / 住址等敏感信息、控制在 2500 字以内。模型在重写期间如果用户改了文件，这一轮放弃，用户的版本为准。

## 工具

| 工具 | 作用 |
|---|---|
| `feeds_list` | 列出最近的动态（默认不含被隐藏的），带点赞 / 隐藏标记 |
| `feeds_post` | 发 1–10 条到动态：`news`（带链接）或 `note`（比如定时任务的结果、邮件里的重要日期）；同一链接不会重复 |
| `feeds_refresh` | 现在就刷新一轮（约一分钟）；`reprofile: true` 先根据对话重写 `USER.md` |

新服务器的动态里先有 4 条 Circle 自己的说明（认识 Circle、动态怎么用等），是网关放的，不是这个插件。

和其他插件一样，用户可以在 设置 → 插件 → 动态 里关掉它或给每个工具设权限（`lib/permissions.js`）；关掉后后台任务也停。

## 后台任务（`lib/jobs.js`）

每 15 秒问一次网关（`GET /v1/agent/feeds/state`），决定要不要干活：

- **刷新**：有设备的刷新请求（`refreshRequestedAt` 晚于 `lastRefreshAt`），或者距上次刷新超过 6 小时（上次失败则 1 小时）。流程：每个话题用 dsh 的 `ctx.web.search` 搜 6 条（Circle 里是 DeepSeek 搜索；没配或失败时改用 Google News RSS）→ 去掉动态里已有的链接、超过 10 天的旧闻 → 各话题交错取最多 48 条候选 → 一次模型调用按好坏排序多挑一半（每次 8 条就挑 12 条），写标题、2–3 句摘要、话题和"为什么推荐给你"；同等好的内容优先新闻站、杂志和博客，少挑论文索引页、PDF 和论坛 → 并行打开这些文章，借用文章自己的头图（依次找 `og:image` / `twitter:image`、`<link rel="image_src">`、JSON-LD 里的 `image`、`<article>` 里第一张够大的图，跳过 logo、图标和 SVG）→ 留下 8 条：模型排第一的那条一定留，其余有图的优先，不够再按排序补 → `POST /v1/agent/feeds` → 上传已经抓到的图（`PUT /v1/agent/feeds/:id/image`，PNG/JPEG/GIF/WebP，≤ 3 MB）。没有图的条目，客户端把标题排成低饱和配色的文字封面。抓网页用如实的 User-Agent，挡自动访问的网站（比如 IEEE）拿不到图。开始和结束都向网关报告（`PUT /v1/agent/feeds/state`），失败时带错误码：`no_profile`（还没有画像或话题）、`no_model`、`search_failed`、`model_failed`、`failed`。
- **刷新里的新东西**：订阅源和话题搜索一起成为候选（只有全部来源都失败才算 `search_failed`）；按标题去掉近似重复（`lib/dedupe.js`：英文按词、中文按两字一组比较重合度，偏保守），同一个故事被几家报道时合并成一条并记下「also in」；已经推过的故事（记下原标题，保留 14 天）换了链接也不再推。挑选时模型还会看到用户打开过哪些、哪些放了一天以上没打开、每个话题的打开比例（客户端打开一条时报给网关，`openedAt`），多推用户真的会看的。
- **每日 Top 5**（`lib/digest.js`）：每天早上 8 点以后（用户时区）一次，从上一份之后进来的新闻里用一次模型调用挑最值得看的 5 条，标出哪条是昨天 Top 5 里某个故事的后续，作为一条 `note` 发到动态：「今日 Top 5 · 12月8日」，最后一行和昨天比较（几条新故事、几条后续、昨天哪些今天没有进展）。今天的 5 条存进 `$DSH_HOME/circle-feeds.json` 供明天比较。新闻少于 3 条就不发；失败一小时后再试。
- **画像**：还没有 `USER.md`，或距上次重写超过 24 小时，并且之后有足够的新对话（第一次 2 条用户消息，之后 6 条）。重写时也参考每个话题的打开比例和一直没打开的条目（弱信号：常被跳过的话题可以往后排或换更窄的搜索词，除非用户隐藏过或明说，不直接删）。还没有画像时每 2 分钟看一次（只读对话，不调模型，直到消息够了）；没画像时不自动刷新（只会失败），但设备上点了刷新会先试着写画像，写不成就报 `no_profile` 说明原因。点赞和隐藏只看新闻（`news`）：`note`（定时任务的结果、Circle 的说明）不代表用户想看什么新闻。对话从网关的 `GET /v1/agent/history` 读（只有用户和助手的文字），读到哪里记在 `$DSH_HOME/circle-feeds.json`。第一次写出画像后马上刷新一轮。

插件配置（`cordis.patch.yml` 里这一行的 `config`）可以改：`refreshEveryHours`、`retryAfterHours`、`profileEveryHours`、`profileMinMessages`、`firstProfileMinMessages`、`itemsPerRefresh`、`pollSeconds`、`digestHour`（默认 8，`null` 关掉每日 Top 5）、`timeZone`（默认容器的 `TZ`）、`model`（`{ provider, model }`，不用用户的聊天模型时）、`profile`（文件名，默认 `USER.md`）、`workspace`、`stateFile`、`background: false`（不跑后台任务）。

## 在普通 dsh 里

环境里没有网关地址时，只有 `USER.md` 那一半起作用：放进系统提示词，没有工具，也不跑后台任务（没有地方放动态）。

## 开发

```bash
pnpm test     # 在 circle-plugins 根目录，或本目录下 node --test "test/*.test.js"
```

测试用假的 dsh 上下文、假网关、假模型和假网页，不需要网络，不花 token。网关一侧（存储、去重、图片、刷新请求）在 circle-gateway 的 `test/feeds.test.js` 里测。
