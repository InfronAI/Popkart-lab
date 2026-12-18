# Kart AI Lab · Kart Racing Map Training Tool

Kart AI Lab runs locally or online with separate storage for each game account. It uses the vehicle physics and track assets from KartSim. The English dashboard supports PPO training, learning from player replays, resuming saved models and importing or exporting native `.ksv` files. You can configure the AI coach with your own API key.

## Online Usage

Entry: **https://kartweb.app/ai-lab/**. First, log in to **https://kartweb.app/** in the same browser, then open the training dashboard; alternatively, click **AI Training Lab** in the game's "Single Player → Replay". When the login expires, return to the game to log in again, then refresh the training dashboard.

Online also supports importing player `.ksv`, learning by driver, actual physics PPO training, paused continuation training, and model/AI recording export. Tasks, recordings, and models for different accounts are stored separately, and API Keys are only used for the respective accounts. Keys are stored in a restricted server directory (file permissions 0600), are not end-to-end encrypted, and are not returned to the browser; they can be cleared in API settings. Training can proceed without a Key; only tests and coach analysis will call your configured model.

- 1 training slot for the entire site; each account can run or queue up to 2 tasks simultaneously, retaining up to 50 tasks and 30 recordings.
- Online model interfaces require public network HTTPS / 443 port, and access to internal networks and cloud metadata addresses is prohibited; the local version still allows connection to local models.
- Online training data is independent of local data and will not automatically upload your local API Key, training history, or recordings.
- Service restarts will preserve models and pause tasks; after re-logging in, you can continue; after account sessions expire, interfaces will refuse access.

Deployment uses an independent `kart-ai-lab` service, proxied by `/ai-lab/`, listening only on the server's loopback address. Containers use unprivileged users, read-only code and resources, with 1 CPU / 2 GiB memory limits; data is located in `/var/lib/kart-ai/users/`, with directories distinguished by account identifier hashes. Existing game and account services do not require restarting. This production release uses an independent operations directory to store backups, configurations, and rollback records; this directory is not uploaded with the application source code.

## Local Startup

Requires Node.js **v22.15 or newer**, along with `client/` source code, dependencies, and `mirror/` actual resource files from the repository. Resources cannot be just Git LFS pointers.

```text
Popkart-lab/
├── KartSim/client/          # Web version and vehicle physics
├── KartSim/mirror/          # Original track resources (Git LFS)
└── apps/training-lab/       # Training stand source code, dependencies, data, and panel
```

After completing `./setup.sh` in the project root directory, launch by entering `apps/training-lab/`. On macOS, double-click **`start-training.command`** or run:

```bash
./start.sh
```

Windows Usage `play-train.bat`. The first launch will install the tool's dependencies., If dependencies are not yet installed on the web, first execute in `../../KartSim/client` Execute `npm ci`. Currently verified on macOS, Windows startup script not practically verified..

Open browser to **http://127.0.0.1:8790/**. Closing the terminal or pressing Ctrl+C will save checkpoints and pause training. You can resume by starting again. Use `PORT=8791 ./start.sh` if the port is occupied.

Can be configured in `.env` Settings `KARTSIM_ROOT`, `KART_AI_DATA`, `PORT` and `KART_AI_WORKERS`, format shown in `.env.example`. Defaults to a maximum of two local training threads, with no remote training nodes.. Also compatible with placing this directory next to `KartSim/` Adjacent, Other layouts can be explicitly configured. `KARTSIM_ROOT`.

## Web Client → Player Replays → AI → Web Client

1. In the updated **KartSim Web Client → Single Player → Replays**, select "My Replays", "League Replays", or "Other Replays". For "Other Replays", you can choose the track, speed, and mode.
2. Click **"Export .ksv"** in the top right corner of the driver card. Use the same login session and reading interface as when watching the replay to download the original file; no modification of the server interface is required. Replays that are not public, not saved, or cannot be read by the current account cannot be exported.
3. In this tool's **"Replay Learning → Import Player Replays"**, select the downloaded file. Supports KSV v8, v9, v11, v12, with a maximum single file size of 8 MB. For multiplayer files, you can choose one driver to learn from.
4. Click **"Learn This Driver"**, confirm the lap count, car model, and budget, then start training. If the original car is not in the training car list, the current training car will be retained; the lap count is specified by the user and not guessed from the file's performance.
5. In the task's **"View Results"**, the actual simulated trajectory, completion status, time, progress, and collisions are directly displayed. By default, the most recent one is shown (final evaluation after training ends); you can also switch to the best completion. **"Export Replay .ksv"** below downloads the currently selected game; unfinished games will be clearly marked; when records are updated, you will be prompted to refresh first to avoid the replay not corresponding to the page buttons.
6. Go back to the web client's **"Single Player → Replays → Import Replay .ksv"** to enter the existing 3D viewer. Temporary viewing will not overwrite personal records or submit rankings. This entry currently views the first driver in the file; the training client can learn from all drivers in the file separately.

