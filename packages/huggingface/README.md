# @circle/dsh-huggingface

Circle 的 Hugging Face connector，只读。用户在 huggingface.co/settings/tokens 建一个 Read token 粘贴到 Circle，Circle 才能看到用户的私有和 gated 仓库。

| 工具 | 作用 |
| --- | --- |
| `hf_search` | 搜模型、数据集、Spaces |
| `hf_repo` | 仓库概况：标签、license、下载量、文件列表 |
| `hf_read_file` | 读仓库里的文本文件（默认 README.md，即模型卡） |
| `hf_my_repos` | 用户自己和所在组织的仓库，最近更新的在前 |
