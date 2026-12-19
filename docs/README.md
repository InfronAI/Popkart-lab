# Document Navigation

This project currently focuses on **distilling 16ms native teacher and end-to-end neural teacher models from the i5gs original KSV**.

| What you want to know | Document Entry |
| --- | --- |
| How a replay becomes a controller | [Principle diagram](../README.md#how-the-i5gs-controller-learns) · [Training workflow](../README.md#reconstruct-and-train-a-teacher) |
| Core decisions for current teacher extraction, evaluation of training optimization scheme applicability, and pitfalls | [i5gs Teacher Extraction Decision Index](decisions/README.md) |
| KartSim 16ms determinism, 1587 three-profile audit, stacked keypress `29`/`61`, and drift acceleration mechanics | [Underlying Physics Baseline and Driving Mechanics](decisions/i5gs-physics-and-mechanics.md) |
| v2 full game two-lap native reconstruction, multi-start hardening, and 16ms closed-loop neural teacher | [Teacher Reconstruction v2 and 16ms Neural Teacher](decisions/i5gs-teacher-v2-reconstruction.md) |
| i5gs raw KSV per-lap metrics and teacher extraction principles | [i5gs Demonstration Baseline and Principles](i5gs-principles.md) |
| Environment setup, launching the workbench, and reproducing teacher reconstruction/neural teacher training | [Launch and Reproduce Experiments](reproduce.md) |
| Upstream KartSim upgrades, checkpoint compatibility, and isolated maintenance | [Maintenance Notes](maintenance.md) |
| Training lab interface, trial play, and real-time telemetry replay | [Workbench Records](workbench.md) · [Replay and Telemetry](replay-and-telemetry.md) |

## Search Research Records

Run `npm run history -- <keywords>` from the project root directory to search all Markdown decision and experiment records under `docs/` by combined keywords:

```sh
npm run history -- first corner stacked keypress drift
npm run history -- Fourier DAgger
```
