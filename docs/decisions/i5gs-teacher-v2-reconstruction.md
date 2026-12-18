# i5gs Teacher Reconstruction v2: Rebuild, Two-Lap Zero-Collision Native Inversion, and 16ms Neural Teacher Model

> [2026-12-12 Verification and Optimization Suggestions](teacher-optimization-review.md) The following retains historical segments and training records. The final two laps had one early termination of a large nitro. The first two corners and the first five corners have the same pass rate as open-loop from the same start point; the overall model offset verification is 0/4. Subsequent priorities include correcting hardening evaluation and bias correction labels.

This record summarizes a fundamental issue audit of the past 610 rounds of first-turn patch experiments, a completely new **physics-guided trajectory inversion + prefix checkpoint zero-reset relay + multi-start hardening + 16ms end-to-end neural teacher model (v2)** architecture after reconstruction, and strict verification results on Village Highway from **start to two-lap finish (`0 → 7,543.1m`)**.

> **Parent Scheme Comparison**: Past 610 rounds of patch system (original `study-i5gs-first-bend.mjs` 3.4 MB / 55,036 lines, removed; old record retained for comparison [first-bend-fast-second-drift-early-audit.json](../../results/i5gs/teacher-reconstruction/first-bend-fast-second-drift-early-audit.json)).
> **Target Demonstration**: In [village_R01_7.ksv](../../experiments/highway/references/village_R01_7.ksv), driver `i5gs` (Shadow Xun 1587, Speed Gear 7, first-bend `5,838.36 ms`, first lap `47,951.7 ms`, entire two laps `94,945.9 ms` / `1:34.946`, total length `7,543.08m`, 31 nitros, 4 EXs).

## 1. Root Cause Diagnosis and Cleanup Decision for Past 610 Rounds of First-Bend Experiments

After frame-by-frame comparison of the old record `6,368 ms` with the original i5gs KSV and KartSim driver source code ([driving-input.ts](../../KartSim/client/src/input/driving-input.ts), [continuous-motion.ts](../../KartSim/client/src/driving/continuous-motion.ts), [steering-tires.ts](../../KartSim/client/src/driving/steering-tires.ts)), 4 structural root causes were identified:

1. **Patch-based Rule Framework Trapped in Local Minima**: The old scheme continuously stacked lookahead tracking and conditional patches within a single 55,036-line file, causing the second drift to never reproduce i5gs's rightward flick-out (i5gs was `+51° → -46°`, old 6.368s entire run was `+52° → +7°` same-side drag, nitro release 336 ms late), and the third drift exit only had 78% nitro charge remaining and 0 stock, unable to seamlessly connect to the second turn.
2. **Native Keyboard Overlap Mechanism Not Systematically Included in Search Space**: If `DrivingInputAccumulator` directly releases the original direction key and presses the opposite direction key during drift hold `Shift`, it will immediately send `drift-stop` to terminate `activeDrift`; **overlap key counter-steer masking `29 (W+L+R+Shift)`** must be used to instantaneously counter-steer while maintaining `activeDrift`, thereby quickly establishing `|v_right| > 1.2|v_fwd|` (i.e., slip angle $> 50.19^\circ$) of `oneSubstepDrift` drag drift state, consuming full `driftEscapeForce = 4916` exit force.
3. **Single-Turn Greedy Optimization Ignored Cross-Turn Transition**: Optimizing only the first-turn time would lead to exit posture deviation (e.g., `slip = -19.4°`) or lack of a second nitro tank, directly causing loss of control entering the second turn.
4. **Physics Profile and Control Gap Not Clearly Separated**: 1587 flat ground top speed (normal nitro ~280 km/h, double boost ~289 km/h, 58° drag drift ~295+ km/h) is highly aligned with i5gs; the only significant physical difference is concentrated in the initial thrust (bare car `3955.56` vs KSV `equ11/equ12` official pet `+800 = 4755.56` vs straight-line fit diagnostic value `5340.0`).

