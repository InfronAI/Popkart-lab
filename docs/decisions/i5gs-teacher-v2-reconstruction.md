# i5gs 教师重建 v2：推倒重构、整局两圈零碰撞原生反演与 16ms 神经教师模型

> [2026-12-12 复验与优化建议](teacher-optimization-review.md)　下文保留历史分段与训练记录。最终两圈按键有一次提前结束大氮。前两弯和前五弯与同起点开环的通过率相同，全程模型原偏移验证为 0/4。后续优先修正硬化评测与纠偏标签。

本记录总结对过往 610 轮首弯补丁实验的根本问题审计、推倒重构后的全新 **物理引导轨迹反演 + 前缀检查点零重置接力 + 多起点硬化 + 16ms 端到端神经教师模型（v2）** 架构，以及在城镇高速**从发车首弯到整局两圈完赛（`0 → 7,543.1m`）**上的严格复验结果。

> **父方案对照**：过往 610 轮补丁体系（原 `study-i5gs-first-bend.mjs` 3.4 MB / 55,036 行，已移除；旧纪录保留对照 [first-bend-fast-second-drift-early-audit.json](../../results/i5gs/teacher-reconstruction/first-bend-fast-second-drift-early-audit.json)）。
> **目标示范**：[village_R01_7.ksv](../../experiments/highway/references/village_R01_7.ksv) 中车手 `i5gs`（疾影 1587，速度档 7，首弯 `5,838.36 ms`，第一圈 `47,951.7 ms`，整局两圈 `94,945.9 ms` / `1:34.946`，全长 `7,543.08m`，31 颗氮气、4 次 EX）。

## 1. 对过往 610 轮首弯实验的根因诊断与清理决定

逐帧比对旧纪录 `6,368 ms` 与 i5gs 原始 KSV 及 KartSim 驱动源码（[driving-input.ts](../../KartSim/client/src/input/driving-input.ts)、[continuous-motion.ts](../../KartSim/client/src/driving/continuous-motion.ts)、[steering-tires.ts](../../KartSim/client/src/driving/steering-tires.ts)）后，定位出 4 个结构性根因：

1. **补丁式规则框架陷入局部极小值**：旧方案在 55,036 行单文件内不断叠加前视追踪与条件补丁，导致第二漂从未复现 i5gs 的右向反甩断位（i5gs 为 `+51° → -46°`，旧 6.368s 全程为 `+52° → +7°` 同侧拖蹭，放氮晚 336 ms），且第三漂出口仅剩 78% 集气、库存为 0，无法无缝衔接第二弯。
2. **原生键盘叠键机制未被系统化纳入搜索空间**：`DrivingInputAccumulator` 在漂移持 `Shift` 期间若直接松开原方向键再按反方向键，会立即发送 `drift-stop` 终止 `activeDrift`；必须使用**叠键反打掩码 `29 (W+L+R+Shift)`** 才能在保持 `activeDrift` 的同时瞬时反向打舵，进而快速建立 `|v_right| > 1.2|v_fwd|`（即侧滑角 $> 50.19^\circ$）的 `oneSubstepDrift` 拖漂态，吃满 `driftEscapeForce = 4916` 脱出力。
3. **单弯贪心优化忽略跨弯交接**：仅优化首弯用时会导致出口姿态偏斜（如 `slip = -19.4°`）或缺少第二罐氮气，直接导致第二弯入弯失控。
4. **物理口径与控制差距未分离清晰**：1587 平路极速（普通氮气 ~280 km/h、双加速 ~289 km/h、58° 拖漂 ~295+ km/h）与 i5gs 高度对齐；唯一显著物理差集中在起步推力（裸车 `3955.56` vs KSV `equ11/equ12` 官方飞宠 `+800 = 4755.56` vs 直线拟合诊断值 `5340.0`）。

**清理决定**：移除 3.4 MB 巨石脚本 `study-i5gs-first-bend.mjs` 及 `results/i5gs/teacher-reconstruction/` 下 1,170 份过时补丁中间产物（释放 4.7 GB），仅保留 5 份基础物理审计与旧纪录对照文件；全面切换至模块化 v2 架构。

## 2. v2 架构与核心方法

新增 4 个模块化源码文件（严格遵循 16ms 原生键盘输入与 `createKeyboardDrive` 逐帧 `0.000000m` 零误差复验）：

