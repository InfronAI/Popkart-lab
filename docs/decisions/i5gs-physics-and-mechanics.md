# i5gs 教师提炼：底层物理基准与 KartSim 驱动机理

本文档提炼并保留经实测验证的底层物理基准与 KartSim 驱动源码机理，作为 i5gs 原生 16ms 教师重建与神经教师训练的事实底座（已剔除过往 610 轮手工补丁试错与已被证伪的假设）。

## 1. 16ms 原生物理确定性基准

- **跨实现逐帧一致**：使用本地 KartSim `c964a6e` 物理源码与赛道资源复跑公开练习车单圈（4,414 个 16ms 物理步，总用时 `1:10.624`），终点 XYZ 逐值完全一致，32ms 碰撞聚合数（22 次）与原记录完全吻合。证据：[public-practice-check.json](../../results/i5gs/teacher-reconstruction/public-practice-check.json)。
- **高速求解器与原生驱动零误差同构**：v2 求解器（[i5gs-teacher-solver.mjs](../../experiments/highway/core/i5gs-teacher-solver.mjs)）产出的每一条原生按键序列，均通过官方 `createKeyboardDrive` 独立逐帧复验，位置差严格为 `0.000000m`。

## 2. i5gs 示范目标与 1587（`zenithXUN`）物理口径审计

目标 KSV：[village_R01_7.ksv](../../experiments/highway/references/village_R01_7.ksv)（城镇高速正向，车型 `1587 / zenithXUN`，国服速度档 `7`，车手 `i5gs`，KSV 采样间隔 100ms，起跑时钟 `t = 7000 ms`）。

| 口径名称 | 起步推力 `startForwardAccelSpeed` | 氮气时长 / 改装 | 来源与定位 |
| --- | ---: | --- | --- |
| `stock`（裸车） | `3955.56` | `3112 ms`（裸车） | p3553 国服 `zenithXUN` 149 种车库/强化/迅部件装配全部为此值（[launch-garage-loadout.json](../../results/i5gs/teacher-reconstruction/launch-garage-loadout.json)）。 |
| `pet800`（官方飞宠候选） | `4755.56` | `3112 ms`（原生） | KSV 未解码装备位 `equ11=1`（`raccoonDog`）与 `equ12=31`（`flyingFly`）在官方飞宠目录中均提供 `+800` 竞速起步推力（[race-asset-builder.ts](../../KartSim/client/src/timeattack/race-asset-builder.ts#L142)）。**当前主基准口径**。 |
| `fitted` / `fittedGarage`（诊断拟合） | `5340.00` | `3112 ms` / `3542 ms`（1587 满改：技能 4 + 厂改 503 + 30 号迅部件，`transAccelFactor +0.038`、`driftEscapeForce +480`、`dragFactor -0.00445`） | 按 i5gs 直线起跑 200–1100ms 速度曲线拟合的等效起步推力，用于剥离起步推力差、单独检验控制算法天花板（[opening-report.json](../../results/i5gs/teacher-reconstruction/opening-report.json)）。 |

**关键物理结论**：
1. **平路极速与弯道动力已对齐**：1587 在普通氮气（~280 km/h）、双加速（~289 km/h）与 58° 拖漂（~295+ km/h）下与 i5gs KSV 高度一致；两者的主要物理差集中在**起步推力**与 **KSV 100ms 采样相位**（`t=7000ms` 时车已移动 `0.10m`，存在约 `+50 ms` 的时钟相位偏移）。
2. **裸车无法复刻开局（硬物理上限）**：`stock (3955.56)` 起步 1.1s 仅达 `~211 km/h`（i5gs 为 `290 km/h`），因漂移集气效率与横向速度平方成正比，裸车首罐氮气被迫推迟约 2.6 秒，首弯极限仅 `7,264.5 ms`（80.37%）。同理，在 `pet800 (4755.56)` 下，仅发车直线前 1.4s 即因推力上限落后 i5gs 约 `150–180 ms`，不可通过按键消除。

## 3. KartSim 原生漂移、叠键与拖漂加速机理

直接核验自 KartSim 源码（[driving-input.ts](../../KartSim/client/src/input/driving-input.ts)、[continuous-motion.ts](../../KartSim/client/src/driving/continuous-motion.ts)、[steering-tires.ts](../../KartSim/client/src/driving/steering-tires.ts)）：

1. **叠键反打掩码（`29 = W+L+R+Shift` / `61 = W+L+R+Shift+Ctrl`）**：
   - `DrivingInputAccumulator` 在 `activeDrift` 期间，若直接松开原方向键再按反方向键，会立即发出 `drift-stop` 强行中断漂移。
   - **必须先叠加反方向键（进入 `29` 或 `61`）**，再按需释放原方向键，才能在保持 `activeDrift = true` 的同时瞬时反向打舵，实现 i5gs 的“左甩 `+51°` → 右反甩断位 `-46°`”与大角度拖漂。
2. **拖漂加速阈值 `oneSubstepDrift`（$|slip| > 50.19^\circ$）**：
   - 当 `!activeDrift && !triggerPhase && |v_right| > 1.2 |v_fwd|`（即侧滑角大于 $\arctan(1.2) = 50.19^\circ$）时，物理子步自动切入 `oneSubstepDrift`，驱动力从普通 `forwardAccel (2304)` 跃升为 `driftEscapeForce (4916)`。
   - 这直接解释了为何第三漂在侧滑角 `-32°` 时严重掉速（净降 `-44 km/h`），而锁定在 `-55° ~ -60°` 时反而能双加速冲至 `295.9 km/h`。
3. **漂移起手与冷却窗口**：
   - `driftTrigTime = 200 ms`（12.5 物理帧）后才开启集气窗口 `driftGaugeWindow`；`triggerPhase` 结束后存在 `driftDecay = 400 ms` 恢复期，因此连续两漂的实际有效衔接间隔受此物理窗口刚性约束。
4. **出弯松油小喷窗口**：
   - 仅当物理状态明确打开可小喷窗口时，短松油门（1–2 帧）再踩下才能触发小喷；若窗口未开提前撤油，会同时打断双加速并造成显著掉速。