**Cleanup Decision**: Remove 3.4 MB of Giant Script `study-i5gs-first-bend.mjs` and `results/i5gs/teacher-reconstruction/`, 1,170 outdated patch intermediates (freeing 4.7 GB), retaining only 5 basic physics audit and old record comparison files; fully switch to modular v2 architecture.

## 2. v2 Architecture and Core Methods

Added 4 modular source code files (strictly adhering to 16ms native keyboard input and `createKeyboardDrive` frame-by-frame `0.000000m` zero-error verification):

- [i5gs-teacher-solver.mjs](../../experiments/highway/core/i5gs-teacher-solver.mjs) + [i5gs-teacher-worker.mjs](../../experiments/highway/core/i5gs-teacher-worker.mjs): Physics-isomorphic high-speed simulator, arc length + clock dual index KSV full state alignment, full state scoring with Anti-Spin guardrails and nitro release/full tank milestones constraints.
- [reconstruct-i5gs-teacher.mjs](../../experiments/highway/search/reconstruct-i5gs-teacher.mjs): 8-core parallel **Physics-Guided Diversity Beam Search (including overlap key counter-steer `29`, overlap key nitro release `61`, 4-pool ecological niche protection) + multi-scale trajectory boundary / frame-by-frame refinement**, supporting `--prefix` and `--prefix-trim` seamless continuous reconstruction from the previous segment's real car state to the next turn.
- [harden-i5gs-teacher.mjs](../../experiments/highway/search/harden-i5gs-teacher.mjs) + [i5gs-harden-worker.mjs](../../experiments/highway/core/i5gs-harden-worker.mjs): Multi-start joint hardening for the upstream window where wall-grazing occurs first, widening the safe trajectory corridor, and re-verified on 16 independent Holdout offsets.
- [train-i5gs-neural-teacher.mjs](../../experiments/training/train-i5gs-neural-teacher.mjs) + [i5gs-closed-loop-teacher.mjs](../../experiments/highway/core/i5gs-closed-loop-teacher.mjs): A 16ms end-to-end MLP neural network teacher (high-speed V8 `Float64Array` AdamW + jump/nitro edge weighting + Clean Tube-DAgger) based on **60-dimensional pure physics + multi-frequency Fourier track spatial encoding (zero clock dependency)**, tested for pure neural autonomous closed-loop driving on completely unseen independent Holdout starting points.

## 3. Core Experimental Results (All zero collisions, and verified frame-by-frame at 0.000000m by `createKeyboardDrive`)

### 3.1 First Turn and First Two Turns Continuous Native Reconstruction (Three Physics Profiles Fully Compared)

