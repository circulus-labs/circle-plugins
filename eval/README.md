# circle-eval

Circle 的评估工具，对应 Track 1（Personal Agent）的三个模块：

| 模块 | 评什么 | 对比 |
|---|---|---|
| A 收件箱分诊和截止日期 | 每封邮件要不要用户注意（action / ignore；Circle 不会自己回信，等回信的也算 action）；邮件和 PDF 附件里的日期能不能抽对：漏掉的、日期错的、编出来的分开数 | 同一个模型配简单提示词（baseline），以及改动前的 Circle（v0） |
| B 每日 Top 5 | 你对每天 5 条新闻的打分（盲评），以及三边都没有的重要新闻 | 同一个模型、同样的候选、简单提示词（plain），以及一个通用的科技新闻摘要（generic） |
| E 生活事务提醒 | 账单、续期、预约：提醒对的、漏掉的、多余的 | 同 A |

真实邮件、标注、打分、OAuth token 和失败案例都只放在 `data/private/`，不进 git。`results/` 里只有汇总数字（没有邮件内容），可以提交。

## 准备

```bash
cd eval
uv sync
echo 'OPENAI_API_KEY=…' > .env          # 或者每次加 --env-file <文件>
```

要有 `node`（≥ 20）和 `pdftotext`（poppler，读 PDF 附件用，和产品一样）。

## A 和 E：邮件

```bash
uv run circle-eval fetch --client-secret <Google OAuth 桌面应用 JSON> --until 2026-12-07   # 只读抽样，会打开浏览器授权
uv run circle-eval label                       # 标注页，先标 dev 再标 test
uv run circle-eval run-mail --split dev        # 三个系统：circle, baseline, v0
uv run circle-eval score-mail --split dev
# 只在 dev 上看错误、改规则。改完 Circle 的检查规则后不用重新调用模型：
uv run circle-eval resettle-mail
# 定稿之后，test 只跑一次：
uv run circle-eval run-mail --split test
uv run circle-eval score-mail --split test
```

### 抽样（事先定好，写进 manifest.json）

- `inbox`：收件箱最新的 50 封，排除 Gmail 的推广、社交、论坛分类。
- `deadline`：过去一年里含 deadline / due / 截止 / 提交 等词的 30 封（同样排除群发分类）。
- `admin`：过去两年里含 bill / invoice / renewal / expiry / appointment / 账单 / 续期 / 预约 等词的 30 封。
- 三层不重复；每层按 25% / 75% 随机分 dev / test（seed 6117）。PDF 附件每封最多 3 个、每个 ≤ 5 MB。

### 标注

标注页只显示邮件本身，看不到任何系统的输出。每封标：分诊（action / ignore）、日期条目（deadline / bill / renewal / appointment，日期，有写时间才填时间）、拿不准就勾「不确定」（不确定的不计分，单独报告数量）。规则写在标注页顶上：只标收到那天之后的日期；区间的截止取最后一天，预约取第一天。

真实邮件的第一版标注可以由另一个模型起草（不是被评测的模型，也看不到任何系统的输出），每条记 `labeledBy: "claude-draft"`；用户逐条审过、在标注页里改过的会去掉这个标记。报告结果时要写明标注是怎么来的，以及用户改了多少条。起草时的补充约定（`data/private/labels-review.md` 开头也写了）：

- 需要用户注意的都算 action：订座（图书馆、讨论室）、已报名的活动、上课、会议、课程公告、等回信的邮件。订座当天还没开始、或刚开始还要签到的，也记一条预约。
- 订阅算续期：收据上的计费周期结束日就是下次续费日。
- 可选活动、营销、职位推送算「不用管」，里面的报名截止不算事项。

### 系统

- `circle`：Circle 的抽取（`packages/gmail/lib/extract.js`）。一次模型调用给出分诊和带原文引用的日期条目，然后做确定性的检查：引用必须出自邮件或 PDF；日期按规则从引用里算（相对日期从收到那天算）；引用里没有日期时，模型给的日期必须在邮件里出现过，否则丢掉（不让模型自己做日期运算）；早于收到日的丢掉；时间必须在原文里出现过。
- `circle-raw`：同一次调用、检查之前的模型答案，用来看检查本身的作用（消融）。
- `baseline`：同一个模型、同样的邮件文本（含 PDF 文字），只问一句简单的问题，要求 JSON。
- `v0`：这次改动之前的 Circle 邮件监控（commit 041fdfb 的提示词原样保留）：只看发件人、标题、摘要，只回答要不要提醒，最多带一个截止日期。

