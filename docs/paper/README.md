# Trajectory Optimization in KartRider

## Rank Reversals in Short-Horizon Search

**《跑跑卡丁车》轨迹优化研究——短时域搜索中的排序反转**

**Han Zheng** · Infron AI Lab · [andrew.zheng@infron.ai](mailto:andrew.zheng@infron.ai) · December 2026 · Research preprint

[Read the paper](main.pdf) · [LaTeX source](main.tex) · [Verification data and scripts](verification.zip)

This study examines the Urban Highway (城镇高速公路) time trial in KartRider (跑跑卡丁车). We use KartSim for local simulation and replay. The results have not been validated on the official PC client.

In a set of 44 runs, keeping the first 20 arrivals at a hairpin exit would have eliminated all six fastest finishers. Waiting until the first jump retained five. The paper examines when these rankings reverse and how to compare candidates with different amounts of boost remaining.

- **Section 4** examines a reversal in the order of 44 finishers and a controlled timing sweep of two short boosts.
- **Sections 5 and 6** separate agreement between replay implementations from recovery under changes in the starting position.
- **Section 7** measures the cost of selecting candidates at different points on the course. It also tests reserving places for candidates with different boost histories.
- **Appendices A–D** give the vehicle settings, sector measurements, reproduction commands and paired model results.

## Build the PDF

From the repository root with Tectonic installed, run

```sh
cd docs/paper
tectonic main.tex
```

Use `tectonic --only-cached main.tex` when the TeX resources are already cached. The figures are drawn in TikZ. The source uses the local report style [neurips_2026.sty](neurips_2026.sty) and the [BibTeX database](references.bib). The default preprint mode shows the author. The local style also has an anonymous preview mode. A conference submission needs the venue's official style.

The distributed PDF includes the Chinese game title in the abstract. When compiling with XeTeX, the source uses Fandol Song or macOS Hiragino Sans GB if available. Other builds retain the English game title.

## Check the results

After extracting the supplement, use Python 3 to recompute the main tables from the included measurements. This check needs no simulator or model weights.

```sh
review_dir=$(mktemp -d)
unzip -q docs/paper/verification.zip -d "$review_dir"
python3 "$review_dir/verification/tools/check_tables.py"
```

To replay the source trajectories, run the other checks described in the supplement's README from the Popkart-lab root. They require the existing track resources, inputs, dependencies and saved models. The supplement does not include those assets. Its manifest identifies the exact inputs and paper revision.

The two-lap result refers to an open-loop input sequence replayed locally. The learned stock-1636 controller uses WR01 as its primary teacher. The archive measures the results of particular search strategies and does not establish a global optimum or an online leaderboard position.