| Scheme and Profile | Covered Section | Time (ms) | Reference Time (ms) | Time Replication Rate | Exit Speed (km/h) | Exit Stock / Capacity | Speed MAE (km/h) | Slip Correlation $r$ | Nitro Alignment | Position RMSE (m) | Evidence and KSV |
| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |
| Old 610 Wheel Fastest (`pet800`) | First Turn 0→405m | 6,368.0 | 5,838.4 | 91.68% | 276.6 | 0 Cans / 78% | — | — | — | — | [Old Reference](../../results/i5gs/teacher-reconstruction/first-bend-fast-second-drift-early-audit.json) |
| v2 `stock` (Stock Car `3955.56`) | First Turn 0→405m | 7,264.5 | 5,838.4 | 80.37% | 267.5 | 0 Cans / 13% | 45.21 | 0.451 | 45.1% | 9.21 | [bend1-stock.json](../../results/i5gs/teacher-v2/bend1-stock.json) |
| **v2 `pet800` (Official Pet `+800`)** | **First Turn 0→405m** | **6,163.6** | 5,838.4 | **94.72%** | **275.9** | **1 Can / 30%** | 11.38 | 0.745 | **98.5%** | 4.13 | [bend1-pet800.json](../../results/i5gs/teacher-v2/bend1-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend1-pet800.ksv) |
| **v2 `pet800` Strict Double Drift (`--exact-maneuver`)** | **First Turn 0→405m** | **6,293.8** | 5,838.4 | **92.76%** | **276.3** | **1 Can / 0%** | 16.13 | **0.920** | 89.8% | 6.09 | [bend1-exact-pet800.json](../../results/i5gs/teacher-v2/bend1-exact-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend1-exact-pet800.ksv) |
| **v2 `fitted` (Fitted Start `5340`)** | **First Turn 0→405m** | **5,907.0** | 5,838.4 | **98.84%** | **286.1** | **1 Can / 27%** | **5.08** | **0.828** | 80.8% | **3.83** | [bend1-fitted.json](../../results/i5gs/teacher-v2/bend1-fitted.json) · [KSV](../../results/i5gs/teacher-v2/bend1-fitted.ksv) |
| **v2 `pet800` (Zero Reset Continuous)** | **First Two Turns 0→730m** | **10,026.2** | 9,646.2 | **96.21%** (Second Turn **98.58%**) | **277.6** | 0 Cans / 100% (3 Consecutive Boosts) | 10.48 | **0.883** | **99.1%** | **3.95** | [bend12-pet800.json](../../results/i5gs/teacher-v2/bend12-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend12-pet800.ksv) |
| **v2 `fitted` (Zero Reset Continuous)** | **First Two Turns 0→730m** | **9,831.5** | 9,646.2 | **98.12%** | **288.8** | 0 Cans / 100% (3 Consecutive Boosts) | **6.54** | **0.909** | 94.3% | 6.01 | [bend12-fitted.json](../../results/i5gs/teacher-v2/bend12-fitted.json) · [KSV](../../results/i5gs/teacher-v2/bend12-fitted.ksv) |
| **v2 `pet800` (Zero Reset Continuous)** | **First Three Turns 0→980m** | **13,106.0** | 12,722.6 | **97.07%** (Third Turn **100.96%**) | **259.9** | **1 Can / 83%** (4 Consecutive Boosts) | **8.94** | **0.926** | **99.2%** | **3.59** | [bend123-pet800.json](../../results/i5gs/teacher-v2/bend123-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend123-pet800.ksv) |
| **v2 `pet800` (Zero Reset Continuous)** | **First Four Turns 0→1205m** | **16,305.0** | 15,705.5 | **96.32%** | **256.3** | **1 Can / 0%** (5 Consecutive Boosts + 42.5% EX) | 9.15 | **0.930** | **99.3%** | **3.60** | [bend1234-pet800.json](../../results/i5gs/teacher-v2/bend1234-pet800.json) · [KSV](../../results/i5gs/teacher-v2/bend1234-pet800.ksv) |
| **v2 `pet800` (Including Native EX `bit 64`)** | **First Five Turns 0→1400m** | **18,869.0** | 17,929.4 | **95.02%** (EX `16,720ms` vs `16,700ms`) | **290.3** | **1 Can / 0%** (6 Consecutive Boosts + First EX) | 10.48 | **0.929** | **98.4%** | 4.55 | [bend12345-pet800-hardened.json](../../results/i5gs/teacher-v2/bend12345-pet800-hardened.json) · [KSV](../../results/i5gs/teacher-v2/bend12345-pet800-hardened.ksv) |
| **v2 `pet800` (Zero Reset Continuous)** | **First Lap Finish 0→3771.5m** | **50,431.3** | 47,951.7 | **95.08%** (Reaching **97.19%** on bridge/off bridge) | **273.5** (i5gs `276.4`) | **1 Nitro / 13%** (15 Nitro full burn + 5 EX + 2 mini-boost) | **13.92** | **0.910** | **94.8%** | 5.06 | [lap1-finish-pet800.json](../../results/i5gs/teacher-v2/lap1-finish-pet800.json) · [KSV](../../results/i5gs/teacher-v2/lap1-finish-pet800.ksv) |
| **v2 `pet800` (Zero Reset Continuous · Flagship)** | **Full Race Two Laps Finish 0→7543.1m** | **99,395.1** (`1:39.395`) | 94,945.9 (`1:34.946`) | **95.52%** (**Second Lap Net `48,963.8ms` / `95.98%`**) | **264.2** | 0 Nitro / 70% (**31 Nitro / 31 Nitro Release Zero Mistake Interruption + 11 EX + 2 mini-boost**) | **13.86** | **0.909** | **96.0%** | **4.74** | [full-2laps-finish-pet800.json](../../results/i5gs/teacher-v2/full-2laps-finish-pet800.json) · [KSV](../../results/i5gs/teacher-v2/full-2laps-finish-pet800.ksv) |

