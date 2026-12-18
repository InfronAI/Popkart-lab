# Experiment Setup and Reproduction

## 1. Environment Setup and Validation

Prepare Node.js ≥22.15, npm, Python 3, Git, and Git LFS. Execute from the project root directory:

```bash
bash setup.sh
npm run check
npm test
```

Start the local training ground (default listening on `http://127.0.0.1:8790`):

```bash
cd apps/training-lab
KART_AI_WORKERS=1 npm start
```

## 2. Reproducing i5gs Teacher Reconstruction v2 and 16ms Neural Teacher

The demonstration asset is [village_R01_7.ksv](../experiments/highway/references/village_R01_7.ksv) (SHA-256: `ca6fc4b772723364167f272d98e77e9880684528cbc3b21495353561383a8c50`). Run sequentially from the project root directory:

```bash
# 1. First Corner Native 16ms Keyframe Reconstruction (Official Pet800 Pet profile; add --exact-maneuver true to enable strict double drifts and exit correction constraints)
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend1-pet800.json \
  --end-station 405 --profile pet800 --beam 40 --step 6 --polish 12 --workers 8

# 2. Seamless First Corner Exit State Inheritance with Zero Reset, Continuous Reconstruction of Second Corner Left Hairpin (0 -> 730m)
node bin/lab.mjs reconstruct-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  --end-station 730 --profile pet800 --prefix results/i5gs/teacher-v2/bend1-pet800.json \
  --beam 40 --step 6 --polish 12 --require-stock 0 --max-slip 82 --workers 8

# 3. Multi-start Joint Hardening and 16 Independent Offset Re-evaluation
node bin/lab.mjs harden-i5gs-teacher results/i5gs/teacher-v2/bend12-pet800.json \
  results/i5gs/teacher-v2/bend12-pet800-hardened.json --rounds 24 --workers 8

# 4. Train 71-dimensional Two-Lap Non-overlapping Fourier Encoded 16ms Neural Teacher and Re-evaluate in Closed Loop with Independent Holdout Starts
node bin/lab.mjs train-i5gs-neural-teacher results/i5gs/teacher-v2/bend12-pet800-hardened.json \
  results/i5gs/teacher-v2/neural-bend12-pet800 --bc-epochs 220 --dagger-rounds 4 --hidden 80

# 5. Two-Lap Zero-Reset Continuous Reconstruction for the Entire Race (Automatic Relay 19 Segments, including 2 cans of pre-bridge nitro and zero false nitro interruption constraints, supports breakpoint continuation)
node bin/lab.mjs reconstruct-i5gs-full-race --profile pet800 --beam 48 --step 6 --polish 6 --workers 8
```

> **Training Methods Implementation Order**: See [Decision Index](decisions/README.md) and Workbench `#training-methods` for details—the main path is "v2 Physics-Guided Bundle Search Refinement for Entire Race → 16ms Closed-Loop Neural Teacher (Clean Tube-DAgger) → Perturbation Correction → 16ms Native Action Space Low Learning Rate + KL Anchored PPO Fine-tuning".

All commands can be viewed in their complete list via `node bin/lab.mjs --list`; underlying physics profile explanations can be found in [Underlying Physics Baseline and Driving Mechanism](decisions/i5gs-physics-and-mechanics.md).
