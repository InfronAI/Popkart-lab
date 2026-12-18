# i5gs Teacher Refinement: Underlying Physics Baseline and KartSim Driving Mechanism

This document refines and retains the underlying physics baseline and KartSim driving source code mechanisms verified by actual testing, serving as the factual foundation for i5gs native 16ms teacher reconstruction and neural teacher training (excluding past 610 rounds of manual patch trial-and-error and disproven hypotheses).

## 1. 16ms Native Physics Deterministic Baseline

- **Cross-Implementation Frame-by-Frame Consistency** : Rerunning public practice car laps using local KartSim `c964a6e` physics source code and track resources (4,414 16ms physics steps, total time `1:10.624`) results in identical end XYZ values, with the 32ms collision aggregate count (22 times) perfectly matching the original record. Evidence: [public-practice-check.json](../../results/i5gs/teacher-reconstruction/public-practice-check.json).
- **High-Speed Solver and Native Driver Zero-Error Isomorphism** : Every native key sequence produced by the v2 solver ([i5gs-teacher-solver.mjs](../../experiments/highway/core/i5gs-teacher-solver.mjs)) is independently verified frame-by-frame by the official `createKeyboardDrive`, with a strict position difference of `0.000000m`.

## 2. i5gs Demonstration Target and 1587 (`zenithXUN`) Physics Calibration Audit

Target KSV: [village_R01_7.ksv](../../experiments/highway/references/village_R01_7.ksv) (Village Highway forward, car model `1587 / zenithXUN`, China server speed tier `7`, driver `i5gs`, KSV sampling interval 100ms, start clock `t = 7000 ms`).

| Attribute Name | Launch Thrust `startForwardAccelSpeed` | Nitro Duration / Modification | Source & Positioning |
| --- | ---: | --- | --- |
| `stock` (Stock) | `3955.56` | `3112 ms` (Stock) | p3553 CN `zenithXUN` 149 Garage Slots/Upgrades/Xun Parts Assembly All This Value ([launch-garage-loadout.json](../../results/i5gs/teacher-reconstruction/launch-garage-loadout.json)). |
| `pet800` (Official Pet Candidate) | `4755.56` | `3112 ms` (Native) | KSV Undecoded Slot `equ11=1` (`raccoonDog`) and `equ12=31` (`flyingFly`) are both provided in the Official Pet Catalog `+800` Launch Thrust ( [race-asset-builder.ts](../../KartSim/client/src/timeattack/race-asset-builder.ts#L142)). **Current Main Benchmark Attribute**. |
| `fitted` / `fittedGarage` (Diagnostic Fitting) | `5340.00` | `3112 ms` / `3542 ms` (1587 Fully Upgraded: Skill 4 + Factory Upgrade 503 + Part 30 Xun, `transAccelFactor +0.038`, `driftEscapeForce +480`, `dragFactor -0.00445`) | Equivalent starting thrust fitted to the i5gs straight start 200–1100ms speed curve, used to strip away starting thrust differences and individually test control algorithm ceilings ([opening-report.json](../../results/i5gs/teacher-reconstruction/opening-report.json)). |

**Key Physics Conclusions**:
1. **Straight road top speed and cornering dynamics are aligned**: 1587 is highly consistent with i5gs KSV under normal nitro (~280 km/h), dual boost (~289 km/h), and 58° drift (~295+ km/h); the main physical differences between the two are concentrated in **starting thrust** and **KSV 100ms sampling phase** (at `t=7000ms`, the car has already moved `0.10m`, with a clock phase offset of approximately `+50 ms`).
2. **Stock Car Cannot Replicate Start (Hard Physics Limit)**: `stock (3955.56)` start 1.1s only reaches `~211 km/h` (i5gs is `290 km/h`), as drift air collection efficiency is proportional to the square of lateral velocity, stock car's first nitro is forced to be delayed by about 2.6 seconds, first corner limit is only `7,264.5 ms` (80.37%). Similarly, under `pet800 (4755.56)`, only the first 1.4s of the starting straight is behind i5gs by about `150–180 ms` due to thrust limit, which cannot be eliminated by button presses.

## 3. KartSim Native Drift, Button Stacking, and Drift Boost Mechanics

Direct verification from KartSim source code ([driving-input.ts](../../KartSim/client/src/input/driving-input.ts), [continuous-motion.ts](../../KartSim/client/src/driving/continuous-motion.ts), [steering-tires.ts](../../KartSim/client/src/driving/steering-tires.ts)):

1. **Button Stack Counter-Steer Mask (`29 = W+L+R+Shift` / `61 = W+L+R+Shift+Ctrl`)**:
   - During `DrivingInputAccumulator` in `activeDrift`, if the original direction key is released and the opposite direction key is pressed, it will immediately issue `drift-stop` to forcefully interrupt the drift.
   - **You must first stack the opposite direction key (enter `29` or `61`)**, then release the original direction key as needed, to instantaneously reverse steering while maintaining `activeDrift = true`, achieving i5gs's "left flick `+51°` → right counter-steer interrupt `-46°`" and large-angle drift boost.
2. **Drift Boost Threshold `oneSubstepDrift` ($|slip| > 50.19^\circ$)**:
   - When `!activeDrift && !triggerPhase && |v_right| > 1.2 |v_fwd|` (i.e., slip angle greater than $\arctan(1.2) = 50.19^\circ$) is met, the physics sub-step automatically enters `oneSubstepDrift`, and the driving force jumps from normal `forwardAccel (2304)` to `driftEscapeForce (4916)`.
   - This directly explains why the third drift severely loses speed at a side slip angle of `-32°` (net drop `-44 km/h`), while locking at `-55° ~ -60°` allows it to double boost to `295.9 km/h`.
3. **Drift Initiation and Cooldown Window**:
   - `driftTrigTime = 200 ms`(12.5 physics frames) before the charge window is opened `driftGaugeWindow`, `triggerPhase` After the end, there is a `driftDecay = 400 ms` recovery period, so the actual effective connection interval between consecutive drifts is rigidly constrained by this physical window.
4. **Throttle Release Mini-Boost Window Out of Corner**:
   - A mini-boost can only be triggered by briefly releasing the throttle (1–2 frames) and then pressing it again when the physics state explicitly opens the mini-boost window; if the throttle is released prematurely before the window opens, it will simultaneously interrupt dual boost and cause significant speed loss.