The replay library also provides:

- **Trajectory Data JSON**: Exported per driver with timestamp, world coordinates, quaternion, and status bits, for further training or analysis.
- **Original .ksv**: The received file preserved byte-for-byte.
- **Repackaged .ksv**: Repackaged using the same codec as the web client, preserving all drivers, equipment, and trajectories; recalculates checksum information.

The new web client entry points are in `KartSim/client/src/timeattack/ready-replays.ts` and `ui/main-menu-view.ts`. The replay entry point in the web client is released with this online version. The local web client still requires the original account data service; the local training tool itself does not need this service, and the online training platform uses game accounts to verify identity.

## Training Results and Full Input Log

After training is complete, the current task automatically opens the last evaluation; click **"View Results"** to rewatch at any time. The top-down trajectory supports playback, pause, 0.5–4x speed, and scrubbing the timeline. Direction keys, Shift for drift, and Ctrl for nitro are highlighted in sync with time. The input table can be paginated, follow playback, and clicking **"Locate"** precisely jumps to that decision.

- **Export Input JSON**: `kart-ai-actions-v1`, containing the game result, track/vehicle rules, starting horizontal offset, start and end milliseconds for each decision, duration, action ID, logical keybinds, throttle/brake/steering/drift/nitro requests, and actual sent driving commands.
- **Export Input CSV**: The same sequence of inputs, UTF-8 BOM, can be opened directly with spreadsheet tools; consecutive nitro requests will not be merged.
- Actions typically last 64 ms (4 physical frames of 16 ms), and can be less than 64 ms near the finish line. Records cover the entire actual run, including runs that did not finish; and are saved separately from trajectory displays that only sample every 128 ms.
- The time zero point is the simulated start, the interval is `[startMs, endMs)`, excluding the 7-second countdown from the `.ksv` player. Key bindings are the default logical mapping for AI actions, not physical keyboard events; Ctrl indicates an attempt to use nitro, with no guarantee of actual success.
- **Model Trial Run**: After selecting the nearest or best model, run a single game to generate the latest result and full keypresses; weights, training steps, or best evaluation boards are not updated. Running tasks must be paused first.
- Old trajectories without full keypresses will be explicitly flagged and cannot be used to reconstruct original records from sampled actions. Existing models compatible with the rules can be used to generate new records by clicking **"Model Trial Run"**; if a model is inherently incompatible with the current physics version, a new training must be created.

Keypress JSON / CSV is generated in the browser from the currently open full replay; switching tasks or background processes producing new results will not cause exported content to be mixed with another game. Native KSV format only stores pose and visual state; keypress records are downloaded as independent files, and unidentifiable data is not written to the original KSV.

HTTP also supports `GET /api/tasks/<id>/actions?kind=latest|best&format=json|csv`, using account authentication and isolation; JSON for `POST /api/tasks/<id>/evaluate` is `{"kind":"latest"}` or `{"kind":"best"}`. Command line `npm run evaluate` will also output `actions-N.json` and `actions-N.csv` for each game.

## What "Learning Replays" Specifically Do

KSV is not video and does not contain raw directional inputs, throttle, or brake. It records position, pose, and some driving states. Therefore, this tool will not treat guessed keypresses as true supervised labels.

This tool decodes world trajectories, merges start placeholder frames with duplicate timestamps from old formats, removes static points, and establishes a chronologically matched spatial route. The neural network's forward route observation is changed to the selected driver's route, and rewards increase the cost of deviating from the route and speed difference; PPO still samples in real physics, calculates gradients, and updates weights. It is not a direct renaming of the original replay to an AI score.

