# @circle/dsh-papers

论文阅读：一个 dsh（cordis）插件。找文献、把 PDF 收进工作区里的文献库、按页阅读并在回答里标页码、存阅读笔记和中英对照译文。

从独立的 paper-agent（Python + Claude API + Streamlit）移植而来。那个版本把整份 PDF 直接交给 Claude，用 Claude 的 Citations 标页码；dsh 的模型只收文字，所以这里由插件按页抽出文字，每页前面标 `=== p.N ===`，再在工具说明里要求模型按 `[p.N]` 引用。

| 工具 | 作用 |
|---|---|
| `papers_search` | 同时搜 Semantic Scholar、OpenAlex、arXiv，合并去重；结果带年份、出处、被引次数、摘要和开放获取 PDF 链接 |
| `papers_load` | 把一篇论文收进文献库并给出第 1 页：工作区里的 PDF（比如用户发来的附件 `attachments/…`）、arXiv 编号或链接、PDF 直链，或文献库里已有的（`p2` 或标题里的词）。同一份 PDF 按内容识别，不会存两份 |
| `papers_read` | 按页读：`"5"`、`"3-7"`，一次最多 8 页、6 万字符，读不完会提示下一段从哪页开始 |
| `papers_library` | 列出文献库、笔记和译文 |
| `papers_save_note` | 存阅读笔记（Markdown），同名覆盖 |
| `papers_save_translation` | 存中英对照译文：一段原文（引用块）一段译文，同一篇论文按节追加到同一个文件 |
| `papers_translation_style` | 读翻译风格规范；翻译前先读 |

原来 system prompt 里的要求（精读按"一句话概括 / 问题与动机 / 方法 / 实验与结果 / 局限"五段、以原文为依据、术语首次出现保留英文、翻译流程）都写进了对应工具的说明里，不改 Circle 的 persona。

## 文件放在哪

默认在 agent 工作区的 `papers/` 下（`CIRCLE_WORKSPACE`，Circle 镜像里是 `/workspace`；不在 Circle 里时是当前目录）。插件配置 `workspace`、`dir` 可以改。

```
papers/
  library.json            文献库索引：id、标题、作者、年份、页数、来源、sha256
  pdfs/                   PDF 本身
  notes/                  阅读笔记
  translations/           中英对照译文
  translation_style.md    翻译风格：第一次用时从插件里的默认版复制过来，用户可以直接改
```

## 读 PDF：poppler

插件本身没有 npm 依赖（和本 repo 其他插件一样），抽文字用 poppler 的命令行工具 `pdfinfo`、`pdftotext`，由 circle-agent 镜像装 `poppler-utils`。

这是"插件要依赖第三方包时怎么装"（本 repo README 的**待定**）定下来之前最省事的做法，不代表已经决定。别的选择：pdf.js（`pdfjs-dist` / `unpdf`，纯 JS，要先定插件依赖怎么装）；或者把 PDF 渲染成图片交给有视觉能力的模型（图表、公式能看懂，费用高得多）。

已知限制：

- 扫描版 PDF 没有文字层，读出来是空的（工具会提示）；要 OCR 得另加
- 公式、表格只能拿到文字，排版可能乱；图看不到
- 页码是 PDF 的物理页（第几页），不是论文印在页脚的页码

## 找文献的 key

都是可选的。在 Circle 里，在客户端的 设置 → 插件 → 文献 里填：key 经网关存进 agent 容器的 dsh 凭证库（和模型的 key 一样，只能写入，界面上最多显示末 4 位，网关不保存），插件每次搜索时用 dsh 的 `credentials` 服务读取，填完马上生效，不用重启。

不在 Circle 里（普通 dsh）时，`credentials` 服务会退回读环境变量，所以设成环境变量也行。

（以前这里写的是"写进 circle-gateway 的 `.env`，compose 会交给 agent"：多供应商那次改动以后，compose 不再把 key 放进 agent 的环境变量，那种写法已经不起作用了。）


| 变量 | 作用 |
|---|---|
| `OPENALEX_API_KEY` | OpenAlex 的免费 key（openalex.org/settings/api）；没有就跳过 OpenAlex |
| `SEMANTIC_SCHOLAR_API_KEY` | 可选，Semantic Scholar 请求更稳定 |

## 开发

```bash
pnpm test     # 在 circle-plugins 根目录，或本目录下 node --test "test/*.test.js"
```

测试用假的 dsh 上下文、假 HTTP 和假 poppler，不需要网络。最后一个测试手写一份两页的真 PDF 交给真的 poppler，本机没装 `pdftotext` 时跳过（circle-agent 镜像里有）。

## 在 Circle 里：镜像到网关

容器环境里有 `CIRCLE_GATEWAY_URL` / `CIRCLE_CONNECTORS_URL` 和 agent 凭证时（和 `@circle/dsh-reminders` 一样），插件把文献库单向镜像到网关（`lib/mirror.js`）：论文信息、PDF、笔记和译文的全文，走网关 agent 入口的 `/v1/agent/papers/…`。客户端的"文献"面板读网关上的这一份，agent 离线时也能看。

- 插件启动时全量同步一次，之后加文献、存笔记、存译文时各推一次
- PDF 只在网关没有同一份时才传：网关对 `PUT /v1/agent/papers/:id` 的回答里带着它手上那份 PDF 的 sha256，和文献库里记的一样就跳过。插件不靠内存记"传过没有"，所以 dsh 重启（每次按"停止"都会重启）后的全量同步只是每篇一个小请求
- 推送失败只记日志，工具照常返回；下次启动时的全量同步会补上
- 工作区仍然是本体：网关上的只是给客户端看的副本，删工作区里的文件不会自动删网关上的（以后再做）

## 以后

- 对话里的 `[p.5]` 变成可以点的标签，点开"文献"面板里的 PDF 并跳到那一页
- 从工作区删文献时同步删网关上的副本