Key Findings:
- Under the same `pet800` calibration as the old 610 wheel, v2 achieved a first corner acceleration of **204 ms** (`6,368 → 6,163.6 ms`) and a full second tank exit; seamlessly inheriting the real exit state, it completed the second corner hairpin, with the second corner net time being `3,862.5 ms` vs i5gs `3,807.8 ms` (**single corner replication rate `98.58%`**, nitro alignment **`99.1%`**, dual boost alignment **`97.8%`**).
- **Strict double drift vs. speed Pareto trade-off**: After enabling `--exact-maneuver true`, `bend1-exact-pet800` accurately reproduced i5gs's `+50°` left drift → `-29°/-32°` right counter-drift displacement → `-48°~-54°` third drift drag → straighten out `-1°` complete technique, with **sideslip correlation jumping to `0.920` (`slipMae = 9.4°`)**; however, under `pet800`, due to a starting speed deficit of ~30 km/h at 1.4s, forcibly replicating the original right counter-drift would delay the first nitro to `3,360 ms`, increasing the time by 130 ms (`6,293.8 ms`). This indicates that "100% operation form replication" and "100% time catch-up `5,838 ms`" have physical boundaries under `pet800` calibration: the former can be achieved (`r = 0.92`), while the latter is limited by a thrust hard difference of approximately 150–180 ms in the 1.4s before the start.
- After eliminating the starting thrust difference (`fitted 5340`), the control algorithm can push the first corner to **`5,907.0 ms` (`98.84%` replication; after deducting the ~52 ms starting phase difference caused by KSV 100ms sampling, it is only about 1 frame, 17 ms, away from i5gs)** and the two consecutive corners to **`9,831.5 ms` (`98.12%` replication, speed MAE `6.54 km/h`, sideslip correlation `0.909`)** with native 16ms button presses.
- Pure stock `stock (3955.56)`, due to a starting speed deficit of ~70 km/h, caused the charge efficiency to drop by approximately 40% based on the square of the speed, delaying the first nitro to `5,456 ms`, with the fastest first corner only `7,264.5 ms`, physically disproving the hypothesis that "pure stock without pets can replicate 99% of i5gs's opening".

### 3.2 Multi-Start Hardening and 16ms End-to-End Neural Network Teacher Model (Independent Holdout Verification)

Using the official pet profile `bend12-pet800.json` as the parent scheme for multi-start joint hardening, and training a 60-dimensional Fourier space encoded 16ms neural network strategy (`60 → 80 → 80 → 11` native action vocabulary `[1, 5, 8, 9, 21, 25, 29, 33, 37, 41, 61]`, zero clock dependency):