### 指标（在看 test 结果之前定好）

- 分诊：准确率、macro-F1、混淆矩阵。「需要提醒」= 分诊不是 ignore，或者邮件里有日期条目（这就是邮件监控提醒的条件；v0 直接回答这一项），算 P / R / F1。
- 日期条目：每封邮件内先按同一天配对（同类优先），剩下的同类条目算「日期错」，再剩下的金标算「漏掉」，预测算「编出来的」（另外单列编在本来没有日期的邮件上的）。P = 配对 / 预测，R = 配对 / 金标。另报类别准确率、时间准确率、凭空加时间的次数。
- E 提醒：账单、续期、预约三类。用产品自己的提醒规则（`packages/gmail/lib/admin.js`）分别算金标和预测的提醒时刻：配对且提醒时刻相同算对；金标没有对的算漏；预测里不属于对的算多余。
- 失败的模型调用算答错，单独计数。
- 95% 区间：按邮件 bootstrap 2000 次（seed 6117）；Circle − baseline 的差是配对 bootstrap。
- 分组：按抽样层，按有没有可读 PDF。
- 失败案例：`score-mail` 把 Circle 在这个 split 上的每个错误连同初步原因（模型没抽到 / 被哪条检查丢掉 / 日期规则改了 / 编出来的）写到 `data/private/results/failures-<split>-<model>.md`。报告里至少挑 10 个，人工核对原因、去掉隐私信息再用。

## B：每日 Top 5

```bash
uv run circle-eval digest-day                  # 今天的三份 Top 5，存到 data/private/digest/<日期>.json
uv run circle-eval digest-day --day 2026-12-05 # 回看过去某天（见下面的局限）
uv run circle-eval rate                        # 盲评页
uv run circle-eval score-digest
```

至少 5 天。每天三份：

- `circle`：产品的流程，用插件自己的代码和提示词：近似重复合并（`dedupe.js`）→ 挑选（`pick.js`）→ 每日 Top 5（`digest.js`）。
- `plain`：同样的 USER.md 和同样的原始候选，一个简单的问题「今天该看哪 5 条」。
- `generic`：不个性化的摘要：当天就是 Google News 新加坡英文版 Technology 头条前 5 条；回看过去某天时是 Google News 按 "technology" 搜那天的前 5 条。

候选都来自 Google News（每个关注话题，那天往前一天的窗口）加上 USER.md 里的订阅源。产品里优先用 DeepSeek 搜索，评估里三边用同一个来源，比的是「挑」而不是「搜」。

打分页把三份合在一起按链接去重、打乱，只显示原标题、来源和摘要，看不出是谁挑的。1–5 分（5 = 今天必须看），最后写下你知道但这里一条都没有的重要新闻。计分：每份 5 条的平均分（缺的位置算 1 分）、4–5 分的条数；跨天取平均；Circle 对每个 baseline 逐天比胜负，平均分差按天 bootstrap。

## 样例数据

`data/sample/` 是编出来的 10 封邮件（没有真人和真账号）、它们的标注、`runs/fixture/` 里手写的预测（覆盖所有计分路径），和一份示例 USER.md。不用真实邮件就能把整个流程跑通：

```bash
uv run circle-eval score-mail --data sample --model fixture --split test   # 不调用模型
uv run circle-eval run-mail --data sample --split all                      # 调用模型，约 $0.005
uv run circle-eval score-mail --data sample --split all
```

## 诚实报告

- test 只在规则定稿后跑一次；所有调整只看 dev 和样例数据。结果不好也照报。
- 报告附上 `results/` 里的表、区间和分组；失败案例至少 10 个。
- 模型和价格：默认 `gpt-6-luna`（$0.10 / $0.50 每百万 token）；每次运行打印 token 和花费。

## 已知局限

- 邮件只有一个人的邮箱，每层几十封，区间会比较宽。
- B 的回看日期是事后打分，比当天打分容易受后来消息影响；报告里分开标出。订阅源只保存最近的内容，回看的日子几乎没有订阅源的候选。
- Reddit 经常对脚本请求返回 429，arXiv 的 RSS 周末是空的：取不到的订阅源会被跳过并记日志。
- 标题去重偏保守（宁可放过重复，也不把两条不同的新闻合并），换了说法的重复靠挑选时的模型避开。
- 「打开 / 跳过」的学习信号要靠真实使用积累，离线的 B 评估里没有（`recent` 为空）；它的效果只能在实际使用中观察。