Route guidance prior (strength 3) is enabled by default. Evaluation results are influenced by reference routes, the guide, and the trained network simultaneously, and cannot be directly interpreted as pure neural network improvement. Advanced parameters can disable guidance. Learning tasks still require the original reference replay during inference, so when migrating models, you should first import **the same original KSV file**.

Training rejects reference replays that do not match maps, have abnormal teleports, invalid timelines, less than 100 meters of valid path, or a start distance exceeding 80 meters. Some tracks cannot be trained on but can still be parsed and repacked. When speed, vehicle, and physics rules differ from the original replay, the target speed may not be achievable, and importing does not guarantee improvement.

## Local Version: Fill in API Key Yourself

In the top right **"API Settings"**, fill in the Base URL, Model ID, and API Key, then save and test the connection. Supports Chat Completions compatible interfaces, configurable for DeepSeek, OpenAI, proxies, or local services; Model IDs use values provided by your service provider's console.

You can also copy `.env.example` to `.env`, and set `AI_BASE_URL`, `AI_MODEL`, and `AI_API_KEY`. Environment variables take precedence over saved configurations on the page.

- PPO and replay route learning use the local CPU and do not require an API Key.
- Only "Test Connection" and "Analyze Current Task" will call the configured external model, which may incur API fees.
- The teacher sends task parameters, evaluation statistics, and recent training curves; it will not automatically upload full replay files.
- API Keys are saved locally in `data/settings.json` (permissions 0600) and are not returned to the browser. This is local file storage, not system keychain encryption. Do not upload `data/` or `.env` to Git.
- Model suggestions will not automatically change parameters or execute code.

## Models, Evaluation, and Data

```text
data/tasks/<task_id>/
  task.json              Task configuration and progress
  latest.json            Latest weights, Adam state, random state
  best.json              Fastest completion model from full evaluation
  episodes.jsonl         Per-episode logs, marked for training and evaluation
  latest-replay.json     Latest actual trajectory and pose
  best-replay.json       Best actual completion trajectory and pose
  live-replay.json       Training in progress at pause or end
data/replays/<content_hash>/
  original.ksv           Original file
  dataset.json           Decoded driver trajectories
  meta.json              Summary of recorded videos
```

Each round's PPO update is automatically saved. Resuming after a pause restores weights, optimizers, and counts; unfinished physics rounds will restart. Completed budget task points "Keep Practicing" increase by 50,000 steps. New experiments can also start from the latest/best model of compatible tasks.

Model validation includes track, car, laps, physics source, track content, observation/action versions, and reference replay hash. Different rules cannot be silently mixed. Importing external models restarts local counts and Adam state, not inheriting claimed best times from files.

Default evaluation runs 3 races with lateral start offsets of -0.4 / 0 / +0.4 meters, using deterministic actions. Only full races contribute to best and median; failures still count towards completion rate. Interrupted evaluation batches do not update best results.

Exported models can be re-tested in a separate process:

```bash
npm run evaluate -- --model data/tasks/<task_id>/best.json --episodes 3
```

Output to a new `output/evaluation-*` directory, containing per-race JSON trajectories and `report.json`, without overwriting old reports.

## Current Scope

- Accepted static geometry on Village Highway, Desert Rotary Construction Site, Ice River Ski Resort, Forest Hairpin; full race completion validation is primarily on Village Highway.
- Original vehicle dynamics, collision, and route scheduling; speed gear 7, 16 ms per frame, action every 4 frames, 28-dimensional observation, 12 actions.
- Uses uniform vehicle collision dimensions (half-width 0.9 m, half-length 1.5 m, height 1 m), does not include all garage customization settings. Results are web-based simulation results under these rules.
- Dynamic mechanisms, rails, and other unintegrated map elements directly indicate reasons for being untrainable. They are not ignored to create "trainable" results.
- `.ksv` is a playable replay; neural network JSONs are training models and cannot be imported as game replays. No real-time key controls or online auto-driving are integrated.

## Verification

```bash
npm test
npm run check
```

Verifies that PPO indeed changes weights, optimizer restores, real physics is reproducible, episodes terminate, model compatibility, HTTP lifecycle, key handling, replay trajectory learning, KSV packaging, and web viewer parsing. Specific results and known verification limitations are in [VERIFICATION.md](VERIFICATION.md).