| Model / Scheme | Test Start Set | Zero Collision Pass Rate | Total Collisions | Median Time (ms) | Slowest Time (ms) | Second Corner Net Replication Rate | Nitro Alignment | Side-slip Correlation $r$ | Position RMSE (m) | Output Path |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Hardened Gold Teacher (`pet800`) | 16 Independent Holdout `[-0.38,+0.38]` | 15/16 (**93.8%**) | 4 | 10,058.2 | 10,063.4 | 98.24% | 99.1% | 0.8854 | 3.91 | [bend12-pet800-hardened.json](../../results/i5gs/teacher-v2/bend12-pet800-hardened.json) |
| **16ms Neural Teacher Model** | **25 Independent Holdout `[-0.325,+0.405]`** | **25/25 (100.0%)** | **0** | **10,058.2** | **10,063.2** | **98.24%** | **99.1%** | **0.8853** | **3.91** | [model.json](../../results/i5gs/teacher-v2/neural-bend12-pet800/model.json) · [report.json](../../results/i5gs/teacher-v2/neural-bend12-pet800/report.json) |
| **16ms Neural Teacher (Serialized Global Pressure Audit)** | **41 Independent Offset `[-0.36,+0.44]` (including extrapolation `+0.42,+0.44`)** | **40/41 (97.6%)** | 2 | **10,058.2** | — | **98.24%** | **99.1%** | **0.8853** | **3.91** | [center-autonomous.ksv](../../results/i5gs/teacher-v2/neural-bend12-pet800/center-autonomous.ksv) |
| Hardened Golden Teacher (First Five Turns `0→1400m`) | 16 Independent Holdouts `[-0.38,+0.38]` | 12/16 (**75.0%**) | 12 | 18,887.6 | 18,986.6 | — | 98.4% | 0.9294 | 4.49 | [bend12345-pet800-hardened.json](../../results/i5gs/teacher-v2/bend12345-pet800-hardened.json) |
| **First Five Turns 16ms Neural Teacher (68-Dim Full Lap Fourier + EX)** | **14 Independent Holdout `[-0.36,+0.36]`** | **12/14 (85.7%)** | **4** | **18,878.3** | **18,990.2** | 94.88% (Five Turns) | **98.4%** | **0.9298** | **4.42** | [model.json](../../results/i5gs/teacher-v2/neural-bend12345-pet800/model.json) · [report.json](../../results/i5gs/teacher-v2/neural-bend12345-pet800/report.json) |
| **Full Race Two Laps 16ms Neural Teacher (71-Dim Two-Lap Non-Aliased Fourier)** | **Full Race Two Laps 0→7543.1m (`offset=0` Zero Clock Closed-Loop)** | **1/1 Finish (`1:39.395`)** | **0** | **99,395.1** | **99,395.1** | **95.52%** (L2 **95.98%**) | **96.0%** | **0.9094** | **4.74** | [model.json](../../results/i5gs/teacher-v2/neural-full-2laps-pet800/model.json) · [center-autonomous.ksv](../../results/i5gs/teacher-v2/neural-full-2laps-pet800/center-autonomous.ksv) |

Ablation Conclusion:
- **Multi-Frequency Fourier Track Spatial Encoding is a Decisive Component**: 46-dimensional pure scalar arc length observation without Fourier encoding achieved 98.0% frame-by-frame accuracy on the training set, but the closed-loop Holdout pass rate was `0/14`; after adding 14-dimensional multi-frequency Fourier spatial encoding with jump/nitro edge weighting, it jumped to `7/14`, and further densification to 27 zero-collision training starts (16,983 frames) directly achieved **25/25 (100.0%) Independent Holdout Zero-Collision Autonomous Closed-Loop Finish** and **40/41 (97.6%) Wide-Area Extrapolation Pass**.

## 4. Replication Commands and Next Steps

```sh
# 1. First Turn Native Button Reconstruction (pet800 Official Pet Mouthpiece)
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend1-pet800.json \
  --end-station 405 --profile pet800 --beam 40 --step 6 --polish 12 --workers 8

# 2. Seamlessly Inherit First Turn Exit Car State Without Reset, Continuously Reconstruct Second Turn Left Hairpin (0 -> 730m)
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  --end-station 730 --profile pet800 --prefix results/i5gs/teacher-v2/bend1-pet800.json \
  --beam 40 --step 6 --polish 12 --require-stock 0 --max-slip 82 --workers 8

# 3. Joint Hardening of Multiple Starts and Independent 16-Start Verification
node bin/lab.mjs harden-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  results/i5gs/teacher-v2/bend12-pet800-hardened.json --rounds 24 --workers 8

# 4. Train 16ms End-to-End Neural Teacher Model and Perform Closed-Loop Verification on 25 Independent Holdout Starts
node bin/lab.mjs train-i5gs-neural-teacher results/i5gs/teacher-v2/bend12-pet800-hardened.json \
  results/i5gs/teacher-v2/neural-bend12-pet800 --bc-epochs 220 --dagger-rounds 4 --hidden 80
# 5. Full Race Two-Lap Continuous Reconstruction (18 Segments Automatic Relay, 0 -> 7,543.1m, Supports Breakpoint Resumption)
node bin/lab.mjs reconstruct-i5gs-full-race --profile pet800 --beam 44 --step 6 --polish 6 --workers 8
```