- [i5gs-teacher-solver.mjs](../../experiments/highway/core/i5gs-teacher-solver.mjs) + [i5gs-teacher-worker.mjs](../../experiments/highway/core/i5gs-teacher-worker.mjs)：物理同构高速仿真器、弧长+时钟双索引 KSV 全状态对齐、带防自旋护栏（Anti-Spin）与放氮/满罐里程碑约束的全状态评分。
- [reconstruct-i5gs-teacher.mjs](../../experiments/highway/search/reconstruct-i5gs-teacher.mjs)：8 核并行**物理引导多样性束搜索（含叠键反打 `29`、叠键放氮 `61`、4 池生态位保护）+ 多尺度游程边界/逐帧润色**，支持 `--prefix` 与 `--prefix-trim` 从上一段真实车态无缝连续向下一弯重建。
- [harden-i5gs-teacher.mjs](../../experiments/highway/search/harden-i5gs-teacher.mjs) + [i5gs-harden-worker.mjs](../../experiments/highway/core/i5gs-harden-worker.mjs)：针对最先发生擦墙的偏移上游窗口做多起点联合硬化，扩宽安全走线管廊，并在 16 个独立 Holdout 偏移上复验。
- [train-i5gs-neural-teacher.mjs](../../experiments/training/train-i5gs-neural-teacher.mjs) + [i5gs-closed-loop-teacher.mjs](../../experiments/highway/core/i5gs-closed-loop-teacher.mjs)：基于 **60 维纯物理+多频傅里叶赛道空间编码（零时钟依赖）** 的 16ms 端到端 MLP 神经网络教师（高速 V8 `Float64Array` AdamW + 跳变/放氮边沿加权 + Clean Tube-DAgger），在完全未见过的独立 Holdout 起点上检验纯神经自主闭环驾驶。

## 3. 核心实验结果（全部零碰撞，且经 `createKeyboardDrive` 逐帧 0.000000m 复验）

### 3.1 首弯与前两弯连续原生重建（三物理口径完整对照）

| 方案与口径 | 覆盖区段 | 用时 (ms) | 参考用时 (ms) | 时间复刻率 | 出口车速 (km/h) | 出口库存 / 槽量 | 速度 MAE (km/h) | 侧滑相关性 $r$ | 氮气对齐 | 位置 RMSE (m) | 证据与 KSV |
| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |
| 旧 610 轮最快（`pet800`） | 首弯 0→405m | 6,368.0 | 5,838.4 | 91.68% | 276.6 | 0 罐 / 78% | — | — | — | — | [旧对照](../../results/i5gs/teacher-reconstruction/first-bend-fast-second-drift-early-audit.json) |
| v2 `stock`（裸车 `3955.56`） | 首弯 0→405m | 7,264.5 | 5,838.4 | 80.37% | 267.5 | 0 罐 / 13% | 45.21 | 0.451 | 45.1% | 9.21 | [bend1-stock.json](../../results/i5gs/teacher-v2/bend1-stock.json) |
| **v2 `pet800`（官方飞宠 `+800`）** | **首弯 0→405m** | **6,163.6** | 5,838.4 | **94.72%** | **275.9** | **1 罐 / 30%** | 11.38 | 0.745 | **98.5%** | 4.13 | [bend1-pet800.json](../../results/i5gs/teacher-v2/bend1-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend1-pet800.ksv) |
| **v2 `pet800` 严格双甩（`--exact-maneuver`）** | **首弯 0→405m** | **6,293.8** | 5,838.4 | **92.76%** | **276.3** | **1 罐 / 0%** | 16.13 | **0.920** | 89.8% | 6.09 | [bend1-exact-pet800.json](../../results/i5gs/teacher-v2/bend1-exact-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend1-exact-pet800.ksv) |
| **v2 `fitted`（起步拟合 `5340`）** | **首弯 0→405m** | **5,907.0** | 5,838.4 | **98.84%** | **286.1** | **1 罐 / 27%** | **5.08** | **0.828** | 80.8% | **3.83** | [bend1-fitted.json](../../results/i5gs/teacher-v2/bend1-fitted.json) · [KSV](../../results/i5gs/teacher-v2/bend1-fitted.ksv) |
| **v2 `pet800`（零重置连续）** | **前两弯 0→730m** | **10,026.2** | 9,646.2 | **96.21%**（二弯 **98.58%**） | **277.6** | 0 罐 / 100%（3连喷） | 10.48 | **0.883** | **99.1%** | **3.95** | [bend12-pet800.json](../../results/i5gs/teacher-v2/bend12-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend12-pet800.ksv) |
| **v2 `fitted`（零重置连续）** | **前两弯 0→730m** | **9,831.5** | 9,646.2 | **98.12%** | **288.8** | 0 罐 / 100%（3连喷） | **6.54** | **0.909** | 94.3% | 6.01 | [bend12-fitted.json](../../results/i5gs/teacher-v2/bend12-fitted.json) · [KSV](../../results/i5gs/teacher-v2/bend12-fitted.ksv) |
| **v2 `pet800`（零重置连续）** | **前三弯 0→980m** | **13,106.0** | 12,722.6 | **97.07%**（三弯 **100.96%**） | **259.9** | **1 罐 / 83%**（4连喷） | **8.94** | **0.926** | **99.2%** | **3.59** | [bend123-pet800.json](../../results/i5gs/teacher-v2/bend123-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend123-pet800.ksv) |
| **v2 `pet800`（零重置连续）** | **前四弯 0→1205m** | **16,305.0** | 15,705.5 | **96.32%** | **256.3** | **1 罐 / 0%**（5连喷 + 42.5% EX） | 9.15 | **0.930** | **99.3%** | **3.60** | [bend1234-pet800.json](../../results/i5gs/teacher-v2/bend1234-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend1234-pet800.ksv) |
| **v2 `pet800`（含原生 EX `bit 64`）** | **前五弯 0→1400m** | **18,869.0** | 17,929.4 | **95.02%**（EX `16,720ms` vs `16,700ms`） | **290.3** | **1 罐 / 0%**（6连喷 + 首次 EX） | 10.48 | **0.929** | **98.4%** | 4.55 | [bend12345-pet800-hardened.json](../../results/i5gs/teacher-v2/bend12345-pet800-hardened.json) · [KSV](../../results/i5gs/teacher-v2/bend12345-pet800-hardened.ksv) |
| **v2 `pet800`（零重置连续）** | **第一圈完赛 0→3771.5m** | **50,431.3** | 47,951.7 | **95.08%**（上桥/下桥达 **97.19%**） | **273.5**（i5gs `276.4`） | **1 罐 / 13%**（15 氮全满烧 + 5 EX + 2 小喷） | **13.92** | **0.910** | **94.8%** | 5.06 | [lap1-finish-pet800.json](../../results/i5gs/teacher-v2/lap1-finish-pet800.json) · [KSV](../../results/i5gs/teacher-v2/lap1-finish-pet800.ksv) |
| **v2 `pet800`（零重置连续 · 旗舰）** | **整局两圈完赛 0→7543.1m** | **99,395.1** (`1:39.395`) | 94,945.9 (`1:34.946`) | **95.52%**（**第二圈净 `48,963.8ms` / `95.98%`**） | **264.2** | 0 罐 / 70%（**31 氮 / 31 放氮零误断 + 11 EX + 2 小喷**） | **13.86** | **0.909** | **96.0%** | **4.74** | [full-2laps-finish-pet800.json](../../results/i5gs/teacher-v2/full-2laps-finish-pet800.json) · [KSV](../../results/i5gs/teacher-v2/full-2laps-finish-pet800.ksv) |

