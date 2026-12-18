# i5gs Original KSV Demonstration Baseline and Teacher Refinement Principles

The sole demonstration target for this project is [village_R01_7.ksv](../experiments/highway/references/village_R01_7.ksv) (Village Highway forward, driver `i5gs`, Shadow Xun `1587 / zenithXUN`, Chinese server speed tier `7`, SHA-256 `ca6fc4b772723364167f272d98e77e9880684528cbc3b21495353561383a8c50`). The recorded time is `1:34.998`, interpolated by trajectory crossing `1:34.944`.

## Original Recording Per-Lap Overview

| Original recording observation | First lap | Second lap |
| --- | ---: | ---: |
| Estimated Lap Time | 47.950 seconds | 46.994 seconds |
| Average Horizontal Trajectory Speed | 266.34 km/h | 271.89 km/h |
| Drift Initiation Count / Cumulative Duration | 19 / 27.8 seconds | 18 / 28.4 seconds |
| EX Start Time (from lap start) | 16.70, 41.40 seconds | 15.55, 40.25 seconds |
| Identifiable Nitro Release Count | 2 (consecutive) | 3 (consecutive) |

## Teacher Refinement Core Principles (v2)

Detailed physical mechanisms and verification results can be found in [Underlying Physics Baseline and Driving Mechanisms](decisions/i5gs-physics-and-mechanics.md) and [Teacher Reconstruction v2 and 16ms Neural Teacher](decisions/i5gs-teacher-v2-reconstruction.md).

1. **Continuous Per-Corner, No Car State Reset**: First, pass the initial turn (start → first right turn 405m) for acceptance, then inherit the speed, slip angle, nitro stock, and slot from the previous segment's actual run via `--prefix` / `--prefix-trim`, and extend rolling to the second turn (730m) and the entire lap.
2. **Native 16ms Zero-Error Replay**: Teacher-output native keyboard masks must be replayed frame-by-frame by the official `createKeyboardDrive`, verifying position difference as `0.000000m`, zero collisions, and exporting native `.ksv` for visual verification.
3. **Explicit Distinction of Three Physics Profiles**: Strictly distinguish between stock `stock (3955.56)`, official pet main benchmark `pet800 (4755.56)`, and start-fit diagnostic profile `fitted / fittedGarage (5340)`, never mixing diagnostic parameters into the main benchmark.
4. **Full State Alignment, Not Just Total Time**: Simultaneously verify split times, trajectory position RMSE, signed slip angle correlation (to ensure reproduction of real `+51° → -46° → -58° → 0°` drifts and recoveries, not skipping the second drift), nitro/dual-acceleration alignment rate, and exit vehicle state and nitro stock.
5. **Multi-start Hardening + Clockless Spatial Encoding Neural Teacher**: Single center start button is sensitive to launch offset, requiring multi-start hardening to widen the safety corridor first, then training a 16ms closed-loop neural teacher using 60-dimensional multi-frequency Fourier track spatial encoding + Clean Tube-DAgger, and validating zero-collision pass rate on completely unseen independent Holdout offsets.
