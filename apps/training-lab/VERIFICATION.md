# Local Verification Records

Date: 2026-11-30. Environment: macOS, Node.js 25.5.0, TensorFlow.js CPU backend.

## Automation and Build

- `kart-ai-lab/npm test`: **18 passed**. Covers configuration, GAE, termination and truncation, real physics reproduction, actual PPO gradient updates, Adam restoration, model rules, task lifecycle, Key protection, model interface simulation, KSV import/re-packaging/export, reference trajectory learning, and full HTTP flow.
- `kart-ai-lab/npm run check`: Resource checks, actual PPO updates, model serialization, and restoration passed.
- `KartSim/client/npm run typecheck`: Passed.
- `KartSim/client/npm run build`: Passed, completed Vite packaging and resource linking, pre-compression. Original project still has large code blocks prompting, deployment not executed.
- Web version `ready-replays`, `replay-file`, `replay-session`, `replay-selection`, `replay-observe` five groups of tests: **23 items passed**. Including my/other player/league replay original byte export, current session authentication, file import to launch viewer, failure recovery, and existing multiplayer replay regression.
- `node --check public/app.js` and related Git diff whitespace check passed.

Ran historical original version comparison test with existing `ghost-ksv-export.test.ts`, but the `KartSim/recovered/formatted/index.js` it depends on does not exist locally, so this item could not be executed; it was not counted as passed, nor were tests modified to mask missing resources.

## Actual Simulation and Independent Model Re-testing

Two sets of tasks: Village Highway, Car Model 373, Speed Gear 7, 2 laps, unified collision size, seed 42, route guidance 3, each trained for 8,192 steps. Recorded reference samples are from locally extracted native **two-player scene recordings**, not downloaded from online player accounts, nor impersonating real player test data.

After exporting the best model, start a new Node process, disable parameter updates, and re-run the full race with -0.4 / 0 / +0.4 meter start offsets:

| Model | 3 Race Times (sec) | Median (sec) | Completion Rate | Collisions |
| --- | --- | --- | --- | --- |
| Default Route Baseline | 154.032 / 154.160 / 154.160 | 154.160 | 3/3 | 7 / 6 / 5 |
| Native Recording Route Reference | 145.424 / 145.456 / 145.408 | 145.424 | 3/3 | 6 / 6 / 6 |

The reference model still uses recording routes and guidance priors; differences cannot be solely attributed to neural network training. This only verifies reproducible results for this configuration and does not imply faster speeds on other maps, vehicles, or in real games.

Detailed evidence:

- `output/verification-final/baseline/report.json`
- `output/verification-final/imitation/report.json`
- `output/verification-final/integration.json`
- `output/verification-final/baseline.ksv`
- `output/verification-final/imitation.ksv`
- `data/tasks/<ID>/episodes.jsonl`, checkpoints, and actual pose trajectories from the original task.

## Recording and Interface Verification

- Native v9 dual driver file successfully extracted 2 groups of 1,603 frame trajectories; after processing zero-moment placeholder frames, it can be used as a reference route. Decoded results after re-packaging are consistent frame-by-frame and field-by-field.
- Native v11 eight-driver file read successfully. Automated tests verify v12 AI export, bad files, oversized files, and decompression size limits.
- AI export uses actual car body poses collected every 16 ms, interpolated to KSV 100 ms time grids and includes the 7-second countdown required by the viewer. Position quantization error and quaternion precision were validated during testing.
- Exported complete AI best recording passed parsing by the actual web version `prepareReplaySession`, with map, car model, driver, and timeline intact.
- Browser actual click on the training tool's "Learn from this Driver", confirming map, reference driver, and compatible model linkage; opened actual trajectory replay, clicked "Export .ksv", then successfully imported the downloaded file into the replay library via the file selector.
- Using real web version menu resources and test replay card development verification page, actually clicked the export button on the "Other Replays" card and successfully downloaded `.ksv`. The test page does not access online player data; network export authentication is verified by simulated session tests.

## Verification Limitations

The local full game page is stuck at the loading entrance due to the account data service not being started. Therefore, **3D rendering playback joint debugging has not been completed on the full game page**; decoding, coordinates and poses, viewing sessions, native menu download interaction, and file read-back have been verified. It is necessary to start the web version's original account service and use "Single Player -> Replay -> Import Replay .ksv" for full screen review.

No real paid model connected: no user API Key. Request structure, authentication headers, error handling, and statistical analysis were tested using local simulated model interfaces. Actual Windows machines, full game training on all other maps, online account replay downloads, or online deployment were not tested.

## 2026-11-30 Online Release Verification

https://kartweb.app/ai-lab/ deployed, web-based replay export, import, and training lab entry points have been released synchronously. Added account isolation, session verification, concurrency limits, model request network restrictions, and pause/resume training race condition fixes. Final local tests: 21 passed; Linux production resource tests: 20 passed, 1 optional native sample missing skipped. Production build and 12 web replay tests passed, public network resources and build hash consistent, anonymous private interface returned 401. Browser confirmed online login page. Production test accounts or real paid model Keys not used; full 3D operations after login still require actual account verification.

Complete release, backup, rollback, and historical failure pinpointing records are stored in the maintainer's local operations directory `replay-transfer-20261130-142058/DEPLOYMENT.md`, not included in the application source code.

## 2026-11-30 Full Keypress and Result Viewing

- Training/evaluation added bypass recorder, does not modify physics source code or model rule fingerprints. Observations, results, and all poses under the same action are completely consistent with the simulation environment without the recorder.
- Added decision boundary, continuous nitro commands, old replay export rejection, JSON / CSV, independent model trials, concurrency rejection, and cross-account access testing. Local full suite: 25 passed, no failures or skips.
- Local actual task `mx38nv6v-fa2b5260`, Village Highway 2 laps, car model 373, seed 42, route guidance 3, 2,048 training steps; evaluation full completion 154,160 ms, 6 collisions, 2,409 decisions, last one lasted 48 ms.
- Browser actual click 5,632 ms operation pinpointing, directional keys ↑ / ← highlighted synchronously with recording; JSON / CSV downloads both have 2,409 rows, with consistent start/end times, keypresses, and driving commands per line.
- Replayed physics using action sequences exported from the browser, all per-frame poses are completely consistent with the original evaluation; validation not passed by replaying original coordinates. Evidence stored in ignored `output/controls-preview/verification.json`.
- Browser actually switched to best result and clicked "Model Trial", automatically returned the latest result; training steps remain 2,048, no JavaScript errors on the page. Keypress exports are always based on the current replay snapshot; KSV exports verify snapshot hash, rejecting downloads of new records from other games.
- Native player KSV still lacks original keypresses. This feature does not claim to restore player's original input, nor has it modified the online game's 3D viewer.
