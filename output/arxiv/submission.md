# arXiv 投稿信息草稿

仅供本地审核。尚未选择许可，未上传或提交。拟上传文件为 KartRider-arXiv.zip。

## Title

Trajectory Optimization in KartRider - Rank Reversals in Short-Horizon Search

## Authors

Han Zheng

## Affiliation

Infron AI Lab

## Contact

andrew.zheng@infron.ai

## Abstract

We study trajectory optimization for the Urban Highway time trial in KartRider using the KartSim simulator. Spending a boost early can leave less energy for a later climb. We examine how far the search must simulate each candidate before its advantage can be judged reliably. In a retrospective analysis of 44 completed runs, all 20 runs that used an extra boost on a bridge reached the next hairpin exit before the other 24. Every one of them finished later. Keeping the first 20 arrivals at the exit would have eliminated all six fastest finishers and cost 80 ms. Extending the rollout to the first jump retained five of the six. At the original exit, reserving ten places for each boost strategy retained three. A separate timing experiment found that 26 of 48 edits preserved both intended short boosts, yet only two also preserved the scheduled nitro use and refill. Together, these results suggest evaluating an edit through the next use of the resource it affects. Across the full search, the best verified input sequence reduced the two-lap time from 90.984 to 90.192 seconds.

## Comments

15 pages, 2 figures, 9 tables. Supplementary code and measurements included.

## 投稿前核对

- 建议主分类选 cs.AI（Artificial Intelligence）。论文的核心问题是在资源跨赛段消耗时，搜索算法如何确定评估范围和筛选候选轨迹。
- 由作者核实公开授权、论文署名、邮箱、代码及读数的公开范围，并决定[发布许可](https://info.arxiv.org/help/license/index.html)。期刊信息与 DOI 暂留空。
- 按 [TeX 投稿说明](https://info.arxiv.org/help/submit_tex.html)整理的压缩包包含主文、样式和参考文献。附带材料位于 [anc 目录](https://info.arxiv.org/help/ancillary_files.html)下的 verification 子目录。解压后在根目录运行 `python3 anc/verification/tools/check_tables.py` 可用附带读数复核表格。完整仿真另需项目资源与模型权重。
- 本地预览用 Tectonic 生成。正式投稿时核对 arXiv 生成的 PDF、页数、图表、文献和附件。若编译环境不支持中文字体，摘要会保留英文游戏名 KartRider，省略中文括注。