关键发现：
- 在与旧 610 轮完全相同的 `pet800` 口径下，v2 首弯一次提速 **204 ms**（`6,368 → 6,163.6 ms`），并实现满第二罐出口；无缝继承真实出口状态跑通第二弯左回头，第二弯净耗时 `3,862.5 ms` vs i5gs `3,807.8 ms`（**单弯复刻率 `98.58%`**，氮气对齐 **`99.1%`**，双加速对齐 **`97.8%`**）。
- **严格双甩 vs 速度帕累托权衡**：开启 `--exact-maneuver true` 后，`bend1-exact-pet800` 真实复现了 i5gs 的 `+50°` 左甩 → `-29°/-32°` 右反甩断位 → `-48°~-54°` 第三漂拖漂 → 出弯回正 `-1°` 完整手法，**侧滑相关性跃升至 `0.920`（`slipMae = 9.4°`）**；但在 `pet800` 下因起步 1.4s 车速先天低 ~30 km/h，强行复刻原版右反甩会导致第一罐氮气推迟至 `3,360 ms`，用时增加 130 ms（`6,293.8 ms`）。说明“操作形态 100% 复刻”与“时间 100% 追平 `5,838 ms`”在 `pet800` 口径下存在物理边界：前者可达成（`r = 0.92`），后者受限于发车前 1.4s 约 150–180 ms 的推力硬差。
- 消除起步推力差（`fitted 5340`）后，控制算法在原生 16ms 按键下即可将首弯推至 **`5,907.0 ms`（`98.84%` 复刻；扣除 KSV 100ms 采样造成的 ~52 ms 起跑相位差后距 i5gs 仅约 1 帧 17 ms）**、两弯连续推至 **`9,831.5 ms`（`98.12%` 复刻、速度 MAE `6.54 km/h`、侧滑相关性 `0.909`）**。
- 纯裸车 `stock (3955.56)` 因起步速度低 ~70 km/h 导致充能效率按速度平方骤降约 40%，首罐氮气推迟至 `5,456 ms`，首弯最快仅 `7,264.5 ms`，从物理上证伪了“纯裸车无飞宠即可 99% 复刻 i5gs 开局”的假设。

