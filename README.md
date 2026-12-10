# circle-plugins

Circle 官方的 dsh 插件和 connectors。它们是 cordis 插件（和 dsh 自己的插件、DS Bot 同一种形态），
最终由 circle-agent 镜像里的 `@circle/dsh-bundle` 挂进 circle profile。整体架构见 [circle-docs/architecture.md](../circle-docs/architecture.md)。

## 部署和运行

插件打包在 agent 镜像里，不单独部署。启动整套（端到端加密）见 [circle-gateway 的 README](../circle-gateway/README.md#部署和运行)。改了插件之后，重建 agent 镜像并更新容器：

```bash
(cd ../circle-agent && docker build --build-context circle-plugins=../circle-plugins --build-context circle-gateway=../circle-gateway -t circle-agent:e2e .)
(cd ../circle-gateway && docker compose -f compose.e2e.yaml up -d)
```

不用 Docker 的测试：`pnpm install && pnpm test`。

## 已有的插件

| 插件 | 作用 |
|---|---|
| [`packages/gmail/`](packages/gmail/README.md)（`@circle/dsh-gmail`） | Gmail connector（**端到端模式还不能授权，只在 v1 可用**）：搜索、阅读、存草稿、发信、整理、移到垃圾箱；OAuth 授权由网关保管，容器只拿短期 access token；每个工具的权限由用户设（读取默认直接做，写入和删除默认先问） |
| [`packages/papers/`](packages/papers/README.md)（`@circle/dsh-papers`） | 论文阅读：多源找文献（Semantic Scholar / OpenAlex / arXiv）、把 PDF 收进工作区的文献库、按页读并在回答里标 `[p.N]`、存阅读笔记和中英对照译文。读 PDF 用镜像里的 poppler（`pdftotext`），是"插件依赖怎么装"定下来之前的临时做法 |
| [`packages/browser/`](packages/browser/README.md)（`@circle/dsh-browser`） | agent 的浏览器和网站密钥：打开网页、按引用操作、截图，按句柄把密钥填进绑定的网站。只是 circle-agent browserd 的薄客户端，模型看不到密钥值（见 circle-docs/browser-secrets.md） |
| [`packages/reminders/`](packages/reminders/README.md)（`@circle/dsh-reminders`） | 目标（用户的待办）和定时任务（agent 到点自己做的事）：列出、添加、修改 / 完成、删除，每条可以不带日期、带某一天或带具体时间，可以重复（每天 / 工作日 / 每周 / 每月）。带 `task` 的是定时任务：到点时网关让 agent 派一个 subagent 在后台做，做完向用户汇报。在 Circle 里列表存在 home（v1 是网关），客户端的「目标」「定时任务」两个面板读写同一份；带时间的提醒到点时网关让 agent 提醒用户。在普通 dsh 里存成本地 JSON 文件 |
| [`packages/feeds/`](packages/feeds/README.md)（`@circle/dsh-feeds`） | 动态：根据对话把用户画像整理进工作区的 `USER.md`（并放进系统提示词），按画像里的话题定时搜新闻、让模型挑选和写摘要，发到客户端的「动态」面板（小红书式瀑布流卡片，点开看详情）；也能由设备上的刷新按钮触发。新服务器的动态先放几条 Circle 的说明（网关放的）。agent 可以查看、发帖、立即刷新 |
| [`packages/github/`](packages/github/README.md)（`@circle/dsh-github`） | GitHub connector：动态、通知、搜索、仓库、读文件、issue/PR、安全警报（读取默认允许），开 issue 和评论（默认先问）。用户自己建 personal access token 粘贴到 Circle，circulus lab 不注册 GitHub App |
| [`packages/notion/`](packages/notion/README.md)（`@circle/dsh-notion`） | Notion connector：搜索、读页面、查数据库（读取默认允许），新建页面和追加内容（默认先问）。用户自己建 internal integration 粘贴 secret |
| [`packages/huggingface/`](packages/huggingface/README.md)（`@circle/dsh-huggingface`） | Hugging Face connector，只读：搜 Hub、看仓库、读模型卡和文件、列出自己的仓库。用户自己建 Read token |
| [`packages/recap/`](packages/recap/README.md)（`@circle/dsh-recap`） | 回顾：用户离开后，一个只能用「允许」的读取工具的 subagent 看 GitHub、Notion、Hugging Face、Gmail 和目标，写回顾发到对话（最近做了什么、要留意的、漏掉的、安全问题） |

## 计划中的插件

| 插件 | 作用 | 可参考 |
|---|---|---|
| 更多 connectors | Google 日历等；第三方服务可以按服务端下发的配置挂 MCP，加只读开关 | DS Bot `connectors/` |
| 记忆 | 长期记忆、每轮回顾、整理 | DS Bot `memory*.js` |
| context steward | 超长单会话：原地压缩或写交接说明 | DS Bot `parts.js`、`steward.js` |
| 校园场景 | NTU 登录、订座、选课提醒等 skills 和工具 | — |

## 仓库结构

pnpm workspaces，一个插件一个包，都在 `packages/` 下：

```bash
pnpm install
pnpm test        # 跑所有插件的测试
```

插件现在都没有第三方依赖，也没有互相依赖：几个插件共用的"找网关、带 agent 凭证"那十几行各自复制了一份（`gmail/lib/connectors.js`、`reminders/lib/store.js`、`feeds/lib/gateway.js`；token connector 共用的 `connector.js` 在 github、notion、huggingface 里各一份）。等"插件依赖怎么装"定下来（见下面的待定），再抽成共用包。

## 用户的插件设置（权限）

在 Circle 里，用户可以在客户端的 设置 → 插件 里关掉一个插件，或者给每个工具设 允许 / 先问我 / 不允许，和连接器的工具一样。设置存在 home（v1 是网关）里（`GET /v1/agent/plugins`），插件用 `lib/permissions.js` 读取并执行：

- 关掉的插件、设成「不允许」的工具，模型根本看不到
- 「先问我」每次都弹审批卡片，卡片上写明要做什么（比如"删除：「交报告」"）
- 「允许」的读取类工具直接执行；写入和删除类仍交给 Auto 审查，和没有这个设置之前一样

每个插件的 `TOOLS` 表（工具名、标题、`access`、默认权限）要和网关的 `gateway/src/plugins.ts` 一致，`reminders/test/permissions.test.js` 会对照检查。默认权限保持加设置之前的行为，只有删除目标或定时任务默认先问。

`permissions.js` 在 papers、reminders、feeds 和 recap 里各有一份、内容相同（同上面"没有共用包"的原因），改的时候几份一起改。不在 Circle 里（环境里没有网关地址）时这一层不起作用。

新插件要加进设置页：在网关的插件目录里加一项，在插件里加 `TOOLS` 表，用 `enforcePluginSettings` 返回的 `register` 注册工具。

已知：`pnpm test` 里 gmail、reminders 的 `node --test test/` 在 Node 24 上找不到测试（目录参数不再支持），要用 `node --test "test/*.test.js"`。这是原来就有的问题，这次没改。

## 约定

- 一个插件一个 npm 包，导出 cordis 插件（`name`、`inject`、`apply(ctx, config)`），在 `package.json` 里声明 `engines.dsh`。
- 先查 dsh 是否已有同类插件（dsh 有约 90 个），能用 patch 调整就不重写。
- 从 DS Bot 移植的代码要保留 Apache-2.0 版权声明并注明修改。

## 怎么进镜像（临时做法）

circle-agent 构建镜像时把本 repo 作为一个额外的构建上下文（`--build-context circle-plugins=../circle-plugins`，compose 里是 `additional_contexts`），
把每个插件（`packages/<名字>`）复制进镜像，用 `dsh plugin --profile circle add file:…` 装进 profile，再由 `@circle/dsh-bundle` 的 `cordis.patch.yml` 用 `insert` 挂上
（这些插件没有声明 `dsh.bundle`，dsh 只把它们装成普通依赖，不会自己挂载）。所以构建 circle-agent 镜像时，本 repo 要放在它旁边。

这是为了先跑通 Gmail 选的最省事的办法，不代表下面的待定项已经决定。

## 待定

- 包管理与发布：私有 npm registry，或镜像构建时直接从本 repo 安装（现在用的是后者的一个简单版本，见上一节）。
- 插件要依赖第三方包时怎么装（现在的 Gmail 插件没有依赖）。
