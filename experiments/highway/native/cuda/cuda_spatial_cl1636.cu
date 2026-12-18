/**
 * cuda_spatial_cl1636.cu — 100% In-Kernel Pure-CUDA Spatial (tau(s)-Indexed) Closed-Loop
 * Policy, Racing-Line Spline & Topology Evolution Engine for stock-1636 (Light Knight Xun).
 *
 * Solves the open-loop t-indexed phase-shift barrier:
 *   1. Projects each kart onto the dense 11,278-node 3D teacher polyline (O(1) local segment
 *      window) to obtain exact monotonic spatial phase tau(s) and signed lateral / velocity /
 *      body-yaw tracking errors (e_lat, e_v, e_f).
 *   2. Triggers all DriftSpans and BoostEvents by continuous spatial coordinate tau (with
 *      evolvable sub-tick continuous spatial shifts ds_dStart, ds_dEnd, ds_boost, ds_ex and
 *      discrete topology switches: AUTO_DUAL, SPLIT_DBL_NITRO, SWAP_CUT_MODE, PRE_DRIFT_CANCEL),
 *      so any upstream -10..-200 ms gain on Lap 1 automatically shifts every downstream turn-in,
 *      Charger graze, and <200 km/h 2.58x EX trigger to the exact spatial meter!
 *   3. Stabilizes & deforms the closed-loop racing line via piecewise-linear lateral spline
 *      targets d_lat[sec] in [-4.5m, +4.5m] + gauge-safe Grip/Drift LQR-PD Sigma-Delta overlap
 *      steering (zero unintended key-up drift cuts!) + fine 12.5m u_fine[sub] feedforward trim.
 *   4. Every breakthrough is replayed on host CPU Sim1636 from t=0 to bake a 100% standalone
 *      0-ULP kartweb-trajectory-v1 8ms keyboard edge stream and self-rebases the spatial reference!
 *
 * Build on H100 (sm_90):
 *   nvcc -std=c++20 -O3 -arch=sm_90 -diag-suppress 1650 --fmad=false -ftz=false \
 *     -prec-div=true -prec-sqrt=true -I. experiments/highway/native/cuda/cuda_spatial_cl1636.cu -o cuda_spatial_cl1636
 */
#include "experiments/highway/native/loader.hpp"
#include "experiments/highway/native/cuda/sim1636_cuda.cuh"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

#define CUDA_CHECK(call) do { \
  cudaError_t err = (call); \
  if (err != cudaSuccess) { \
    std::fprintf(stderr, "CUDA error at %s:%d: %s\n", __FILE__, __LINE__, cudaGetErrorString(err)); \
    std::exit(1); \
  } \
} while (0)

constexpr int MAX_REF_NODES  = 11520;
constexpr int MAX_DRIFT_SPANS = 2048;
constexpr int MAX_BOOST_EVS  = 256;
constexpr int SEC_STRIDE     = 80;   // ~50m per spatial sector
constexpr int SUB_STRIDE     = 20;   // ~12.5m per fine sub-sector
constexpr int N_SEC          = 148;  // covers up to 11,840 ref nodes
constexpr int N_SUB          = 592;
constexpr int N_SP           = 4;
constexpr int SP_CAP         = 32;
constexpr int MAX_ELITES     = N_SP * SP_CAP; // 128 elites in HBM3

struct alignas(16) RefNode {
  float x, y, z;
  float tx, tz;
  float nx, nz;
  float vx, vz;
  float fx, fz;
  uint8_t aSteer;
  uint8_t aDrift;
  uint16_t pad;
};

struct DriftSpan {
  int32_t startK;
  int32_t endK;
  uint8_t startType;  // 0 (state-only), 1 (hold), 2 (restart), 4 (micro-L), 5 (micro-R)
  uint8_t endType;    // 0 (release), 3 (zero-steer-loss cut), 6 (unstarted hold)
  uint8_t entrySteer; // 1..4
  uint8_t pad;
};

struct BoostEv {
  int32_t trigK;
  uint8_t evType;     // 1 (SB tap), 5 (SB pure), 2 (Nitro), 6 (Dbl-Nitro), 3 (Cancel), 4 (Dual), 8 (EX)
  uint8_t pad[3];
};

struct alignas(16) SpatialGenome {
  float d_lat[N_SEC];
  float k_grip[N_SEC];
  float k_drift[N_SEC];
  float ds_dStart[N_SEC];
  float ds_dEnd[N_SEC];
  float ds_boost[N_SEC];
  float ds_ex[N_SEC];
  uint8_t topo[N_SEC];   // bit0=AUTO_DUAL, bit1=SPLIT_DBL_NITRO, bit2=SWAP_CUT_MODE, bit3=PRE_DRIFT_CANCEL
  int8_t u_fine[N_SUB];  // [-85..+85] -> [-0.85..+0.85]
  uint8_t pad[12];
};

struct CandMeta {
  int32_t parentA;
  int32_t parentB;
  int32_t focusNode; // >0 = crash-guided spatial node center
  uint32_t species;  // 0..3
};

struct SimScore {
  float exactFinishMs;
  float crashProgress;
  int32_t finishMs;
  int32_t lap1Ms;
  int32_t crashNode;   // 999999 if clean
  int32_t wallHits;
  uint32_t isTopoDiff; // 1 if structurally distinct from baseline
};