### 3.2 多起点硬化与 16ms 端到端神经网络教师模型（独立 Holdout 复验）

以官方飞宠口径 `bend12-pet800.json` 为父方案进行多起点联合硬化，并训练 60 维 Fourier 空间编码 16ms 神经网络策略（`60 → 80 → 80 → 11` 原生动作词表 `[1, 5, 8, 9, 21, 25, 29, 33, 37, 41, 61]`，零时钟依赖）：

| 模型 / 方案 | 测试起点集 | 零碰撞通过率 | 总碰撞 | 中位用时 (ms) | 最慢用时 (ms) | 二弯净复刻率 | 氮气对齐 | 侧滑相关性 $r$ | 位置 RMSE (m) | 产物路径 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 硬化黄金教师（`pet800`） | 16 独立 Holdout `[-0.38,+0.38]` | 15/16 (**93.8%**) | 4 | 10,058.2 | 10,063.4 | 98.24% | 99.1% | 0.8854 | 3.91 | [bend12-pet800-hardened.json](../../results/i5gs/teacher-v2/bend12-pet800-hardened.json) |
| **16ms 神经教师模型** | **25 独立 Holdout `[-0.325,+0.405]`** | **25/25 (100.0%)** | **0** | **10,058.2** | **10,063.2** | **98.24%** | **99.1%** | **0.8853** | **3.91** | [model.json](../../results/i5gs/teacher-v2/neural-bend12-pet800/model.json) · [report.json](../../results/i5gs/teacher-v2/neural-bend12-pet800/report.json) |
| **16ms 神经教师（序列化广域压力审计）** | **41 独立偏移 `[-0.36,+0.44]`（含外推 `+0.42,+0.44`）** | **40/41 (97.6%)** | 2 | **10,058.2** | — | **98.24%** | **99.1%** | **0.8853** | **3.91** | [center-autonomous.ksv](../../results/i5gs/teacher-v2/neural-bend12-pet800/center-autonomous.ksv) |
| 硬化黄金教师（前五弯 `0→1400m`） | 16 独立 Holdout `[-0.38,+0.38]` | 12/16 (**75.0%**) | 12 | 18,887.6 | 18,986.6 | — | 98.4% | 0.9294 | 4.49 | [bend12345-pet800-hardened.json](../../results/i5gs/teacher-v2/bend12345-pet800-hardened.json) |
| **前五弯 16ms 神经教师（68 维全圈 Fourier + EX）** | **14 独立 Holdout `[-0.36,+0.36]`** | **12/14 (85.7%)** | **4** | **18,878.3** | **18,990.2** | 94.88%（五弯） | **98.4%** | **0.9298** | **4.42** | [model.json](../../results/i5gs/teacher-v2/neural-bend12345-pet800/model.json) · [report.json](../../results/i5gs/teacher-v2/neural-bend12345-pet800/report.json) |
| **整局两圈 16ms 神经教师（71 维两圈无混叠 Fourier）** | **整局两圈 0→7543.1m（`offset=0` 零时钟闭环）** | **1/1 完赛 (`1:39.395`)** | **0** | **99,395.1** | **99,395.1** | **95.52%**（L2 **95.98%**） | **96.0%** | **0.9094** | **4.74** | [model.json](../../results/i5gs/teacher-v2/neural-full-2laps-pet800/model.json) · [center-autonomous.ksv](../../results/i5gs/teacher-v2/neural-full-2laps-pet800/center-autonomous.ksv) |

消融结论：
- **多频 Fourier 赛道空间编码是决定性组件**：无 Fourier 编码的 46 维纯标量弧长观测虽在训练集达到 98.0% 逐帧准确率，但闭环 Holdout 通过率为 `0/14`；加入 14 维多频 Fourier 空间编码与跳变/放氮边沿加权后，跃升至 `7/14`，进一步加密至 27 个零碰撞训练起点（16,983 帧）后直接达成 **25/25（100.0%）独立 Holdout 零碰撞自主闭环完赛**与 **40/41（97.6%）广域外推通过**。

## 4. 复现命令与下一步路线