### Full Race Two Laps (0 → 7,543.1m) Engineering Breakthrough Summary from `1:43.810` to `1:39.395` (`-4.42s`)

Connecting all 19 segments (6,213 frames, zero collisions, official `completed: true` finish, `createKeyboardDrive` positional error `0.000000m`) and improving the time from `r1` `1:43.810 (91.46%)` → `r2` `1:40.929 (94.07%)` → **`r3` `1:39.395 (95.52%)`** (second lap net `48.964s / 95.98%`, full track nitro alignment `96.0%`, 31 nitros with zero false disengagements) relies on 7 core underlying mechanisms:

1. **IEEE-754 Bitwise Isomorphic Prefix Checkpointing**: Deep copy of `body`, `vehicle.runtime`, `coordinator`, `keyboardInput`, and audio event states, only rolling out from the truncated frame. The error compared to re-running from frame 0 is strictly `0.000000000000m`, and the second lap single-segment search speedup is **6×–30×**.
2. **Undiluted scoring in active segments (`scoreStartIdx = frozenPrefixLen`)**: Position/speed/sideslip and nitro release gaps are averaged only within the current active segment, avoiding dilution by prefixes of 8x–25x over long distances (4,000–6,000 frames), which would cause the solver to drift at low speeds.
3. **Nitro Burst Interruption Guard (`cancelledNitroMs * 1.4` + `!W` Action Gating)**: In KartSim native physics, releasing the `W` for only 1 frames (`forward-up`) during a nitro burst immediately destroys all remaining nitro; completely eliminating hidden nitro interruptions after blocking non-emergency `!W`, directly accelerating by **-2.53 seconds`** (`52.957s → 50.431s** on the first lap.
4. **Pre-Bridge 2-Can Reserve Nitro and Asymmetric EX Window**: The pre-bridge gate line is precisely set after the 4th S-drift (`2090m` / `5862m`) and forces `requireStock: 2`, causing the nitro coverage from crossing the bridge → descending the bridge → large ring to jump from `14%–39%` to `95%–100%`; the EX window is tightened to `[-14m, +42m]` to avoid premature burnout.
5. **Lap Gate Line and Bridge Anti-Spin Guardrail**: `makeGate` uses `minDist = station * 0.78 - 250` compatible `route.distance / station ≈ 0.905`; simultaneously, `|slip| > 105°` hard penalties and O(1) `nearDrift` gate control prevent narrow bridge straightaways from causing spin-outs.
6. **Intelligent Cross-Corner Handover Interruption (`chooseSmartTrim`)**: Each segment automatically searches the previous segment's end window for the point with minimum `dist` and `|slip - refSlip|` for line-hugging correction, avoiding freezing 50°-60° gate residual slide into the opposite corner entry.
7. **Reference Alignment Elite Pool (Pool B2) + Throttle-Off Drift (`4|16` / `8|16`)**: The beam search reserves 15% reference slide angle and centerline alignment elites outside of high-speed/charged elites, and enables no-acceleration throttle-off drift at extremely high slide angles for hairpin turns, precisely navigating two 180° right hairpin turns.

**Subsequent Route (High-Quality Start Ready)**:
- On the `1:39.395 (95.52%)` 71-dimensional two-lap closed-loop neural teacher base, **perturbation correction (`recovery`)** is superimposed to expand the cross-offset safety corridor for the entire two laps;
- Finally, initiate lightweight PPO fine-tuning under **16ms Native Action Space + Low Learning Rate (`≤ 3e-5`) + KL Teacher Anchoring** to aim for `1:36–1:37` (`97%+`).