__host__ __device__ __forceinline__ float clampf_sc(float v, float lo, float hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

__host__ __device__ __forceinline__ int clampi_sc(int v, int lo, int hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

__device__ __forceinline__ uint64_t xorshift64(uint64_t& x) {
  x ^= x << 13;
  x ^= x >> 7;
  x ^= x << 17;
  return x;
}

__device__ __forceinline__ int rng_ri(uint64_t& st, int lo, int hi) {
  if (hi <= lo) return lo;
  return lo + (int)(xorshift64(st) % (uint64_t)(hi - lo + 1));
}

__device__ __forceinline__ float rng_uf(uint64_t& st) {
  return (float)(xorshift64(st) & 0xFFFFFFULL) * (1.0f / 16777216.0f);
}

__device__ __forceinline__ float rng_sf(uint64_t& st, float amp) {
  return (rng_uf(st) * 2.0f - 1.0f) * amp;
}

__host__ __device__ __forceinline__ bool isDualReadyPure(
    int32_t physState, int32_t stateRem, int32_t dualState, bool dualLocked, float dispSpd,
    int32_t normalDur, float dualMin, float dualMax, float dualLowSpd) {
  if (physState != 3 || dualLocked || dualState == 6) return false;
  int32_t elapsed = normalDur - stateRem;
  float tick = (float)normalDur / 100.f;
  int32_t mn = (int32_t)(tick * dualMin), mx = (int32_t)(tick * dualMax);
  return (elapsed >= mn && elapsed <= mx + 50 && dispSpd >= dualLowSpd);
}

// 100% identical host/device 0-ULP discrete action -> 8ms keyboard edge decoder!
__host__ __device__ __forceinline__ int decodeActionEdgesBoth(
    bool curL, bool curR, bool curD, bool curActDrift, bool curDriftStarted, float curDriftDecay, int8_t curSteer, uint8_t curFwd,
    int32_t physState, int32_t stateRem, int32_t dualState, float b50,
    int32_t sl0, int32_t sl1, float exGauge, bool exActive,
    int32_t normalDur, float exMinUsable,
    int aSteer, int aDrift, int aBoost, int aEx,
    uint8_t outAct[20], uint8_t outDown[20]) {
  int n = 0;
  auto push = [&](uint8_t act, uint8_t dn) { if (n < 20) { outAct[n] = act; outDown[n] = dn; n++; } };
  auto simChord = [&](bool pressed) {
    if (pressed) {
      if (!curD || curSteer == 0 || curDriftStarted) return;
      curDriftStarted = true;
      if (curDriftDecay <= 0.f) curActDrift = true;
    } else {
      curActDrift = false;
    }
  };
  auto updShadow = [&](uint8_t act, uint8_t dn) {
    if (act == 0) { if (dn) { curSteer = 1; curL = true; } else { curL = false; curSteer = curR ? -1 : 0; } simChord(dn != 0); }
    else if (act == 1) { if (dn) { curSteer = -1; curR = true; } else { curL = curL; curR = false; curSteer = curL ? 1 : 0; } simChord(dn != 0); }
    else if (act == 2) {
      curFwd = dn ? 1 : 0;
      if (!dn && (physState < 13 || physState > 16)) { physState = 0; stateRem = 0; }
      if (dn && b50 > 0.f) { b50 = 0.f; physState = 2; stateRem = 0; }
    } else if (act == 4) { curD = (dn != 0); if (!dn) curDriftStarted = false; simChord(dn != 0); }
    else if (act == 5 && dn) {
      if ((physState == 0 || physState == 18) && curFwd > 0 && sl0 == 6) { sl0 = sl1; sl1 = -1; physState = 3; stateRem = normalDur; }
    } else if (act == 8 && dn) { if (exGauge >= exMinUsable) exActive = true; }
  };
  auto emit = [&](uint8_t act, uint8_t dn) { push(act, dn); updShadow(act, dn); };
  if (curFwd == 0) emit(2, 1);

  int nitros = (sl0 == 6 ? 1 : 0) + (sl1 == 6 ? 1 : 0);
  if (aBoost == 1 && b50 > 0.f) { emit(2, 0); emit(2, 1); }
  else if (aBoost == 5 && b50 > 0.f) { emit(2, 1); }
  else if ((aBoost == 2 || aBoost == 6) && nitros >= 1) {
    if (physState == 0 || physState == 18) { emit(5, 1); emit(5, 0); }
    else if (b50 == 0.f) { emit(2, 0); emit(2, 1); emit(5, 1); emit(5, 0); }
    else { emit(2, 0); emit(2, 1); emit(2, 0); emit(2, 1); emit(5, 1); emit(5, 0); }
    if (aBoost == 6 && sl0 == 6) {
      emit(2, 0); emit(2, 1); emit(5, 1); emit(5, 0);
    }
  } else if (aBoost == 3 && b50 == 0.f && (physState == 2 || physState == 3 || physState == 10)) {
    emit(2, 0); emit(2, 1);
  } else if (aBoost == 4 && physState == 3 && dualState != 6) {
    emit(5, 1); emit(5, 0);
  }

  bool tgtL = (aSteer == 1 || aSteer == 3 || aSteer == 4);
  bool tgtR = (aSteer == 2 || aSteer == 3 || aSteer == 4);
  int8_t tgtSteer = (aSteer == 1 || aSteer == 3) ? 1 : ((aSteer == 2 || aSteer == 4) ? -1 : 0);

  if (aDrift == 0 && curD) emit(4, 0);

  if (aDrift == 4 || aDrift == 5) {
    uint8_t dir = (aDrift == 4) ? 0 : 1;
    if (curD) emit(4, 0);
    bool wasHeld = (dir == 0) ? curL : curR;
    if (!wasHeld || (dir == 0 && curSteer != 1) || (dir == 1 && curSteer != -1)) emit(dir, 1);
    emit(4, 1);
    emit(4, 0);
  }

  if (curL && !tgtL) emit(0, 0);
  if (curR && !tgtR) emit(1, 0);
  if (tgtL && tgtR) {
    if (tgtSteer > 0) { if (!curR) emit(1, 1); if (!curL || curSteer != 1) emit(0, 1); }
    else { if (!curL) emit(0, 1); if (!curR || curSteer != -1) emit(1, 1); }
  } else {
    if (!curL && tgtL) emit(0, 1);
    if (!curR && tgtR) emit(1, 1);
  }

  if (aDrift == 0) { if (curD) emit(4, 0); }
  else if (aDrift == 1) { if (!curD) emit(4, 1); }
  else if (aDrift == 2) { if (curD) emit(4, 0); emit(4, 1); }
  else if (aDrift == 3) {
    if (!curD) emit(4, 1);
    if (!curDriftStarted) {
      uint8_t tap = (tgtSteer < 0) ? 1 : 0;
      if (curSteer == 0) emit(tap, 1);
    }
    if (curActDrift) {
      if (!tgtL) emit(0, 0);
      else if (!tgtR) emit(1, 0);
      else if (tgtSteer > 0) { emit(0, 0); emit(0, 1); }
      else { emit(1, 0); emit(1, 1); }
    }
    if (curL && !tgtL) emit(0, 0);
    if (curR && !tgtR) emit(1, 0);
  } else if (aDrift == 6) {
    if (curD && curDriftStarted) emit(4, 0);
    if (!curD) emit(4, 1);
  }

  if (aEx == 1 && exGauge >= exMinUsable && !exActive) { emit(8, 1); emit(8, 0); }
  return n;
}

// Piecewise-linear lookup helpers on SpatialGenome
__host__ __device__ __forceinline__ float interpSec(const float* arr, float tau) {
  float fs = tau * (1.0f / (float)SEC_STRIDE);
  int i0 = (int)fs;
  if (i0 < 0) return arr[0];
  if (i0 >= N_SEC - 1) return arr[N_SEC - 1];
  float u = fs - (float)i0;
  return arr[i0] * (1.0f - u) + arr[i0 + 1] * u;
}

__host__ __device__ __forceinline__ float interpFine(const int8_t* arr, float tau) {
  float fs = tau * (1.0f / (float)SUB_STRIDE);
  int i0 = (int)fs;
  if (i0 < 0) return (float)arr[0] * 0.01f;
  if (i0 >= N_SUB - 1) return (float)arr[N_SUB - 1] * 0.01f;
  float u = fs - (float)i0;
  return ((float)arr[i0] * (1.0f - u) + (float)arr[i0 + 1] * u) * 0.01f;
}

// Single-step Spatial Closed-Loop Decision Function (100% shared between GPU kernel & CPU 0-ULP verifier!)
struct SpatialCtrlState {
  int prevIdx;
  float prevTau;
  float sdAcc;
  int drCursor;
  int evCursor;
  int pendSB;
  uint8_t pendSBType;
  int pendNitro;
  uint8_t pendNitroType;
  int pendDelayNitro; // for SPLIT_DBL_NITRO 2nd tank!
  int pendDual;
  int pendEx;
  uint8_t curHoldDrift;
};

__host__ __device__ __forceinline__ void stepSpatialPolicy(
    int tStart,
    SpatialCtrlState& cs,
    const SpatialGenome& g,
    const RefNode* ref, int nRef,
    const DriftSpan* drifts, int nDrifts,
    const BoostEv* events, int nEvents,
    float posX, float posY, float posZ,
    float worldVelX, float worldVelZ,
    float worldFwdX, float worldFwdZ,
    bool leftHeld, bool rightHeld, bool rawDriftHeld, bool activeDrift,
    bool driftStarted, float driftDecay, int8_t rawSteer, uint8_t fwdSrc,
    int32_t physState, int32_t stateRem, int32_t dualState, bool dualLocked,
    float b50, int32_t sl0, int32_t sl1,
    float commGauge, float pendGauge,
    float exGauge, bool exActive, float dispSpd,
    int32_t normalDur, float dualMin, float dualMax, float dualLowSpd, float exMinUsable,
    uint8_t outAct[20], uint8_t outDown[20], int& outNEdges, int& outCurIdx) {

  // 1. Project 3D position onto local teacher polyline [prevIdx - 1 .. prevIdx + 16]
  int lo = cs.prevIdx > 50 ? (cs.prevIdx - 1) : 49;
  int hi = cs.prevIdx + 16 < (nRef - 2) ? (cs.prevIdx + 16) : (nRef - 2);
  int kBest = cs.prevIdx < (nRef - 2) ? cs.prevIdx : (nRef - 2);
  float uBest = 0.f;
  float bestD2 = 1e30f;
  for (int k = lo; k <= hi; ++k) {
    float dy = posY - ref[k].y;
    if (dy > 6.0f || dy < -6.0f) continue;
    float sx = ref[k + 1].x - ref[k].x;
    float sz = ref[k + 1].z - ref[k].z;
    float sl2 = sx * sx + sz * sz;
    float u = 0.f;
    if (sl2 > 1e-6f) {
      u = clampf_sc(((posX - ref[k].x) * sx + (posZ - ref[k].z) * sz) / sl2, 0.f, 1.f);
    }
    float px = ref[k].x + u * sx;
    float pz = ref[k].z + u * sz;
    float dx = posX - px, dz = posZ - pz;
    float d2 = dx * dx + dz * dz;
    if (d2 < bestD2) { bestD2 = d2; kBest = k; uBest = u; }
  }
  float tau = kBest + uBest;
  if (tau < cs.prevTau) {
    tau = cs.prevTau;
    kBest = (int)tau;
    if (kBest >= nRef - 1) kBest = nRef - 2;
    uBest = tau - (float)kBest;
  }
  int curIdx = (int)(tau + 0.5f);
  if (curIdx >= nRef) curIdx = nRef - 1;
  outCurIdx = curIdx;

  int sec = curIdx / SEC_STRIDE;
  if (sec >= N_SEC) sec = N_SEC - 1;
  uint8_t topoCur = g.topo[sec];

  int aSteer = ref[curIdx].aSteer;
  int aDrift = cs.curHoldDrift;
  int aBoost = 0;
  int aEx = 0;

  // 2. O(1) Sliding-Window DriftSpan Triggering over disjoint Voronoi interval (prevTau+0.5, tau+0.5]
  float tLo = cs.prevTau + 0.5f;
  float tHi = tau + 0.5f;

  while (cs.drCursor < nDrifts && (float)drifts[cs.drCursor].endK + 28.0f < tLo) {
    cs.drCursor++;
  }
  for (int i = cs.drCursor; i < nDrifts; ++i) {
    const DriftSpan& sp = drifts[i];
    if ((float)sp.startK - 28.0f > tHi) break;
    int sSec = sp.startK / SEC_STRIDE; if (sSec >= N_SEC) sSec = N_SEC - 1;
    int eSec = sp.endK / SEC_STRIDE;   if (eSec >= N_SEC) eSec = N_SEC - 1;
    float sTau = (sp.startK < tStart) ? (float)sp.startK : clampf_sc((float)sp.startK + g.ds_dStart[sSec], (float)tStart, (float)(nRef - 1));
    float eTau = (sp.endK < tStart)   ? (float)sp.endK   : clampf_sc((float)sp.endK   + g.ds_dEnd[eSec],   (float)tStart, (float)(nRef - 1));
    uint8_t eType = sp.endType;
    if (sp.endK >= tStart && (g.topo[eSec] & 4u) && (eType == 0 || eType == 3)) {
      eType = (eType == 0) ? 3 : 0;
    }

    if (sp.startType == 4 || sp.startType == 5) {
      if (sTau > tLo && sTau <= tHi) { aDrift = sp.startType; cs.curHoldDrift = 0; }
    } else if (sp.startType == 0) {
      if (sTau > tLo && sTau <= tHi) { aDrift = eType; cs.curHoldDrift = eType; }
    } else {
      if (eTau < sTau + 1.0f) eTau = sTau + 1.0f;
      // Optional pre-drift boost cancel (bit 3) 2 nodes before drift initiation!
      if (sp.startK >= tStart && (g.topo[sSec] & 8u) && (sTau - 2.0f) > tLo && (sTau - 2.0f) <= tHi) {
        aBoost = 3;
      }
      if (sTau > tLo && sTau <= tHi) {
        aDrift = sp.startType;
        cs.curHoldDrift = 1;
        if (aSteer == 0) aSteer = sp.entrySteer;
      }
      if (eTau > tLo && eTau <= tHi) {
        if (aDrift == 1) aDrift = eType;
        cs.curHoldDrift = eType;
      }
    }
  }

  // 3. O(1) Sliding-Window BoostEv Triggering over disjoint Voronoi interval (prevTau+0.5, tau+0.5]
  while (cs.evCursor < nEvents && (float)events[cs.evCursor].trigK + 28.0f < tLo) {
    cs.evCursor++;
  }
  for (int i = cs.evCursor; i < nEvents; ++i) {
    const BoostEv& bev = events[i];
    if ((float)bev.trigK - 28.0f > tHi) break;
    int bSec = bev.trigK / SEC_STRIDE; if (bSec >= N_SEC) bSec = N_SEC - 1;
    float shift = (bev.evType == 8) ? g.ds_ex[bSec] : g.ds_boost[bSec];
    float bTau = (bev.trigK < tStart) ? (float)bev.trigK : clampf_sc((float)bev.trigK + shift, (float)tStart, (float)(nRef - 1));
    if (bTau > tLo && bTau <= tHi) {
      uint8_t b = bev.evType;
      if (b == 1 || b == 5) { cs.pendSB = 16; cs.pendSBType = b; }
      else if (b == 2 || b == 6) {
        if (b == 6 && (g.topo[bSec] & 2u)) {
          // SPLIT_DBL_NITRO: fire 1st Nitro now, schedule 2nd Nitro +14 ticks later!
          cs.pendNitro = 28; cs.pendNitroType = 2;
          cs.pendDelayNitro = 14;
        } else {
          cs.pendNitro = 28; cs.pendNitroType = b;
        }
      }
      else if (b == 3) aBoost = 3;
      else if (b == 4) cs.pendDual = 24;
      else if (b == 8) cs.pendEx = 22;
    }
  }

  cs.prevTau = tau;
  if (curIdx > cs.prevIdx) cs.prevIdx = curIdx;

  // Delayed 2nd tank from SPLIT_DBL_NITRO
  if (cs.pendDelayNitro > 0) {
    cs.pendDelayNitro--;
    if (cs.pendDelayNitro == 0) { cs.pendNitro = 28; cs.pendNitroType = 2; }
  }

  // AUTO_DUAL topology flag (bit 0): automatically fire Manual Dual when Nitro enters dual window!
  if ((topoCur & 1u) && isDualReadyPure(physState, stateRem, dualState, dualLocked, dispSpd,
      normalDur, dualMin, dualMax, dualLowSpd)) {
    cs.pendDual = 4;
  }

  // 4. Resource-ready impulse realization
  int nitros = (sl0 == 6 ? 1 : 0) + (sl1 == 6 ? 1 : 0);
  if (cs.pendEx > 0) {
    if (exGauge >= exMinUsable && !exActive) { aEx = 1; cs.pendEx = 0; }
    else cs.pendEx--;
  }
  if (cs.pendNitro > 0) {
    int need = (cs.pendNitroType == 6) ? 2 : 1;
    if (nitros >= need || (nitros >= 1 && cs.pendNitro <= 1)) {
      aBoost = cs.pendNitroType; cs.pendNitro = 0; cs.pendSB = 0;
    } else cs.pendNitro--;
  }
  if (aBoost == 0 && cs.pendDual > 0) {
    if (isDualReadyPure(physState, stateRem, dualState, dualLocked, dispSpd,
        normalDur, dualMin, dualMax, dualLowSpd)) {
      aBoost = 4; cs.pendDual = 0;
    } else cs.pendDual--;
  }
  if (aBoost == 0 && cs.pendSB > 0) {
    if (b50 > 0.f) {
      aBoost = (physState == 3 || physState == 10) ? 5 : cs.pendSBType;
      cs.pendSB = 0;
    } else cs.pendSB--;
  }

  // 5. Closed-Loop Lateral Spline + Velocity/Body-Yaw LQR-PD + Fine Feedforward Sigma-Delta Steering!
  float kg = interpSec(g.k_grip, tau);
  float kd = interpSec(g.k_drift, tau);
  float uBias = interpFine(g.u_fine, tau);
  bool driftingNow = activeDrift || (aDrift == 1 && rawDriftHeld);
  float kAct = driftingNow ? kd : kg;

  float u_corr = uBias;
  if (kAct > 1e-5f) {
    // Gauge-commit safety: protect final Nitro tank threshold [2500..4310] during active drift!
    float totG = commGauge + pendGauge;
    bool protectGauge = driftingNow && (totG > 2500.f && totG < 4310.f);
    if (!protectGauge) {
      int k0 = kBest < (nRef - 2) ? kBest : (nRef - 2);
      float u = uBest;
      float rx = ref[k0].x + u * (ref[k0 + 1].x - ref[k0].x);
      float rz = ref[k0].z + u * (ref[k0 + 1].z - ref[k0].z);
      float dTarget = interpSec(g.d_lat, tau);
      float e_lat = ((posX - rx) * ref[k0].nx + (posZ - rz) * ref[k0].nz) - dTarget;

      float wvx = worldVelX, wvz = worldVelZ;
      float vn = sqrtf(wvx * wvx + wvz * wvz);
      float e_v = 0.f;
      if (vn > 1.f) {
        float invV = 1.0f / vn;
        wvx *= invV; wvz *= invV;
        float rvx = ref[k0].vx * (1.f - u) + ref[k0 + 1].vx * u;
        float rvz = ref[k0].vz * (1.f - u) + ref[k0 + 1].vz * u;
        e_v = wvx * rvz - wvz * rvx;
      }
      float wfx = worldFwdX, wfz = worldFwdZ;
      float fn = sqrtf(wfx * wfx + wfz * wfz);
      float e_f = 0.f;
      if (fn > 1e-4f) {
        float invF = 1.0f / fn;
        wfx *= invF; wfz *= invF;
        float rfx = ref[k0].fx * (1.f - u) + ref[k0 + 1].fx * u;
        float rfz = ref[k0].fz * (1.f - u) + ref[k0 + 1].fz * u;
        e_f = wfx * rfz - wfz * rfx;
      }
      u_corr += -(kAct * e_lat + (3.0f * kAct) * e_v + (1.4f * kAct) * e_f);
    }
  }

  if (u_corr != 0.f) {
    u_corr = clampf_sc(u_corr, -0.88f, 0.88f);
    cs.sdAcc = clampf_sc(cs.sdAcc + u_corr, -1.5f, 1.5f);
    if (aDrift == 0 || aDrift == 1 || aDrift == 6) {
      if (cs.sdAcc >= 1.0f) {
        cs.sdAcc -= 1.0f;
        if (driftingNow) {
          aSteer = 3; // Overlap L-on-top: +1 steer with ZERO key-up drift cut!
        } else {
          if (aSteer == 2) aSteer = 0;
          else if (aSteer == 0) aSteer = 1;
          else if (aSteer == 4) aSteer = 3;
        }
      } else if (cs.sdAcc <= -1.0f) {
        cs.sdAcc += 1.0f;
        if (driftingNow) {
          aSteer = 4; // Overlap R-on-top: -1 steer with ZERO key-up drift cut!
        } else {
          if (aSteer == 1) aSteer = 0;
          else if (aSteer == 0) aSteer = 2;
          else if (aSteer == 3) aSteer = 4;
        }
      }
    }
  }

  // 6. CRITICAL INVARIANT: Never release L or R while both are held during an active drift!
  if (activeDrift && leftHeld && rightHeld && (aDrift == 1 || aDrift == 2)) {
    if (aSteer == 1) aSteer = 3;
    else if (aSteer == 2) aSteer = 4;
    else if (aSteer == 0) aSteer = (rawSteer >= 0) ? 3 : 4;
  }

  outNEdges = decodeActionEdgesBoth(
    leftHeld, rightHeld, rawDriftHeld, activeDrift, driftStarted, driftDecay, rawSteer, fwdSrc,
    physState, stateRem, dualState, b50, sl0, sl1, exGauge, exActive,
    normalDur, exMinUsable, aSteer, aDrift, aBoost, aEx, outAct, outDown);
}

// =====================================================================================
// Kernel 1: Mutate Spatial Closed-Loop Genomes across 4 Protected Species in HBM3
// =====================================================================================
__global__ void kernel_mutate_genomes(
    int B,
    int tStart,
    int nRef,
    int modeId, // 0=precision_cascade, 1=lap1_focus, 2=spline_global, 3=radical_topo
    uint64_t seedBase,
    const CandMeta* dMeta,
    const SpatialGenome* dElites,
    SpatialGenome* dCands) {
  int cid = blockIdx.x;
  if (cid >= B) return;

  CandMeta meta = dMeta[cid];
  const SpatialGenome& pA = dElites[meta.parentA];
  const SpatialGenome& pB = dElites[meta.parentB];
  SpatialGenome& dst = dCands[cid];

  // Cooperative 128-thread copy (with optional 2-parent spatial sector crossover)
  uint64_t rng0 = seedBase ^ ((uint64_t)(cid + 1) * 0x9e3779b97f4a7c15ULL);
  int minSec = tStart / SEC_STRIDE;
  int maxSec = (nRef - 1) / SEC_STRIDE;
  if (maxSec >= N_SEC) maxSec = N_SEC - 1;
  bool doCross = (meta.parentA != meta.parentB) && ((xorshift64(rng0) & 3ULL) == 0ULL);
  int crossSec = rng_ri(rng0, minSec + 2, maxSec - 2);

  const uint32_t* sA = reinterpret_cast<const uint32_t*>(&pA);
  const uint32_t* sB = reinterpret_cast<const uint32_t*>(&pB);
  uint32_t* dW = reinterpret_cast<uint32_t*>(&dst);
  constexpr int WORDS = sizeof(SpatialGenome) / 4;
  for (int w = threadIdx.x; w < WORDS; w += blockDim.x) dW[w] = sA[w];
  __syncthreads();

  if (threadIdx.x != 0) return;

  // Cand 0 of each species keeps exact elite 0 unmutated!
  int spQ = B / N_SP;
  if ((cid % spQ) == 0) return;

  uint64_t st = rng0;
  uint32_t sp = meta.species;

  if (doCross) {
    for (int m = crossSec; m <= maxSec; ++m) {
      dst.d_lat[m]     = pB.d_lat[m];
      dst.k_grip[m]    = pB.k_grip[m];
      dst.k_drift[m]   = pB.k_drift[m];
      dst.ds_dStart[m] = pB.ds_dStart[m];
      dst.ds_dEnd[m]   = pB.ds_dEnd[m];
      dst.ds_boost[m]  = pB.ds_boost[m];
      dst.ds_ex[m]     = pB.ds_ex[m];
      dst.topo[m]      = pB.topo[m];
    }
    for (int sub = crossSec * 4; sub < N_SUB; ++sub) dst.u_fine[sub] = pB.u_fine[sub];
  }

  // Choose active mutation sector range [secLo .. secHi]
  int secLo = minSec, secHi = maxSec;
  if (meta.focusNode > 0) {
    // Crash-guided closed-loop healing around crashNode!
    int cSec = meta.focusNode / SEC_STRIDE;
    secLo = max(minSec, cSec - 5);
    secHi = min(maxSec, cSec + 2);
  } else if (modeId == 1 || sp == 1) {
    // Lap-1 Focus: 80% probability concentrate mutations in Lap 1 [minSec .. 72]!
    if (minSec < 71 && rng_ri(st, 0, 99) < 80) {
      secHi = min(maxSec, 72);
    }
  }

  int earliestMutSec = maxSec + 1;

  if (sp == 0) {
    // SPECIES 0: High-Precision Sub-Frame & Local Corner Optimizer
    int nOps = rng_ri(st, 1, 4);
    for (int op = 0; op < nOps; ++op) {
      int m = rng_ri(st, secLo, secHi);
      if (m < earliestMutSec) earliestMutSec = m;
      int kind = rng_ri(st, 0, 99);
      if (kind < 35) {
        // Fine sub-sector steering bias wave
        int sub0 = clampi_sc(m * 4 + rng_ri(st, 0, 3), tStart / SUB_STRIDE, N_SUB - 2);
        int span = rng_ri(st, 1, 5);
        int delta = rng_ri(st, -18, 18);
        for (int s = sub0; s < min(N_SUB, sub0 + span); ++s) {
          dst.u_fine[s] = (int8_t)clampi_sc((int)dst.u_fine[s] + delta, -85, 85);
        }
      } else if (kind < 60) {
        // Subtle apex lateral line offset
        float dl = rng_sf(st, 0.40f);
        dst.d_lat[m] = clampf_sc(dst.d_lat[m] + dl, -3.5f, 3.5f);
        if (m + 1 <= maxSec) dst.d_lat[m + 1] = clampf_sc(dst.d_lat[m + 1] + 0.5f * dl, -3.5f, 3.5f);
        if (dst.k_grip[m] < 0.06f) dst.k_grip[m] = 0.06f + rng_uf(st) * 0.16f;
        if (dst.k_drift[m] < 0.02f) dst.k_drift[m] = 0.02f + rng_uf(st) * 0.05f;
      } else if (kind < 82) {
        // Sub-tick continuous drift start / drift cut shift (-3.5 .. +3.5 nodes)
        if (rng_ri(st, 0, 1) == 0) dst.ds_dStart[m] = clampf_sc(dst.ds_dStart[m] + rng_sf(st, 3.2f), -22.f, 22.f);
        else dst.ds_dEnd[m] = clampf_sc(dst.ds_dEnd[m] + rng_sf(st, 3.2f), -22.f, 22.f);
      } else {
        // Sub-tick boost / EX trigger shift
        if (rng_ri(st, 0, 3) == 0) dst.ds_ex[m] = clampf_sc(dst.ds_ex[m] + rng_sf(st, 2.5f), -20.f, 20.f);
        else dst.ds_boost[m] = clampf_sc(dst.ds_boost[m] + rng_sf(st, 3.0f), -22.f, 22.f);
      }
    }
  } else if (sp == 1) {
    // SPECIES 1: Lap-1 Asymmetry & Coordinated Corner-Timing Solver (+ Automatic Lap-2 Closed-Loop Tail!)
    int nOps = rng_ri(st, 1, 5);
    for (int op = 0; op < nOps; ++op) {
      int m = rng_ri(st, secLo, secHi);
      if (m < earliestMutSec) earliestMutSec = m;
      int kind = rng_ri(st, 0, 99);
      if (kind < 25) {
        // Specifically target Lap-1 missing Manual Dual (m in 8..11), Uphill (16..33), or Sec10 (52..71)!
        int pick = rng_ri(st, 0, 2);
        if (pick == 0 && minSec <= 9) { m = rng_ri(st, max(minSec, 8), 11); dst.topo[m] ^= 1u; } // AUTO_DUAL!
        else if (pick == 1 && minSec <= 32) { m = rng_ri(st, max(minSec, 16), 33); }
        else if (minSec <= 70) { m = rng_ri(st, max(minSec, 52), 71); }
        if (m < earliestMutSec) earliestMutSec = m;
      }
      float sh = rng_sf(st, 6.5f);
      int subKind = rng_ri(st, 0, 3);
      if (subKind == 0) {
        // Shift whole corner turn-in + cut together!
        dst.ds_dStart[m] = clampf_sc(dst.ds_dStart[m] + sh, -22.f, 22.f);
        dst.ds_dEnd[m]   = clampf_sc(dst.ds_dEnd[m] + sh + rng_sf(st, 2.0f), -22.f, 22.f);
      } else if (subKind == 1) {
        dst.ds_boost[m] = clampf_sc(dst.ds_boost[m] + sh, -22.f, 22.f);
        dst.ds_ex[m]    = clampf_sc(dst.ds_ex[m] + rng_sf(st, 5.0f), -22.f, 22.f);
      } else if (subKind == 2) {
        float dl = rng_sf(st, 1.1f);
        for (int k = 0; k < 3 && m + k <= maxSec; ++k) {
          float w = (k == 1) ? 1.0f : 0.6f;
          dst.d_lat[m + k] = clampf_sc(dst.d_lat[m + k] + dl * w, -4.0f, 4.0f);
          dst.k_grip[m + k] = clampf_sc(max(dst.k_grip[m + k], 0.14f) + rng_sf(st, 0.06f), 0.03f, 0.60f);
        }
      } else {
        int sub0 = clampi_sc(m * 4, tStart / SUB_STRIDE, N_SUB - 4);
        int delta = rng_ri(st, -32, 32);
        for (int s = sub0; s < min(N_SUB, sub0 + 4); ++s)
          dst.u_fine[s] = (int8_t)clampi_sc((int)dst.u_fine[s] + delta, -85, 85);
      }
    }
  } else if (sp == 2) {
    // SPECIES 2: Smooth Multi-Sector Racing-Line Spline Deformer (Wide-In / Tight-Apex / Straight-Out)
    int nWaves = rng_ri(st, 1, 3);
    for (int wv = 0; wv < nWaves; ++wv) {
      int m0 = rng_ri(st, secLo, max(secLo, secHi - 4));
      if (m0 < earliestMutSec) earliestMutSec = m0;
      int width = rng_ri(st, 3, 9); // 150m..450m smooth racing-line arc!
      float amp = rng_sf(st, (modeId >= 2) ? 2.6f : 1.5f);
      bool sCurve = (rng_ri(st, 0, 2) == 0); // out-in-out S-spline!
      for (int j = 0; j < width && m0 + j <= maxSec; ++j) {
        float phase = (float)j / (float)max(1, width - 1); // 0..1
        float env = sCurve ? sinf((phase - 0.5f) * 6.2831853f) : sinf(phase * 3.1415926f);
        dst.d_lat[m0 + j] = clampf_sc(dst.d_lat[m0 + j] + amp * env, -4.5f, 4.5f);
        dst.k_grip[m0 + j] = clampf_sc(max(dst.k_grip[m0 + j], 0.22f) + rng_sf(st, 0.08f), 0.05f, 0.70f);
        dst.k_drift[m0 + j] = clampf_sc(max(dst.k_drift[m0 + j], 0.06f) + rng_sf(st, 0.03f), 0.01f, 0.22f);
      }
      // Co-adapt drift timing inside deformed spline
      int mc = min(maxSec, m0 + width / 2);
      dst.ds_dStart[mc] = clampf_sc(dst.ds_dStart[mc] + rng_sf(st, 8.0f), -24.f, 24.f);
      dst.ds_dEnd[mc]   = clampf_sc(dst.ds_dEnd[mc] + rng_sf(st, 8.0f), -24.f, 24.f);
    }
  } else {
    // SPECIES 3: Protected Radical Topological Macro-Explorer!
    // Explores discrete topology switches (AUTO_DUAL, SPLIT_DBL_NITRO, SWAP_CUT_MODE, PRE_DRIFT_CANCEL)
    // + large +/-15 node event/EX shifts + bold +/-3.8m line shifts!
    int nOps = rng_ri(st, 1, 4);
    for (int op = 0; op < nOps; ++op) {
      int m = rng_ri(st, secLo, secHi);
      if (m < earliestMutSec) earliestMutSec = m;
      int kind = rng_ri(st, 0, 99);
      if (kind < 40) {
        uint8_t bit = (uint8_t)(1u << rng_ri(st, 0, 3));
        dst.topo[m] ^= bit;
        // Also co-adjust boost/drift timing around topology change
        dst.ds_boost[m]  = clampf_sc(dst.ds_boost[m] + rng_sf(st, 10.0f), -24.f, 24.f);
        dst.ds_dStart[m] = clampf_sc(dst.ds_dStart[m] + rng_sf(st, 8.0f), -24.f, 24.f);
        dst.ds_dEnd[m]   = clampf_sc(dst.ds_dEnd[m] + rng_sf(st, 8.0f), -24.f, 24.f);
      } else if (kind < 70) {
        // Bold EX / Nitro timing exploration
        dst.ds_ex[m]    = clampf_sc(dst.ds_ex[m] + rng_sf(st, 16.0f), -24.f, 24.f);
        dst.ds_boost[m] = clampf_sc(dst.ds_boost[m] + rng_sf(st, 14.0f), -24.f, 24.f);
      } else {
        // Bold alternative line (e.g. tighter Sec 10 cut or earlier jump drop)
        float amp = (rng_ri(st, 0, 1) ? 1.f : -1.f) * (1.4f + rng_uf(st) * 2.6f);
        for (int j = 0; j < 4 && m + j <= maxSec; ++j) {
          dst.d_lat[m + j] = clampf_sc(amp * sinf((float)(j + 1) * 0.62f), -4.5f, 4.5f);
          dst.k_grip[m + j] = 0.28f + rng_uf(st) * 0.30f;
          dst.k_drift[m + j] = 0.06f + rng_uf(st) * 0.10f;
        }
      }
    }
  }

  // AUTOMATIC DOWNSTREAM CLOSED-LOOP STABILIZATION:
  // Whenever an upstream sector earliestMutSec is modified, ensure downstream sectors have
  // non-zero closed-loop LQR-PD stabilization so upstream time gains thread cleanly to the finish!
  if (earliestMutSec <= maxSec && rng_ri(st, 0, 99) < 82) {
    int tailEnd = (rng_ri(st, 0, 2) == 0) ? min(maxSec, earliestMutSec + 32) : maxSec;
    float baseKg = 0.05f + rng_uf(st) * 0.16f;
    float baseKd = 0.015f + rng_uf(st) * 0.045f;
    for (int m = earliestMutSec + 1; m <= tailEnd; ++m) {
      if (dst.k_grip[m] < 0.03f) dst.k_grip[m] = baseKg;
      if (dst.k_drift[m] < 0.01f) dst.k_drift[m] = baseKd;
    }
  }

  // Occasionally allow damping relaxation (tune existing downstream gains)
  if (rng_ri(st, 0, 99) < 25) {
    int m = rng_ri(st, secLo, maxSec);
    float factor = 0.7f + rng_uf(st) * 0.6f;
    for (int j = 0; j < 12 && m + j <= maxSec; ++j) {
      dst.k_grip[m + j] = clampf_sc(dst.k_grip[m + j] * factor, 0.0f, 0.75f);
      dst.k_drift[m + j] = clampf_sc(dst.k_drift[m + j] * factor, 0.0f, 0.25f);
    }
  }
}

// =====================================================================================
// Kernel 2: Full Closed-Loop Spatial Simulation [tStart .. FINISH] in HBM3/L2
// =====================================================================================
__global__ void kernel_sim_spatial(
    int B,
    int tStart,
    int maxSimTicks,
    uint8_t initHoldDrift,
    int initDrCursor,
    int initEvCursor,
    const sim1636_cuda::KartState* __restrict__ dInitPtr,
    const sim1636_cuda::Tuning1636* __restrict__ dTunPtr,
    sim1636_cuda::TrackHeader th,
    const sim1636_cuda::Triangle* __restrict__ tris,
    const int32_t* __restrict__ cellOff,
    const int32_t* __restrict__ cellCnt,
    const int32_t* __restrict__ flatTris,
    const sim1636_cuda::RoutePt* __restrict__ route,
    const RefNode* __restrict__ dRef, int nRef,
    const DriftSpan* __restrict__ dDrifts, int nDrifts,
    const BoostEv* __restrict__ dEvents, int nEvents,
    const SpatialGenome* __restrict__ dCands,
    SimScore* dScores) {
  int cid = blockIdx.x * blockDim.x + threadIdx.x;
  if (cid >= B) return;

  const SpatialGenome& g = dCands[cid];

  // Check if structurally distinct from baseline for Species 3 niche protection
  uint32_t topoDiff = 0;
  int minSec = tStart / SEC_STRIDE;
  for (int m = minSec; m < N_SEC; ++m) {
    if (g.topo[m] != 0 || fabsf(g.d_lat[m]) > 0.9f ||
        fabsf(g.ds_dStart[m]) >= 3.5f || fabsf(g.ds_dEnd[m]) >= 3.5f ||
        fabsf(g.ds_boost[m]) >= 3.5f || fabsf(g.ds_ex[m]) >= 3.0f) {
      topoDiff = 1;
      break;
    }
  }

  sim1636_cuda::KartState s = *dInitPtr;
  const sim1636_cuda::Tuning1636 tun = *dTunPtr;
  int32_t hc0 = s.hardCrashes;
  uint32_t cr0 = s.resultCrashCount;
  float prevP = s.progress;
  const float L2 = th.trackLength * 2.f;
  float maxLatDev = 0.f;

  SpatialCtrlState cs{};
  cs.prevIdx = tStart - 1;
  cs.prevTau = (float)(tStart - 1);
  cs.sdAcc = 0.f;
  cs.drCursor = initDrCursor;
  cs.evCursor = initEvCursor;
  cs.curHoldDrift = initHoldDrift;

  SimScore sc{};
  sc.exactFinishMs = 1e9f;
  sc.crashProgress = s.progress;
  sc.finishMs = 0;
  sc.lap1Ms = 0;
  sc.crashNode = 999999;
  sc.wallHits = 0;
  sc.isTopoDiff = topoDiff;

  for (int step = 0; step < maxSimTicks; ++step) {
    uint8_t eAct[20], eDn[20];
    int nE = 0, curIdx = cs.prevIdx;
    stepSpatialPolicy(
      tStart, cs, g, dRef, nRef, dDrifts, nDrifts, dEvents, nEvents,
      s.pos.x, s.pos.y, s.pos.z, s.vel.x, s.vel.z, s.forward.x, s.forward.z,
      s.leftHeld, s.rightHeld, s.rawDriftHeld, s.activeDrift,
      s.driftStartedThisHold, s.driftDecay, s.rawSteer, s.forwardSource,
      s.physicsState, s.stateRemainingMs, s.dualBoosterState, s.dualActiveSpeedLocked,
      s.driftLifecycleB50, s.speedSlots[0], s.speedSlots[1],
      s.committedGauge, s.pendingGauge,
      s.instantGauge, s.instantAccelerationActive, s.cachedDisplaySpeedKmh,
      tun.normalBoosterTime, tun.dualBoosterTickMin, tun.dualBoosterTickMax,
      tun.dualTransLowSpeed, tun.instAccelGaugeMinUsable,
      eAct, eDn, nE, curIdx);

    for (int j = 0; j < nE; ++j) {
      sim1636_cuda::dispatchEdge(s, tun, eAct[j], eDn[j] != 0);
    }
    sim1636_cuda::stepTickBody(s, tun, th, tris, cellOff, cellCnt, flatTris, route);

    if ((step & 3) == 0 && curIdx < nRef) {
      float latNow = fabsf((s.pos.x - dRef[curIdx].x) * dRef[curIdx].nx + (s.pos.z - dRef[curIdx].z) * dRef[curIdx].nz);
      if (latNow > maxLatDev) maxLatDev = latNow;
    }

    sc.crashProgress = s.progress;
    sc.wallHits = (int32_t)(s.resultCrashCount - cr0);
    // Reject hard crashes, excessive wall contacts (> 18 substeps), or spinout stalls (< 115 km/h after t=250)!
    if (s.hardCrashes > hc0 || s.resultCrashCount > 18 || (tStart + step > 250 && s.cachedDisplaySpeedKmh < 115.f)) {
      sc.crashNode = curIdx;
      break;
    }
    if (s.finished) {
      float dp = sim1636_cuda::max(0.01f, s.progress - prevP);
      sc.exactFinishMs = (float)s.finishMs - (sim1636_cuda::max(0.f, s.progress - L2) / dp) * 8.f;
      sc.finishMs = s.finishMs;
      sc.lap1Ms = s.lap1Ms;
      sc.isTopoDiff = (topoDiff && maxLatDev >= 0.85f) ? 1u : 0u;
      break;
    }
    prevP = s.progress;
  }
  dScores[cid] = sc;
}

// Kernel 3: Gather selected winning SpatialGenomes into dElites inside HBM3
__global__ void kernel_gather_genomes(
    int nSelected,
    const int32_t* dSrcIdx,
    const int32_t* dDstSlot,
    const SpatialGenome* dCands,
    SpatialGenome* dElites) {
  int k = blockIdx.x;
  if (k >= nSelected) return;
  const uint32_t* src = reinterpret_cast<const uint32_t*>(&dCands[dSrcIdx[k]]);
  uint32_t* dst = reinterpret_cast<uint32_t*>(&dElites[dDstSlot[k]]);
  constexpr int WORDS = sizeof(SpatialGenome) / 4;
  for (int w = threadIdx.x; w < WORDS; w += blockDim.x) dst[w] = src[w];
}

// =====================================================================================
// Host Helpers: Load/Save .bin & kartweb-trajectory-v1 .json, Extract Spatial Reference
// =====================================================================================
static void saveBin(const std::string& bp, const TickVec& ticks) {
  int32_t n = (int32_t)ticks.size(), tot = 0;
  std::vector<int32_t> off(n), cnt(n);
  std::vector<EdgeEvent> ev;
  for (int i = 0; i < n; ++i) {
    off[i] = tot; cnt[i] = (int32_t)ticks[i].size(); tot += cnt[i];
    ev.insert(ev.end(), ticks[i].begin(), ticks[i].end());
  }
  if (FILE* bf = std::fopen(bp.c_str(), "wb")) {
    int32_t h[2] = { n, tot };
    std::fwrite(h, 4, 2, bf); std::fwrite(off.data(), 4, n, bf); std::fwrite(cnt.data(), 4, n, bf);
    if (tot > 0) std::fwrite(ev.data(), 2, tot, bf);
    std::fclose(bf);
  }
}

static TickVec loadBin(const std::string& bp) {
  TickStream ts;
  if (!ts.load(bp.c_str())) { std::fprintf(stderr, "Failed to load %s\n", bp.c_str()); std::exit(1); }
  TickVec out(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t)
    out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
  return out;
}

static void saveJson(const std::string& p, const TickVec& ticks, double ex, int fMs) {
  saveBin(p + ".bin", ticks);
  if (FILE* fp = std::fopen(p.c_str(), "w")) {
    std::fprintf(fp,
      "{\"format\":\"kartweb-trajectory-v1\",\"vehicleId\":1636,\"trackId\":\"village_R01\","
      "\"laps\":2,\"speed\":7,\"dualBoostAuto\":false,\"startOffset\":0,\"tickMs\":8,"
      "\"totalTicks\":%zu,\"finishMs\":%d,\"exactFinishMs\":%.6f,\"ticks\":[",
      ticks.size(), fMs, ex);
    for (size_t t = 0; t < ticks.size(); ++t) {
      if (t) std::fputc(',', fp);
      std::fprintf(fp, "{\"tick\":%zu,\"timeMs\":%zu,\"edges\":[", t, t * 8);
      for (size_t j = 0; j < ticks[t].size(); ++j) {
        if (j) std::fputc(',', fp);
        std::fprintf(fp, "{\"action\":%u,\"down\":%s}",
          ticks[t][j].action, ticks[t][j].down ? "true" : "false");
      }
      std::fputs("]}", fp);
    }
    std::fputs("]}\n", fp);
    std::fclose(fp);
  }
}

int main(int argc, char** argv) {
  int gpuId = 0, B = 16384, gensPerStage = 480;
  std::string seedPath = "/workspace/seed_arc377j.bin";
  std::string outPath  = "/workspace/spatial_best.trajectory.json";
  std::string mode     = "lap1_focus"; // precision_cascade | lap1_focus | spline_global | radical_topo

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--gpu" && i + 1 < argc) gpuId = std::atoi(argv[++i]);
    else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
    else if (a == "--gens" && i + 1 < argc) gensPerStage = std::atoi(argv[++i]);
    else if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--mode" && i + 1 < argc) mode = argv[++i];
  }
  int modeId = (mode == "precision_cascade") ? 0 : (mode == "lap1_focus" ? 1 : (mode == "spline_global" ? 2 : 3));

  CUDA_CHECK(cudaSetDevice(gpuId));
  Sim1636 sim;
  KartState initS{};
  std::vector<RefCheck> checks;
  if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
      !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, checks)) {
    std::fprintf(stderr, "Failed to load track/scene!\n");
    return 1;
  }
  const float L2 = sim.track.trackLength * 2.f;

  // Upload static track geometry once
  sim1636_cuda::TrackHeader th{
    (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY,
    sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(),
    sim.track.trackLength, 0.f
  };
  sim1636_cuda::Tuning1636 tun{};
  std::memcpy(&tun, &sim.tun, sizeof(tun));

  auto up = [&](const void* src, size_t b) {
    void* p = nullptr;
    CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(16, b)));
    if (b > 0 && src) CUDA_CHECK(cudaMemcpy(p, src, b, cudaMemcpyHostToDevice));
    return p;
  };
  auto* dTris = (sim1636_cuda::Triangle*)up(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
  auto* dCO   = (int32_t*)up(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * 4);
  auto* dCC   = (int32_t*)up(sim.track.cellCounts.data(), sim.track.cellCounts.size() * 4);
  auto* dFT   = (int32_t*)up(sim.track.flatTris.data(), sim.track.flatTris.size() * 4);
  auto* dRt   = (sim1636_cuda::RoutePt*)up(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));

  RefNode* dRef = nullptr;
  DriftSpan* dDrifts = nullptr;
  BoostEv* dEvents = nullptr;
  SpatialGenome *dElites = nullptr, *dCands = nullptr;
  CandMeta* dMeta = nullptr;
  SimScore* dScores = nullptr;
  int32_t *dSrcIdx = nullptr, *dDstSlot = nullptr;

  CUDA_CHECK(cudaMalloc(&dRef,    MAX_REF_NODES * sizeof(RefNode)));
  CUDA_CHECK(cudaMalloc(&dDrifts, MAX_DRIFT_SPANS * sizeof(DriftSpan)));
  CUDA_CHECK(cudaMalloc(&dEvents, MAX_BOOST_EVS * sizeof(BoostEv)));
  CUDA_CHECK(cudaMalloc(&dElites, (size_t)MAX_ELITES * sizeof(SpatialGenome)));
  CUDA_CHECK(cudaMalloc(&dCands,  (size_t)B * sizeof(SpatialGenome)));
  CUDA_CHECK(cudaMalloc(&dMeta,   (size_t)B * sizeof(CandMeta)));
  CUDA_CHECK(cudaMalloc(&dScores, (size_t)B * sizeof(SimScore)));
  sim1636_cuda::KartState* dInitBuf = nullptr;
  sim1636_cuda::Tuning1636* dTunBuf = (sim1636_cuda::Tuning1636*)up(&tun, sizeof(tun));
  CUDA_CHECK(cudaMalloc(&dInitBuf, sizeof(sim1636_cuda::KartState)));
  CUDA_CHECK(cudaMalloc(&dSrcIdx, MAX_ELITES * 4));
  CUDA_CHECK(cudaMalloc(&dDstSlot, MAX_ELITES * 4));

  TickVec champ = loadBin(seedPath);
  std::vector<KartState> ckpts;
  std::vector<RefNode> hRef;
  std::vector<DriftSpan> hDrifts;
  std::vector<BoostEv> hEvents;
  std::vector<uint8_t> rawADrift;
  double bestExact = 1e9;

  auto rebuildSpatialReference = [&]() {
    int N = std::min((int)champ.size(), MAX_REF_NODES - 1);
    ckpts.resize(N + 1);
    hRef.assign(N, RefNode{});
    hDrifts.clear();
    hEvents.clear();
    rawADrift.assign(N, 0);

    KartState s = initS;
    float prevP = s.progress;
    bestExact = 1e9;
    for (int t = 0; t < N; ++t) {
      KartState pre = s;
      ckpts[t] = pre;
      hRef[t].x = pre.pos.x; hRef[t].y = pre.pos.y; hRef[t].z = pre.pos.z;
      float wfx = pre.forward.x, wfz = pre.forward.z;
      float fn = std::hypot(wfx, wfz);
      if (fn > 1e-5f) { hRef[t].fx = wfx / fn; hRef[t].fz = wfz / fn; } else { hRef[t].fx = 0.f; hRef[t].fz = -1.f; }
      float wvx = pre.vel.x, wvz = pre.vel.z;
      float vn = std::hypot(wvx, wvz);
      if (vn > 1e-3f) { hRef[t].vx = wvx / vn; hRef[t].vz = wvz / vn; } else { hRef[t].vx = hRef[t].fx; hRef[t].vz = hRef[t].fz; }

      bool hadD0=false, hadD1=false, hadWUp=false, hadWDown=false, had5=false, had8=false, had0Dn=false, had1Dn=false;
      for (const auto& e : champ[t]) {
        if (e.action == 0 && e.down) had0Dn = true;
        if (e.action == 1 && e.down) had1Dn = true;
        if (e.action == 4 && !e.down) hadD0 = true;
        if (e.action == 4 && e.down) hadD1 = true;
        if (e.action == 2 && !e.down) hadWUp = true;
        if (e.action == 2 && e.down) hadWDown = true;
        if (e.action == 5 && e.down) had5 = true;
        if (e.action == 8 && e.down) had8 = true;
      }
      prevP = s.progress;
      sim.stepTick(s, champ[t].empty() ? nullptr : champ[t].data(), (int)champ[t].size());
      if (s.finished && bestExact > 1e8) {
        double dp = std::max(0.01f, s.progress - prevP);
        bestExact = (double)s.finishMs - (std::max(0.f, s.progress - L2) / dp) * 8.0;
      }

      int aSteer = 0;
      if (s.leftHeld && s.rightHeld) aSteer = (s.rawSteer > 0) ? 3 : 4;
      else if (s.leftHeld) aSteer = 1;
      else if (s.rightHeld) aSteer = 2;
      int aDrift = s.rawDriftHeld ? 1 : 0;
      if (!s.rawDriftHeld && ((!pre.triggerPhase && s.triggerPhase) || (hadD1 && hadD0 && s.triggerPhase))) {
        bool pulseL = (pre.rawSteer > 0) || (pre.rawSteer == 0 && had0Dn && !had1Dn) || (s.rawSteer > 0);
        aDrift = pulseL ? 4 : 5;
      } else if ((hadD0 && hadD1 && s.rawDriftHeld && s.activeDrift) || (!pre.activeDrift && s.activeDrift && pre.rawDriftHeld)) aDrift = 2;
      else if (s.rawDriftHeld && !s.activeDrift && s.driftStartedThisHold) aDrift = 3;
      else if (s.rawDriftHeld && !s.activeDrift && !s.driftStartedThisHold) aDrift = 6;

      int aBoost = 0;
      int preSl = Sim1636::nitroCount(pre);
      if (had5 && s.physicsState == 3 && (pre.physicsState != 3 || hadWUp || s.resultBoosterCount > pre.resultBoosterCount) && preSl >= 1) {
        aBoost = (s.resultBoosterCount - pre.resultBoosterCount >= 2) ? 6 : 2;
      } else if (had5 && pre.physicsState == 3 && pre.dualBoosterState != 6 && (s.dualBoosterState == 6 || s.physicsState == 10)) aBoost = 4;
      else if (hadWDown && pre.driftLifecycleB50 > 0.f && s.physicsState == 2) aBoost = hadWUp ? 1 : 5;
      else if (hadWUp && pre.driftLifecycleB50 == 0.f && s.physicsState == 0 && (pre.physicsState==2||pre.physicsState==3||pre.physicsState==10)) aBoost = 3;
      int aEx = (had8 && s.instantAccelerationActive && !pre.instantAccelerationActive) ? 1 : 0;

      hRef[t].aSteer = (uint8_t)aSteer;
      hRef[t].aDrift = (uint8_t)aDrift;
      rawADrift[t] = (uint8_t)aDrift;
      if (t >= 50) {
        if (aBoost != 0 && (int)hEvents.size() < MAX_BOOST_EVS - 2) hEvents.push_back({ t, (uint8_t)aBoost, {0,0,0} });
        if (aEx == 1 && (int)hEvents.size() < MAX_BOOST_EVS - 1) hEvents.push_back({ t, 8, {0,0,0} });
      }
    }
    ckpts[N] = s;

    for (int t = 0; t < N; ++t) {
      int nxt = std::min(N - 1, t + 1);
      float dx = hRef[nxt].x - hRef[t].x, dz = hRef[nxt].z - hRef[t].z;
      float d = std::hypot(dx, dz);
      if (d > 1e-4f) { hRef[t].tx = dx / d; hRef[t].tz = dz / d; } else { hRef[t].tx = hRef[t].fx; hRef[t].tz = hRef[t].fz; }
      hRef[t].nx = hRef[t].tz; hRef[t].nz = -hRef[t].tx;
    }

    int openIdx = -1;
    for (int t = 50; t < N && (int)hDrifts.size() < MAX_DRIFT_SPANS - 2; ++t) {
      uint8_t d = rawADrift[t];
      uint8_t prevD = rawADrift[t - 1];
      if (d == 4 || d == 5) {
        if (openIdx >= 0) { hDrifts[openIdx].endK = t; hDrifts[openIdx].endType = 0; openIdx = -1; }
        hDrifts.push_back({ t, t, d, 0, (uint8_t)(d == 4 ? 1 : 2), 0 });
      } else if (d == 2) {
        if (openIdx >= 0) { hDrifts[openIdx].endK = t; hDrifts[openIdx].endType = 0; openIdx = -1; }
        hDrifts.push_back({ t, N - 1, 2, 0, (uint8_t)(hRef[t].aSteer ? hRef[t].aSteer : 1), 0 });
        openIdx = (int)hDrifts.size() - 1;
      } else if (d == 1) {
        if (openIdx < 0 && prevD != 1 && prevD != 2) {
          hDrifts.push_back({ t, N - 1, 1, 0, (uint8_t)(hRef[t].aSteer ? hRef[t].aSteer : 1), 0 });
          openIdx = (int)hDrifts.size() - 1;
        }
      } else if (d == 0 || d == 3 || d == 6) {
        if (openIdx >= 0) {
          hDrifts[openIdx].endK = t;
          hDrifts[openIdx].endType = d;
          openIdx = -1;
        } else if (d != prevD && (d == 3 || d == 0 || d == 6)) {
          hDrifts.push_back({ t, t, 0, d, hRef[t].aSteer, 0 });
        }
      }
    }

    CUDA_CHECK(cudaMemcpy(dRef, hRef.data(), N * sizeof(RefNode), cudaMemcpyHostToDevice));
    CUDA_CHECK(cudaMemcpy(dDrifts, hDrifts.data(), hDrifts.size() * sizeof(DriftSpan), cudaMemcpyHostToDevice));
    CUDA_CHECK(cudaMemcpy(dEvents, hEvents.data(), hEvents.size() * sizeof(BoostEv), cudaMemcpyHostToDevice));
  };

  rebuildSpatialReference();
  std::printf("=== Pure-CUDA Spatial Closed-Loop Optimizer (GPU %d | mode=%s | B=%d) ===\n", gpuId, mode.c_str(), B);
  std::printf("Seed %s: finishMs=%d (L1=%d/L2=%d) exact=%.4fms | RefNodes=%zu Drifts=%zu Events=%zu\n",
    seedPath.c_str(), ckpts.back().finishMs, ckpts.back().lap1Ms,
    ckpts.back().finishMs - ckpts.back().lap1Ms, bestExact,
    hRef.size(), hDrifts.size(), hEvents.size());
  std::fflush(stdout);

  // Host 0-ULP verification & raw 8ms EdgeEvent baking from t = 0!
  auto verifyAndBakeGenome = [&](int candIdx, int tStart, uint8_t initHold, int initDrC, int initEvC,
                                 TickVec& outFull, double& outEx, int& outFinMs, int& outL1Ms, uint32_t& outCr) -> bool {
    SpatialGenome g{};
    CUDA_CHECK(cudaMemcpy(&g, &dCands[candIdx], sizeof(SpatialGenome), cudaMemcpyDeviceToHost));

    outFull.assign(champ.begin(), champ.begin() + tStart);
    KartState s = initS;
    for (int t = 0; t < tStart; ++t) {
      sim.stepTick(s, outFull[t].empty() ? nullptr : outFull[t].data(), (int)outFull[t].size());
    }

    SpatialCtrlState cs{};
    cs.prevIdx = tStart - 1;
    cs.prevTau = (float)(tStart - 1);
    cs.sdAcc = 0.f;
    cs.drCursor = initDrC;
    cs.evCursor = initEvC;
    cs.curHoldDrift = initHold;

    int maxSteps = (int)hRef.size() - tStart + 160;
    float prevP = s.progress;
    for (int step = 0; step < maxSteps; ++step) {
      uint8_t eAct[20], eDn[20];
      int nE = 0, curIdx = cs.prevIdx;
      stepSpatialPolicy(
        tStart, cs, g, hRef.data(), (int)hRef.size(), hDrifts.data(), (int)hDrifts.size(), hEvents.data(), (int)hEvents.size(),
        s.pos.x, s.pos.y, s.pos.z, s.vel.x, s.vel.z, s.forward.x, s.forward.z,
        s.leftHeld, s.rightHeld, s.rawDriftHeld, s.activeDrift,
        s.driftStartedThisHold, s.driftDecay, s.rawSteer, s.forwardSource,
        s.physicsState, s.stateRemainingMs, s.dualBoosterState, s.dualActiveSpeedLocked,
        s.driftLifecycleB50, s.speedSlots[0], s.speedSlots[1],
        s.committedGauge, s.pendingGauge,
        s.instantGauge, s.instantAccelerationActive, s.cachedDisplaySpeedKmh,
        sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax,
        sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
        eAct, eDn, nE, curIdx);

      std::vector<EdgeEvent> tickEv(nE);
      for (int j = 0; j < nE; ++j) tickEv[j] = { eAct[j], eDn[j] };
      outFull.push_back(tickEv);
      sim.stepTick(s, tickEv.empty() ? nullptr : tickEv.data(), nE);

      if (s.hardCrashes > 0 || s.resultCrashCount > 18) return false;
      if (s.finished) {
        // Independent pure-edge replay from t=0 to guarantee 0.000000m standalone parity!
        KartState s2 = initS;
        float p2 = 0.f;
        for (size_t t = 0; t < outFull.size(); ++t) {
          p2 = s2.progress;
          sim.stepTick(s2, outFull[t].empty() ? nullptr : outFull[t].data(), (int)outFull[t].size());
        }
        if (!s2.finished || s2.hardCrashes > 0 || s2.finishMs != s.finishMs) return false;
        double dp = std::max(0.01f, s2.progress - p2);
        outEx = (double)s2.finishMs - (std::max(0.f, s2.progress - L2) / dp) * 8.0;
        outFinMs = s2.finishMs;
        outL1Ms = s2.lap1Ms;
        outCr = s2.resultCrashCount;
        return true;
      }
      prevP = s.progress;
    }
    return false;
  };

  std::vector<int> stageStarts;
  if (mode == "precision_cascade") {
    stageStarts = { 9600, 8100, 6800, 5650, 4150, 2680, 1200, 50, 4150, 1200, 50 };
  } else if (mode == "lap1_focus") {
    stageStarts = { 50, 620, 1200, 1650, 2680, 4150, 4780, 50, 1200, 4150, 50 };
  } else if (mode == "spline_global") {
    stageStarts = { 50, 1200, 2680, 4150, 5650, 6800, 8100, 50, 2680, 50 };
  } else {
    stageStarts = { 50, 1200, 4150, 6800, 50, 1650, 4780, 50 };
  }

  uint64_t hostSeed = 0x517cc1b727220a95ULL ^ ((uint64_t)(gpuId + 1) * 0x9e3779b97f4a7c15ULL);
  auto hostNext = [&]() { hostSeed ^= hostSeed << 13; hostSeed ^= hostSeed >> 7; hostSeed ^= hostSeed << 17; return hostSeed; };

  std::vector<CandMeta> hMeta(B);
  std::vector<SimScore> hScores(B);
  int spQ = B / N_SP;

  for (size_t si = 0; si < stageStarts.size(); ++si) {
    int t0 = std::clamp(stageStarts[si], 50, (int)hRef.size() - 200);

    auto computeStageCursors = [&](int startT, uint8_t& outHold, int& outDrC, int& outEvC) {
      // Determine exact active drift hold state at startT - 1!
      outHold = rawADrift[startT - 1];
      if (outHold == 2 || outHold == 4 || outHold == 5) {
        outHold = (outHold == 2) ? 1 : 0;
      }
      outDrC = 0;
      while (outDrC < (int)hDrifts.size() && hDrifts[outDrC].endK + 28 < startT) outDrC++;
      outEvC = 0;
      while (outEvC < (int)hEvents.size() && hEvents[outEvC].trigK + 28 < startT) outEvC++;
    };

    uint8_t initHold = 0; int initDrC = 0, initEvC = 0;
    computeStageCursors(t0, initHold, initDrC, initEvC);

    // Initialize all 128 elites to zero-offset SpatialGenome (exact current champion!)
    CUDA_CHECK(cudaMemset(dElites, 0, (size_t)MAX_ELITES * sizeof(SpatialGenome)));

    int spCnt[N_SP] = { 1, 1, 1, 1 };
    int spFocus[N_SP][SP_CAP] = {};
    double spBestSaved[N_SP] = { bestExact, 1e9, 1e9, 1e9 };

    std::printf("\n--- [GPU %d | SPATIAL CLOSED-LOOP | mode=%s | t0=%5d .. FINISH | curBest=%.4fms] ---\n",
      gpuId, mode.c_str(), t0, bestExact);
    std::fflush(stdout);

    auto tStage0 = std::chrono::steady_clock::now();
    for (int gen = 0; gen < gensPerStage; ++gen) {
      for (int sp = 0; sp < N_SP; ++sp) {
        int baseSlot = sp * SP_CAP;
        int nE = spCnt[sp];
        int i0 = sp * spQ;
        int i1 = (sp == N_SP - 1) ? B : (sp + 1) * spQ;
        for (int i = i0; i < i1; ++i) {
          int localIdx = (i == i0) ? 0 : (int)(hostNext() % (uint64_t)nE);
          int localB   = (nE > 1) ? (int)(hostNext() % (uint64_t)nE) : 0;
          hMeta[i].parentA = baseSlot + localIdx;
          hMeta[i].parentB = baseSlot + localB;
          hMeta[i].focusNode = spFocus[sp][localIdx];
          hMeta[i].species = (uint32_t)sp;
        }
      }
      CUDA_CHECK(cudaMemcpy(dMeta, hMeta.data(), (size_t)B * sizeof(CandMeta), cudaMemcpyHostToDevice));

      sim1636_cuda::KartState dInit{};
      std::memcpy(&dInit, &ckpts[t0], sizeof(dInit));
      CUDA_CHECK(cudaMemcpy(dInitBuf, &dInit, sizeof(dInit), cudaMemcpyHostToDevice));
      int maxSimTicks = (int)hRef.size() - t0 + 140;

      kernel_mutate_genomes<<<B, 128>>>(B, t0, (int)hRef.size(), modeId, hostNext(), dMeta, dElites, dCands);
      kernel_sim_spatial<<<(B + 127) / 128, 128>>>(
        B, t0, maxSimTicks, initHold, initDrC, initEvC, dInitBuf, dTunBuf, th,
        dTris, dCO, dCC, dFT, dRt,
        dRef, (int)hRef.size(), dDrifts, (int)hDrifts.size(), dEvents, (int)hEvents.size(),
        dCands, dScores);
      CUDA_CHECK(cudaMemcpy(hScores.data(), dScores, (size_t)B * sizeof(SimScore), cudaMemcpyDeviceToHost));

      struct FItem { float ex; int idx; int l1; };
      struct CItem { float prog; int idx; int cNode; };

      std::vector<int32_t> srcIdx, dstSlot;
      int globalBestCand = -1;
      float globalBestEx = (float)bestExact;
      int spNewTopoCand[N_SP] = { -1, -1, -1, -1 };
      std::string spSummary;

      for (int sp = 0; sp < N_SP; ++sp) {
        int i0 = sp * spQ;
        int i1 = (sp == N_SP - 1) ? B : (sp + 1) * spQ;
        std::vector<FItem> fins;
        std::vector<CItem> crs;
        for (int i = i0; i < i1; ++i) {
          const auto& sc = hScores[i];
          if (sc.finishMs > 0 && sc.crashNode == 999999) {
            // Check global record across ALL species (even before topo filter!)
            if (sc.exactFinishMs < globalBestEx - 1e-4f) {
              globalBestEx = sc.exactFinishMs;
              globalBestCand = i;
            }
            // Species 3 strictly protects structurally distinct topologies!
            if (sp == 3 && !sc.isTopoDiff) continue;
            fins.push_back({ sc.exactFinishMs, i, sc.lap1Ms });
          } else if (sc.crashNode < 999999) {
            if (sp == 3 && !sc.isTopoDiff) continue;
            crs.push_back({ sc.crashProgress, i, sc.crashNode });
          }
        }
        std::sort(fins.begin(), fins.end(), [](const FItem& a, const FItem& b) { return a.ex < b.ex; });
        std::sort(crs.begin(), crs.end(), [](const CItem& a, const CItem& b) { return a.prog > b.prog; });

        if (sp == 3 && !fins.empty() && fins[0].ex < spBestSaved[3] - 0.5) {
          spNewTopoCand[3] = fins[0].idx;
        }

        int baseSlot = sp * SP_CAP;
        int nSel = 0;
        for (size_t k = 0; k < fins.size() && nSel < 20; ++k) {
          if (nSel >= 4 && std::fabs(fins[k].ex - fins[k - 1].ex) < 1e-5f && (k % 3 != 0)) continue;
          srcIdx.push_back(fins[k].idx);
          dstSlot.push_back(baseSlot + nSel);
          spFocus[sp][nSel] = 0;
          nSel++;
        }
        for (size_t k = 0; k < crs.size() && nSel < SP_CAP; ++k) {
          if (k > 0 && std::fabs(crs[k].prog - crs[k - 1].prog) < 1e-2f && (k % 2 != 0)) continue;
          srcIdx.push_back(crs[k].idx);
          dstSlot.push_back(baseSlot + nSel);
          spFocus[sp][nSel] = crs[k].cNode;
          nSel++;
        }
        if (nSel > 0) spCnt[sp] = nSel;

        char buf[112];
        if (!fins.empty()) {
          std::snprintf(buf, sizeof(buf), "sp%d=%.3fms[L1:%d](%zu)", sp, fins[0].ex, fins[0].l1, fins.size());
        } else {
          std::snprintf(buf, sizeof(buf), "sp%d=%.1fm(cr)", sp, crs.empty() ? 0.f : crs[0].prog);
        }
        if (sp > 0) spSummary += " | ";
        spSummary += buf;
      }

      if (spNewTopoCand[3] >= 0 && spNewTopoCand[3] != globalBestCand) {
        TickVec spBaked;
        double cpuEx = 1e9; int fMs = 0, l1Ms = 0; uint32_t cr = 0;
        if (verifyAndBakeGenome(spNewTopoCand[3], t0, initHold, initDrC, initEvC, spBaked, cpuEx, fMs, l1Ms, cr) &&
            cpuEx < spBestSaved[3] - 0.5) {
          spBestSaved[3] = cpuEx;
          std::string spPath = outPath + ".topo.json";
          saveJson(spPath, spBaked, cpuEx, fMs);
          std::printf("  ✨ [GPU %d GEN %d TOPO] NEW DISTINCT TOPOLOGY FINISHER! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u -> %s\n",
            gpuId, gen, fMs, l1Ms, fMs - l1Ms, cpuEx, cr, spPath.c_str());
          std::fflush(stdout);
        }
      }

      bool rebased = false;
      if (globalBestCand >= 0) {
        TickVec candFull;
        double cpuEx = 1e9; int fMs = 0, l1Ms = 0; uint32_t cr = 0;
        if (verifyAndBakeGenome(globalBestCand, t0, initHold, initDrC, initEvC, candFull, cpuEx, fMs, l1Ms, cr) &&
            cpuEx < bestExact - 1e-4) {
          double gainMs = bestExact - cpuEx;
          champ = std::move(candFull);
          rebuildSpatialReference();
          saveJson(outPath, champ, bestExact, fMs);
          std::printf("  🏆 [GPU %d GEN %d SP %d] NEW 0-ULP SPATIAL RECORD! finishMs=%d (L1=%d/L2=%d) exact=%.4fms (-%.4fms!) cr=%u ticks=%zu -> %s\n",
            gpuId, gen, globalBestCand / spQ, fMs, l1Ms, fMs - l1Ms, bestExact, gainMs, cr, champ.size(), outPath.c_str());
          std::fflush(stdout);
          // Self-rebase spatial reference onto the new faster trajectory and reset elites to theta=0!
          t0 = std::clamp(t0, 50, (int)hRef.size() - 200);
          computeStageCursors(t0, initHold, initDrC, initEvC);
          CUDA_CHECK(cudaMemset(dElites, 0, (size_t)MAX_ELITES * sizeof(SpatialGenome)));
          for (int sp = 0; sp < N_SP; ++sp) {
            spCnt[sp] = 1;
            std::memset(spFocus[sp], 0, sizeof(spFocus[sp]));
          }
          rebased = true;
        }
      }

      if (!rebased && !srcIdx.empty()) {
        int totG = (int)srcIdx.size();
        CUDA_CHECK(cudaMemcpy(dSrcIdx, srcIdx.data(), totG * 4, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMemcpy(dDstSlot, dstSlot.data(), totG * 4, cudaMemcpyHostToDevice));
        kernel_gather_genomes<<<totG, 128>>>(totG, dSrcIdx, dDstSlot, dCands, dElites);
        CUDA_CHECK(cudaDeviceSynchronize());
      }

      if (gen % 25 == 0 || gen == gensPerStage - 1) {
        double elS = std::chrono::duration<double>(std::chrono::steady_clock::now() - tStage0).count();
        double gps = (gen + 1) / std::max(1e-3, elS);
        std::printf("  [G%d t0=%5d g=%4d %.2f/s] %s\n", gpuId, t0, gen, gps, spSummary.c_str());
        std::fflush(stdout);
      }
    }
  }
  return 0;
}