```sh
# 1. 首弯原生按键重建（pet800 官方飞宠口径）
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend1-pet800.json \
  --end-station 405 --profile pet800 --beam 40 --step 6 --polish 12 --workers 8

# 2. 无重置无缝继承首弯出口车态，连续重建第二弯左回头（0 -> 730m）
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  --end-station 730 --profile pet800 --prefix results/i5gs/teacher-v2/bend1-pet800.json \
  --beam 40 --step 6 --polish 12 --require-stock 0 --max-slip 82 --workers 8

# 3. 多起点联合硬化与独立 16 起点复验
node bin/lab.mjs harden-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  results/i5gs/teacher-v2/bend12-pet800-hardened.json --rounds 24 --workers 8

# 4. 训练 16ms 端到端神经教师模型并在 25 个独立 Holdout 起点闭环复验
node bin/lab.mjs train-i5gs-neural-teacher results/i5gs/teacher-v2/bend12-pet800-hardened.json \
  results/i5gs/teacher-v2/neural-bend12-pet800 --bc-epochs 220 --dagger-rounds 4 --hidden 80
# 5. 整局两圈连续重建（18 个分段自动接力，0 -> 7,543.1m，支持断点续跑）
node bin/lab.mjs reconstruct-i5gs-full-race --profile pet800 --beam 44 --step 6 --polish 6 --workers 8
```

### 整局两圈（0 → 7,543.1m）从 `1:43.810` 到 `1:39.395`（`-4.42s`）工程突破总结

打通全部 19 个分段（6,213 帧、零碰撞、官方 `completed: true` 完赛、与 `createKeyboardDrive` 位置误差 `0.000000m`）并将成绩从 `r1` `1:43.810 (91.46%)` → `r2` `1:40.929 (94.07%)` → **`r3` `1:39.395 (95.52%)`**（第二圈净 `48.964s / 95.98%`、全场氮气对齐 `96.0%`、31 颗氮气零误断氮）依赖 7 项核心底层机制：

1. **IEEE-754 逐位同构前缀检查点（Prefix Checkpointing）**：深拷贝 `body`、`vehicle.runtime`、`coordinator`、`keyboardInput` 与音频事件状态，仅从截断帧起向后推演，与从第 0 帧重跑误差严格 `0.000000000000m`，第二圈单段搜索提速 **6×–30×**。
2. **活跃段未稀释评分（`scoreStartIdx = frozenPrefixLen`）**：位置/速度/侧滑与放氮缺口仅在当前活跃段取均值，避免在长距离（4,000–6,000 帧）下被前缀稀释 8×–25× 导致求解器低速刷气。
3. **喷氮期零误断氮护栏（`cancelledNitroMs * 1.4` + `!W` 动作门控）**：发现在 KartSim 原生物理中喷氮期间松开 `W` 仅 1 帧（`forward-up`）会立刻销毁全部剩余大氮气；封堵非应急 `!W` 后彻底消除隐性断氮，仅第一圈便直接提速 **`-2.53 秒`**（`52.957s → 50.431s`）。
4. **桥前 2 罐备氮与非对称 EX 窗口**：将桥前门线精确设在第 4 次 S 漂结束后（`2090m` / `5862m`）并强制 `requireStock: 2`，使两圈过桥→下桥→大环氮气覆盖率由 `14%–39%` 跃升至 `95%–100%`；EX 窗口收紧为 `[-14m, +42m]` 避免提前烧干。
5. **跨圈双圈门线与桥面防自旋护栏**：`makeGate` 采用 `minDist = station * 0.78 - 250` 兼容 `route.distance / station ≈ 0.905`；同时以 `|slip| > 105°` 硬罚与 O(1) `nearDrift` 门控杜绝窄桥直道反甩自旋。
6. **智能跨弯交接截断（`chooseSmartTrim`）**：每段自动在上一段末尾窗口寻找 `dist` 与 `|slip - refSlip|` 最小的贴线回正点，避免把 50°–60° 过门残留侧滑冻结到反向弯入口。
7. **参考对齐精英池（Pool B2）+ 收油漂移（`4|16` / `8|16`）**：束搜索在高速/充能精英之外保留 15% 参考滑角与中线对齐精英，并在极高滑角发卡弯开放无加速收油漂移，精准通过两圈 180° 右发卡弯。

**后续路线（已就绪的高质量起点）**：
- 在 `1:39.395 (95.52%)` 71 维两圈闭环神经教师底座上叠加**扰动纠偏（`recovery`）**扩展全两圈跨偏移安全管廊；
- 最终在 **16ms 原生动作空间 + 低学习率 (`≤ 3e-5`) + KL 教师锚定**下启动轻量 PPO 微调，向 `1:36–1:37`（`97%+`）冲击。
