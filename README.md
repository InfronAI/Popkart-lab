# Popkart Lab

Popkart Lab is a local KartRider research workbench built on KartSim. Reconstruct keyboard inputs from a recorded race, train a neural controller to follow the demonstration, and inspect each run in a 3D replay with frame-by-frame telemetry.

[Documentation](docs/README.md) · [Experiment index](docs/decisions/README.md) · [Reproduction guide](docs/reproduce.md) · [Replay and telemetry](docs/replay-and-telemetry.md)

## Quick start

Install Node.js 22.15 or later, npm, Python 3, Git and Git LFS. From the repository root, run

```sh
./setup.sh
npm start
```

The setup script checks out the pinned KartSim revision, verifies track assets and installs dependencies. Open the [training dashboard](http://127.0.0.1:8790) or [import a replay](http://127.0.0.1:8790/#replays). Try the [i5gs demonstration](experiments/highway/references/village_R01_7.ksv) to compare speed, nitro charge, inventory and key presses while stepping through the race.

## How the i5gs controller learns

The replay gives the solver a racing line to follow. The solver tries different key combinations in KartSim to find a sequence that drives a similar line. That sequence becomes the **teacher**. The neural controller learns to choose a combination every 16 ms from the kart’s current state and a preview of the road ahead.

![A schematic of candidate paths through a corner and the observe, predict, simulate and update cycle.](docs/figures/i5gs-principle.svg)

## Village Highway experiments

Both experiments cover two laps at speed level 7. The times below come from local KartSim runs. The karts use different physics settings and input intervals.

| Demonstration | Physics profile | Input interval | Neural controller time | Verification |
| --- | --- | ---: | ---: | --- |
| [Light Knight Xun, 1636](docs/decisions/wr1636-teacher-reconstruction.md) | `stock-1636` | 8 ms | **1:31.296** | No hard collisions or divergent actions |
| [Shadow Xun, 1587](docs/decisions/i5gs-teacher-v2-reconstruction.md) | `pet800` | 16 ms | **1:39.395** | No collisions or missed nitro uses across 31 activations |

The [1636 runtime](experiments/highway/core/wr1636-runtime.mjs) reproduced all ten [reference runs](experiments/highway/references/world-records) from 1:31.296 to 1:31.552 with zero measured position error at six decimal places. The [training script](experiments/training/train-wr1636-neural-teacher.mjs) uses 90 Fourier features to distinguish the laps, a residual network with five output heads, Apple Accelerate and Clean Tube-DAgger. The controller matched the fastest reference and finished 3.650 seconds ahead of the i5gs demonstration.

The 1587 reconstruction carries the kart state from one corner to the next without resets. Its two-lap controller uses 71 inputs, including 20 Fourier features, and reached 95.52% of the demonstration pace. See the [physics comparison](docs/decisions/i5gs-physics-and-mechanics.md) for the differences between stock, pet-assisted and fitted settings.

## Reconstruct and train a teacher

![The i5gs workflow retries poor matches, carries accepted keys into each new corner, then hardens the sequence and trains and evaluates the controller.](docs/figures/i5gs-workflow.svg)

**Replay parity** checks that the [fast simulator and keyboard driver](experiments/highway/core/i5gs-teacher-solver.mjs) agree on the final position, velocity, crash count and boost events for the same inputs. **Driving fidelity** measures how closely that run follows the demonstration. A run can pass the first check and still take a corner too wide.

In the example below, the [solver](experiments/highway/search/reconstruct-i5gs-teacher.mjs) replays the accepted keys up to 405 m before searching toward 730 m. The second corner therefore starts with the speed, slip and nitro left by the first.

Run these commands from the project root. Use `npm run commands` for the full list.

```sh
# Reconstruct the first corner at 16 ms with the pet800 profile.
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend1-pet800.json \
  --end-station 405 --profile pet800 --beam 40 --step 6 --polish 12 --workers 8

# Carry the exit state into the second corner and continue to 730 m.
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  --end-station 730 --profile pet800 --prefix results/i5gs/teacher-v2/bend1-pet800.json \
  --beam 40 --step 6 --polish 12 --require-stock 0 --max-slip 82 --workers 8

# Improve robustness across starting positions and check 16 independent offsets.
node bin/lab.mjs harden-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  results/i5gs/teacher-v2/bend12-pet800-hardened.json --rounds 24 --workers 8

# Train the two-corner controller and evaluate it on 14 validation offsets.
node bin/lab.mjs train-i5gs-neural-teacher results/i5gs/teacher-v2/bend12-pet800-hardened.json \
  results/i5gs/teacher-v2/neural-bend12-pet800 --bc-epochs 220 --dagger-rounds 4 --hidden 80

# Reconstruct the full 7,543.1 m race in 18 resumable segments.
node bin/lab.mjs reconstruct-i5gs-full-race --profile pet800 --beam 44 --step 6 --polish 6 --workers 8
```

The [hardening step](experiments/highway/search/harden-i5gs-teacher.mjs) tests the key sequence on 16 held-out offsets. The [neural trainer](experiments/training/train-i5gs-neural-teacher.mjs) starts with collision-free runs that reach the gate. During Clean Tube-DAgger, it adds examples where the policy disagrees with the teacher within 1.5 m of the teacher’s path. It stops collecting labels for that run after a crash or once the kart leaves this region.

The trainer uses scores from its 14 validation offsets to select a checkpoint. To measure generalization, evaluate the chosen checkpoint on fresh offsets.

## Project layout

| Path | Contents |
| --- | --- |
| [bin](bin) | Experiment launcher and command discovery |
| [experiments](experiments) | Physics solvers, scoring, trajectory search, training and evaluation |
| [apps/training-lab](apps/training-lab) | Server, simulator interface, dashboard, driving controls and 3D replay |
| [tools](tools) | Asset preparation and research history search |
| [docs](docs) and [tests](tests) | Research notes, setup instructions and regression tests |

Setup creates `KartSim/` locally. The workbench stores recordings and tasks in `apps/training-lab/data/`. Generated models and replays live under `results/wr-1636/` and `results/i5gs/teacher-v2/`. Some experiment notes link to local outputs that are excluded from Git.

## Development

```sh
npm run commands
npm test
npm run check
npm --prefix apps/training-lab run build:ui
```

See the [development guide](AGENTS.md), [maintenance guide](docs/maintenance.md) and [workbench notes](docs/workbench.md).

[MIT License](LICENSE)
