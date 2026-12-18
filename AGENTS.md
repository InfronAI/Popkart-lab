# Popkart Lab Development Guide

This guide applies to the project root directory and its subdirectories. See [README.md](README.md) for entries to start the environment, browse the local workbench, and view the latest results.

Write code, comments, documentation, prompts and interface text in English.

## When Modifying Code

- Add training or evaluation commands to `experiments/training/` or `experiments/evaluation/`. Place Village Highway commands in `experiments/highway/search/`, `tuning/`, or `diagnostics/` according to their purpose. Commands in these directories are discovered automatically by filename; names must be unique. Reusable driving, solving, and scoring functions go in `experiments/highway/core/`, and cross-experiment tools in `experiments/shared/`.
- Use `node bin/lab.mjs <command> [arguments]` from the project root directory. Relative experiment output paths are interpreted according to the caller's working directory. When reading files distributed with the source code, use `import.meta.url` for relative positioning.
- The workbench interface is located at `apps/training-lab/src/`. Browser-side modifications go into `ui/dashboard/`, `ui/drive/`, or `ui/replay/` according to their purpose. Corresponding build artifacts are `public/app.js`, `public/drive.js`, and `public/telemetry-scene.js`.
- Workbench source code is maintained directly in `apps/training-lab/`, with KartSim providing physics and original assets. See [Maintenance Notes](docs/maintenance.md) for upstream upgrades, compatibility mapping, and isolated installations. New experiment results are written to `results/i5gs/teacher-v2/`, and workbench data defaults to `apps/training-lab/data/`.

## i5gs Teacher Refinement Specification (v2)

The sole current priority task is to distill 16ms native teacher and end-to-end neural teacher models from the i5gs original KSV (`experiments/highway/references/village_R01_7.ksv`, car model 1587, speed tier 7) corner by corner. Demonstration metrics are in [Driving Principles](docs/i5gs-principles.md), underlying physics mechanisms and three-profile definitions are in [Underlying Physics Benchmark](docs/decisions/i5gs-physics-and-mechanics.md), current latest results and reproduction commands are in [Teacher Reconstruction v2](docs/decisions/i5gs-teacher-v2-reconstruction.md).

- **Continuous Corner-by-Corner, No State Reset**: First, pass the current corner acceptance, then use `--prefix` / `--prefix-trim` to directly inherit the car speed, slip angle, nitro stock, and slot quantity from the previous segment's actual run to advance to the next corner. Whole-race search, old SFT/PPO, and contrastive learning remain paused.
- **Explicit Separation of Physics Profiles, No Physics Forgery**: Always clearly label `stock (3955.56)`, `pet800 (4755.56)` (official pet main benchmark), and `fitted / fittedGarage (5340)` (diagnostic start-up fitting upper bound). Do not mix diagnostic parameters into the main benchmark or simulator default configurations.
- **16ms Native Zero-Error Verification**: Every output native key sequence (including stacked key counter-steers `29` / `61`) must be independently frame-by-frame re-verified by the official `createKeyboardDrive`, confirming position difference is `0.000000m`, zero collisions, and retaining `.json` and `.ksv` artifacts.
- **Full State Acceptance and Closed-Loop Generalization**: Acceptance simultaneously checks split times, position RMSE, signed slip angle correlation, nitro/dual-nitro alignment rate, and exit car state; after passing a single start point, use `harden-i5gs-teacher` for multi-start point hardening and `train-i5gs-neural-teacher` (60-dim Fourier encoding + Clean Tube-DAgger) for acceptance on independent Holdout offsets with zero-collision closed-loop pass rate.

## Research Log

When generating reusable conclusions or new split milestones, update the corresponding document in `docs/decisions/` (specifying parent scheme, physics profile, quantitative metrics, evidence files, and scope of application), and synchronize updates to [Decision Index](docs/decisions/README.md). Keep logs concise and promptly clean up intermediate artifacts that have been falsified or are outdated. Use `npm run history -- <keyword>` to search existing logs.

## Verification Commands

| Modification Scope | Execute from Project Root Directory |
| --- | --- |
| Command discovery and backward compatibility | `npm run commands`, `node --test tests/project-layout.test.mjs` |
| Workbench or experiment code | `npm test` |
| Browser interface | `npm --prefix apps/training-lab run build:ui`, then open the affected page |
| Physics loading, training dependencies, model persistence | `npm run check` |

`npm run check` will report pass or skip according to local track resources. When recording verification results, separately state the checks performed and items skipped.
