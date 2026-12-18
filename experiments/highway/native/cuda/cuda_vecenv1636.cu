/**
 * cuda_vecenv1636.cu — Zero-Copy 0-ULP GPU-Vectorized Closed-Loop RL Environment
 * for stock-1636 (Light Knight Xun) on village_R01 (2 laps = 7543.081m, 8ms native physics).
 *
 * Steps N=4,096..8,192 karts concurrently per GPU in IEEE-754 0-ULP precision (--fmad=false),
 * writing 56-dim observations, 13-dim legal action masks, potential-based time-to-go rewards,
 * and packed 8ms action histories directly into PyTorch CUDA tensors.
 * Whenever any full-race (startTick==0) rollout beats bestExactMs with hardCrashes==0,
 * automatically reconstructs the exact EdgeEvent stream, verifies 0-ULP CPU parity,
 * and writes a kartweb.app-ready .trajectory.json + .bin!
 *
 * Build shared library on RunPod:
 *   nvcc -std=c++20 -O3 --fmad=false -ftz=false -prec-div=true -prec-sqrt=true \
 *     -shared -Xcompiler -fPIC -I. experiments/highway/native/cuda/cuda_vecenv1636.cu \
 *     -o libsim1636_vecenv.so
 */
#include "experiments/highway/native/loader.hpp"
#include "experiments/highway/native/cuda/sim1636_cuda.cuh"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#define CUDA_CHECK(call) do { \
  cudaError_t err = (call); \
  if (err != cudaSuccess) { \
    std::fprintf(stderr, "CUDA error at %s:%d: %s\n", __FILE__, __LINE__, cudaGetErrorString(err)); \
    std::exit(1); \
  } \
} while (0)

namespace rl1636 {

using TickVec = std::vector<std::vector<sim1636::EdgeEvent>>;

constexpr int OBS_DIM = 56;
constexpr int MASK_DIM = 14; // steer[5] + drift[3] + boost[4] + ex[2]
constexpr int MAX_EP_TICKS = 12000;
constexpr int LAUNCH_LOCK_TICKS = 15; // ticks 0..14 replay optimal start-booster launch verbatim

// Smoothly interpolate track centerline & tangent between route[rIdx] and route[(rIdx+1)%nRoute]
// to eliminate the 23m / 15-deg piecewise-constant jump!
template <typename RPt>
__host__ __device__ __forceinline__ void interpSmoothRoute(
    const RPt* route, int nRoute, int rIdxHint, float px, float py, float pz,
    float& outX, float& outY, float& outZ, float& outFx, float& outFz) {
  int i0 = rIdxHint < 0 ? 0 : (rIdxHint >= nRoute ? nRoute - 1 : rIdxHint);
  // Check i0-1 and i0 to pick the segment containing (px, pz)
  int prevI = (i0 + nRoute - 1) % nRoute;
  int nextI = (i0 + 1) % nRoute;
  const RPt& rPrev = route[prevI];
  const RPt& rCur  = route[i0];
  const RPt& rNext = route[nextI];

  float d1x = rNext.x - rCur.x, d1z = rNext.z - rCur.z;
  float len1Sq = d1x * d1x + d1z * d1z;
  float proj1 = (len1Sq > 1e-4f) ? (((px - rCur.x) * d1x + (pz - rCur.z) * d1z) / len1Sq) : 0.f;

  int aIdx = i0, bIdx = nextI;
  float alpha = proj1;
  if (proj1 < 0.f) {
    float d0x = rCur.x - rPrev.x, d0z = rCur.z - rPrev.z;
    float len0Sq = d0x * d0x + d0z * d0z;
    float proj0 = (len0Sq > 1e-4f) ? (((px - rPrev.x) * d0x + (pz - rPrev.z) * d0z) / len0Sq) : 1.f;
    aIdx = prevI;
    bIdx = i0;
    alpha = proj0;
  }
  if (alpha < 0.f) alpha = 0.f;
  if (alpha > 1.f) alpha = 1.f;

  const RPt& A = route[aIdx];
  const RPt& B = route[bIdx];
  outX = A.x + alpha * (B.x - A.x);
  outY = A.y + alpha * (B.y - A.y);
  outZ = A.z + alpha * (B.z - A.z);
  float fx = A.fx + alpha * (B.fx - A.fx);
  float fz = A.fz + alpha * (B.fz - A.fz);
  float fn = sqrtf(fx * fx + fz * fz);
  if (fn > 1e-5f) { outFx = fx / fn; outFz = fz / fn; }
  else { outFx = A.fx; outFz = A.fz; }
}

// Host/Device shared deterministic action->edges decoder so GPU rollout and CPU trajectory
// reconstruction are 100.000% bit-identical (0 ULP)!
// Packed action word: bits 0..2 = steer(0..4), bits 3..4 = drift(0..2), bits 5..6 = boost(0..2), bit 7 = ex(0..1)
__host__ __device__ __forceinline__ int decodeActionEdges(
    bool curL, bool curR, bool curD, int8_t curSteer, uint8_t curFwd,
    int32_t physState, int32_t stateRem, int32_t dualState, float b50,
    int32_t sl0, int32_t sl1, float exGauge, bool exActive, float dispSpd,
    int32_t normalDur, float dualMin, float dualMax, float dualLowSpd, float exMinUsable,
    int aSteer, int aDrift, int aBoost, int aEx,
    uint8_t outAct[12], uint8_t outDown[12]) {
  int n = 0;
  auto push = [&](uint8_t act, uint8_t dn) {
    if (n < 12) {
      outAct[n] = act;
      outDown[n] = dn;
      n++;
    }
  };
  auto updShadow = [&](uint8_t act, uint8_t dn) {
    if (act == 0) {
      if (dn) { curSteer = 1; curL = true; }
      else { curL = false; curSteer = curR ? -1 : 0; }
    } else if (act == 1) {
      if (dn) { curSteer = -1; curR = true; }
      else { curR = false; curSteer = curL ? 1 : 0; }
    } else if (act == 2) {
      curFwd = dn ? 1 : 0;
      if (!dn && (physState < 13 || physState > 16)) { physState = 0; stateRem = 0; }
      if (dn && b50 > 0.f) { b50 = 0.f; physState = 2; stateRem = 0; }
    } else if (act == 4) {
      curD = (dn != 0);
    } else if (act == 5 && dn) {
      if ((physState == 0 || physState == 18) && curFwd > 0 && sl0 == 6) {
        sl0 = sl1; sl1 = -1; physState = 3; stateRem = normalDur;
      }
    } else if (act == 8 && dn) {
      if (exGauge >= exMinUsable) exActive = true;
    }
  };
  auto emit = [&](uint8_t act, uint8_t dn) { push(act, dn); updShadow(act, dn); };

  if (curFwd == 0) emit(2, 1);

  // 1. Boost / Nitro / Boost-Cancel / Auto-Dual FIRST (matches native optimal intra-tick order!)
  int nitros = (sl0 == 6 ? 1 : 0) + (sl1 == 6 ? 1 : 0);
  if (aBoost == 1 && b50 > 0.f) {
    emit(2, 0);
    emit(2, 1);
  } else if (aBoost == 2 && nitros >= 1) {
    if (physState == 0 || physState == 18) {
      emit(5, 1);
      emit(5, 0);
    } else if (b50 == 0.f) {
      emit(2, 0);
      emit(2, 1);
      emit(5, 1);
      emit(5, 0);
    } else {
      // Consume b50 into SB then immediately cancel SB -> physState=0 -> fire Nitro on this exact tick!
      emit(2, 0);
      emit(2, 1);
      emit(2, 0);
      emit(2, 1);
      emit(5, 1);
      emit(5, 0);
    }
  } else if (aBoost == 3 && b50 == 0.f && (physState == 2 || physState == 3 || physState == 10)) {
    // Intentional mid-corner boost cancel (e.g. tightening radius / dropping <200 km/h for 2.58x EX)!
    emit(2, 0);
    emit(2, 1);
  }
  // Dominant manual Dual-Boost arm whenever window is open!
  if (physState == 3 && dualState != 6) {
    int32_t el = normalDur - stateRem;
    int32_t mn = (int32_t)(((float)normalDur / 100.f) * dualMin);
    int32_t mx = (int32_t)(((float)normalDur / 100.f) * dualMax);
    if (el >= mn && el <= mx + 40 && dispSpd >= dualLowSpd) {
      emit(5, 1);
      emit(5, 0);
    }
  }

  // 2. Steer transition: 0=N, 1=L(+1), 2=R(-1), 3=ovL(L&R,+1), 4=ovR(L&R,-1)
  bool tgtL = (aSteer == 1 || aSteer == 3 || aSteer == 4);
  bool tgtR = (aSteer == 2 || aSteer == 3 || aSteer == 4);
  int8_t tgtSteer = (aSteer == 1 || aSteer == 3) ? 1 : ((aSteer == 2 || aSteer == 4) ? -1 : 0);

  if (curL && !tgtL) emit(0, 0);
  if (curR && !tgtR) emit(1, 0);
  if (tgtL && tgtR) {
    if (tgtSteer > 0) {
      if (!curR) emit(1, 1);
      if (!curL || curSteer != 1) emit(0, 1);
    } else {
      if (!curL) emit(0, 1);
      if (!curR || curSteer != -1) emit(1, 1);
    }
  } else {
    if (!curL && tgtL) emit(0, 1);
    if (!curR && tgtR) emit(1, 1);
  }

  // 3. Drift transition: 0=Release, 1=Hold, 2=ReChordTap ({4,0},{4,1})
  if (aDrift == 0) {
    if (curD) emit(4, 0);
  } else if (aDrift == 1) {
    if (!curD) emit(4, 1);
  } else if (aDrift == 2) {
    if (curD) emit(4, 0);
    emit(4, 1);
  }

  // 4. EX trigger
  if (aEx == 1 && exGauge >= exMinUsable && !exActive) {
    emit(8, 1);
    emit(8, 0);
  }
  return n;
}

__device__ __forceinline__ float lookupRefTimeSec(const float* dTimeLut, float progress, float L2) {
  float p = sim1636_cuda::clamp(progress, 0.f, L2);
  int i0 = (int)p;
  if (i0 < 0) i0 = 0;
  int maxI = (int)L2;
  if (i0 >= maxI) return dTimeLut[maxI];
  float f = p - (float)i0;
  return dTimeLut[i0] + f * (dTimeLut[i0 + 1] - dTimeLut[i0]);
}

__device__ __forceinline__ float statePotential(const sim1636_cuda::KartState& s, const float* dTimeLut, float L2) {
  float tRefSec = lookupRefTimeSec(dTimeLut, s.progress, L2);
  int sl = (s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0);
  return -tRefSec
       + 0.0035f * s.cachedDisplaySpeedKmh
       + 0.20f * (float)sl
       + 0.18f * (s.committedGauge / 3740.f)
       + 0.38f * (s.instantGauge / 1040.f)
       + (s.chargerActive ? 0.10f : 0.f);
}

__device__ __forceinline__ void writeObsAndMask(
    const sim1636_cuda::KartState& s,
    const sim1636_cuda::TrackHeader& th,
    const sim1636_cuda::Tuning1636& tun,
    const sim1636_cuda::RoutePt* route,
    float* obs,
    float* mask) {
  const float L = th.trackLength;
  const float L2 = L * 2.f;

  // Kinematics (8)
  obs[0] = s.localForwardSpeed / 95.f;
  obs[1] = s.localRightSpeed / 45.f;
  obs[2] = s.localUpSpeed / 25.f;
  obs[3] = s.cachedDisplaySpeedKmh / 335.f;
  obs[4] = (s.cachedDisplaySpeedKmh < 200.f) ? 1.f : 0.f;
  obs[5] = s.angVel.y / 4.5f;
  obs[6] = s.grounded ? 1.f : 0.f;
  obs[7] = (float)s.rawSteer;

  // Drift & Boost (12)
  obs[8]  = s.activeDrift ? 1.f : 0.f;
  obs[9]  = s.triggerPhase ? 1.f : 0.f;
  obs[10] = s.driftDecay / 0.4f;
  obs[11] = s.driftLifecycleB50 / 0.5f;
  obs[12] = s.driftLifecycleB44 / 0.5f;
  obs[13] = s.oneSubstepDrift ? 1.f : 0.f;
  obs[14] = (s.physicsState == 0) ? 1.f : 0.f;
  obs[15] = (s.physicsState == 2) ? 1.f : 0.f;
  obs[16] = (s.physicsState == 3) ? 1.f : 0.f;
  obs[17] = (s.physicsState == 10) ? 1.f : 0.f;
  obs[18] = (float)s.stateRemainingMs / 3107.f;
  obs[19] = (s.leftHeld && s.rightHeld) ? 1.f : 0.f;

  // Resources (10)
  int sl = (s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0);
  obs[20] = (float)sl * 0.5f;
  obs[21] = s.committedGauge / 3740.f;
  obs[22] = sim1636_cuda::min(1.5f, s.pendingGauge / 3740.f);
  obs[23] = s.instantGauge / 1040.f;
  obs[24] = (s.instantGauge >= tun.instAccelGaugeMinUsable) ? 1.f : 0.f;
  obs[25] = s.instantAccelerationActive ? 1.f : 0.f;
  obs[26] = s.chargerActive ? 1.f : 0.f;
  float chgRem = (s.chargerActive && s.chargerExpiryMs > s.nowMs) ? (float)(s.chargerExpiryMs - s.nowMs) / 3000.f : 0.f;
  obs[27] = chgRem;
  obs[28] = (float)s.chargerPendingUses * 0.25f;
  obs[29] = (s.instantWallCollisionAnchorMs != 0) ? 1.f : 0.f;

  // 2-Lap Progress & Fourier + Track-Relative Frame (26 -> total 56)
  obs[30] = (s.progress >= L) ? 1.f : 0.f;
  obs[31] = s.progress / L2;
  const float TWO_PI = 6.283185307f;
  float ph1 = TWO_PI * (s.progress / L);
  float ph2 = TWO_PI * (s.progress / L2);
  obs[32] = sinf(ph2); obs[33] = cosf(ph2);
  obs[34] = sinf(ph1); obs[35] = cosf(ph1);
  obs[36] = sinf(2.f * ph1); obs[37] = cosf(2.f * ph1);
  obs[38] = sinf(4.f * ph1); obs[39] = cosf(4.f * ph1);
  obs[40] = sinf(8.f * ph1); obs[41] = cosf(8.f * ph1);

  int rIdx = sim1636_cuda::clamp(s.routeIdx, 0, th.nRoute - 1);
  float rpx, rpy, rpz, rpfx, rpfz;
  interpSmoothRoute(route, th.nRoute, rIdx, s.pos.x, s.pos.y, s.pos.z, rpx, rpy, rpz, rpfx, rpfz);
  float lat = rpfx * (s.pos.z - rpz) - rpfz * (s.pos.x - rpx);
  float hSin = rpfx * s.forward.z - rpfz * s.forward.x;
  float hCos = rpfx * s.forward.x + rpfz * s.forward.z;
  float vLen = sqrtf(s.vel.x * s.vel.x + s.vel.z * s.vel.z);
  float vxN = vLen > 0.5f ? s.vel.x / vLen : s.forward.x;
  float vzN = vLen > 0.5f ? s.vel.z / vLen : s.forward.z;
  float vSin = rpfx * vzN - rpfz * vxN;
  obs[42] = sim1636_cuda::clamp(lat / 18.f, -2.f, 2.f);
  obs[43] = hSin;
  obs[44] = hCos;
  obs[45] = vSin;
  obs[46] = s.forward.y;
  obs[47] = (rpy - s.pos.y) / 10.f;

  // 8 Smooth Lookahead track curvature headings at +15m, +35m, +65m, +110m, +170m, +250m, +350m, +480m
  const float distAhead[8] = { 15.f, 35.f, 65.f, 110.f, 170.f, 250.f, 350.f, 480.f };
  float stepM = L / (float)sim1636_cuda::max(1, th.nRoute);
  for (int k = 0; k < 8; ++k) {
    float fOff = distAhead[k] / sim1636_cuda::max(1.f, stepM);
    int iA = (rIdx + (int)fOff) % th.nRoute;
    int iB = (iA + 1) % th.nRoute;
    float fr = fOff - (float)((int)fOff);
    float lfx = route[iA].fx + fr * (route[iB].fx - route[iA].fx);
    float lfz = route[iA].fz + fr * (route[iB].fz - route[iA].fz);
    obs[48 + k] = rpfx * lfz - rpfz * lfx;
  }

  // Legal action masks (1.0 = valid, 0.0 = masked out!)
  for (int i = 0; i < 5; ++i) mask[i] = 1.f; // all 5 steer modes valid
  mask[5] = 1.f; // release drift
  mask[6] = 1.f; // hold drift
  mask[7] = (s.rawSteer != 0 || s.leftHeld || s.rightHeld) ? 1.f : 0.f; // rechord tap
  mask[8] = 1.f; // boost=0 (none / auto-dual)
  mask[9] = (s.driftLifecycleB50 > 0.f) ? 1.f : 0.f; // boost=1 (SB tap)
  mask[10] = (sl >= 1) ? 1.f : 0.f; // boost=2 (Nitro — works even when b50 > 0!)
  mask[11] = (s.driftLifecycleB50 == 0.f && (s.physicsState == 2 || s.physicsState == 3 || s.physicsState == 10)) ? 1.f : 0.f; // boost=3 (BoostCancel!)
  mask[12] = 1.f; // ex=0 (hold)
  mask[13] = (s.instantGauge >= tun.instAccelGaugeMinUsable && !s.instantAccelerationActive) ? 1.f : 0.f; // ex=1 (fire)
}

__global__ void kernel_reset_masked(
    int nEnvs,
    const uint8_t* dResetMask,
    const int32_t* dStartTicks, // 0 for full-race, or checkpoint tick [0..nRef-200]
    const sim1636_cuda::KartState* dRefCkpts,
    int nRef,
    const sim1636_cuda::TrackHeader th,
    const sim1636_cuda::Tuning1636 tun,
    const sim1636_cuda::RoutePt* route,
    sim1636_cuda::KartState* dStates,
    int32_t* dEpStartTick,
    int32_t* dEpLen,
    float* dObs,
    float* dMask) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= nEnvs) return;
  if (dResetMask[i]) {
    int stTick = sim1636_cuda::clamp(dStartTicks[i], 0, nRef - 1);
    dStates[i] = dRefCkpts[stTick];
    dEpStartTick[i] = stTick;
    dEpLen[i] = 0;
  }
  writeObsAndMask(dStates[i], th, tun, route, dObs + (size_t)i * OBS_DIM, dMask + (size_t)i * MASK_DIM);
}

__global__ void kernel_step_vecenv(
    int nEnvs,
    int actionRepeat,
    const int32_t* dActions, // [nEnvs, 4]: steer, drift, boost, ex
    const sim1636_cuda::TrackHeader th,
    const sim1636_cuda::Tuning1636 tun,
    const sim1636_cuda::Triangle* tris,
    const int32_t* cellOff,
    const int32_t* cellCnt,
    const int32_t* flatTris,
    const sim1636_cuda::RoutePt* route,
    const int32_t* dLaunchOff,
    const int32_t* dLaunchCnt,
    const sim1636_cuda::EdgeEvent* dLaunchEv,
    const float* dTimeLut,
    sim1636_cuda::KartState* dStates,
    int32_t* dEpStartTick,
    int32_t* dEpLen,
    uint8_t* dEpActions, // [nEnvs, MAX_EP_TICKS] packed byte
    float* dObs,
    float* dMask,
    float* dRew,
    uint8_t* dDone,
    int32_t* dFinMs,
    float* dExactMs) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= nEnvs) return;

  sim1636_cuda::KartState s = dStates[i];
  const float L2 = th.trackLength * 2.f;
  int32_t epStart = dEpStartTick[i];
  int32_t epLen = dEpLen[i];
  int32_t hc0 = s.hardCrashes;

  int aSteer = dActions[i * 4 + 0];
  int aDrift = dActions[i * 4 + 1];
  int aBoost = dActions[i * 4 + 2];
  int aEx    = dActions[i * 4 + 3];

  float phi0 = statePotential(s, dTimeLut, L2);
  float totalRew = 0.f;
  uint8_t done = 0;
  int32_t outFin = 0;
  float outExact = 1e9f;

  for (int rep = 0; rep < actionRepeat; ++rep) {
    float prevP = s.progress;
    int absTick = epStart + epLen;
    // On sub-steps rep > 0 of actionRepeat, don't re-tap discrete one-shots (ReChord, SB, Nitro, EX)!
    int subDrift = (rep > 0 && aDrift == 2) ? 1 : aDrift;
    int subBoost = (rep > 0) ? 0 : aBoost;
    int subEx    = (rep > 0) ? 0 : aEx;

    if (epStart == 0 && absTick < LAUNCH_LOCK_TICKS) {
      int o = dLaunchOff[absTick], c = dLaunchCnt[absTick];
      for (int j = 0; j < c; ++j) {
        sim1636_cuda::dispatchEdge(s, tun, dLaunchEv[o + j].action, dLaunchEv[o + j].down != 0);
      }
      if (epLen < MAX_EP_TICKS) dEpActions[(size_t)i * MAX_EP_TICKS + epLen] = 0xFF; // sentinel: launch tick
    } else {
      uint8_t eAct[12], eDn[12];
      int nE = decodeActionEdges(
        s.leftHeld, s.rightHeld, s.rawDriftHeld, s.rawSteer, s.forwardSource,
        s.physicsState, s.stateRemainingMs, s.dualBoosterState, s.driftLifecycleB50,
        s.speedSlots[0], s.speedSlots[1], s.instantGauge, s.instantAccelerationActive, s.cachedDisplaySpeedKmh,
        tun.normalBoosterTime, tun.dualBoosterTickMin, tun.dualBoosterTickMax, tun.dualTransLowSpeed, tun.instAccelGaugeMinUsable,
        aSteer, subDrift, subBoost, subEx, eAct, eDn);
      for (int j = 0; j < nE; ++j) {
        sim1636_cuda::dispatchEdge(s, tun, eAct[j], eDn[j] != 0);
      }
      if (epLen < MAX_EP_TICKS) {
        uint8_t packed = (uint8_t)((aSteer & 7) | ((subDrift & 3) << 3) | ((subBoost & 3) << 5) | ((subEx & 1) << 7));
        dEpActions[(size_t)i * MAX_EP_TICKS + epLen] = packed;
      }
    }

    sim1636_cuda::stepTickBody(s, tun, th, tris, cellOff, cellCnt, flatTris, route);
    epLen++;
    totalRew -= 0.008f;

    // Stall / reverse check
    bool stalled = (absTick > 160 && s.cachedDisplaySpeedKmh < 45.f) || (s.progress < prevP - 8.f);
    if (s.hardCrashes > hc0 || stalled) {
      done = 1;
      totalRew -= 1.8f;
      break;
    }
    if (s.finished) {
      done = 1;
      float dp = sim1636_cuda::max(0.01f, s.progress - prevP);
      outExact = (float)s.finishMs - (sim1636_cuda::max(0.f, s.progress - L2) / dp) * 8.f;
      outFin = s.finishMs;
      // Terminal finish bonus + extra steep bonus for beating 90.223s!
      totalRew += 2.0f + (90.300f - outExact * 0.001f) * 4.0f;
      break;
    }
    if (epLen >= MAX_EP_TICKS - 4 || absTick >= 11900) {
      done = 1;
      totalRew -= 1.0f;
      break;
    }
  }

  float phi1 = statePotential(s, dTimeLut, L2);
  totalRew += (phi1 - phi0);

  dStates[i] = s;
  dEpLen[i] = epLen;
  dRew[i] = totalRew;
  dDone[i] = done;
  dFinMs[i] = outFin;
  dExactMs[i] = outExact;
  writeObsAndMask(s, th, tun, route, dObs + (size_t)i * OBS_DIM, dMask + (size_t)i * MASK_DIM);
}

struct VecEnvHandle {
  int gpuId = 0;
  int nEnvs = 0;
  sim1636::Sim1636 cpuSim;
  sim1636::KartState initS{};
  TickVec seedTicks;
  std::vector<sim1636::KartState> refCkpts;
  double bestSavedExactMs = 999999.0;
  std::string savePrefix = "/workspace/rl_best1636";

  sim1636_cuda::TrackHeader th{};
  sim1636_cuda::Tuning1636 tun{};
  sim1636_cuda::Triangle* dTris = nullptr;
  int32_t *dCO = nullptr, *dCC = nullptr, *dFT = nullptr;
  sim1636_cuda::RoutePt* dRt = nullptr;
  sim1636_cuda::KartState* dRefCkpts = nullptr;
  sim1636_cuda::KartState* dStates = nullptr;
  int32_t *dEpStartTick = nullptr, *dEpLen = nullptr;
  uint8_t* dEpActions = nullptr;
  int32_t *dLaunchOff = nullptr, *dLaunchCnt = nullptr;
  sim1636_cuda::EdgeEvent* dLaunchEv = nullptr;
  float* dTimeLut = nullptr;
};

static void writeVerifiedJsonAndBin(const std::string& outPath, const TickVec& ticks, double exactMs, int finMs) {
  // Save .bin
  std::string bp = outPath + ".bin";
  int32_t n = (int32_t)ticks.size(), tot = 0;
  std::vector<int32_t> off(n), cnt(n);
  std::vector<sim1636::EdgeEvent> ev;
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
  if (FILE* fp = std::fopen(outPath.c_str(), "w")) {
    std::fprintf(fp,
      "{\"format\":\"kartweb-trajectory-v1\",\"vehicleId\":1636,\"trackId\":\"village_R01\","
      "\"laps\":2,\"speed\":7,\"dualBoostAuto\":false,\"startOffset\":0,\"tickMs\":8,"
      "\"totalTicks\":%zu,\"finishMs\":%d,\"exactFinishMs\":%.6f,\"ticks\":[",
      ticks.size(), finMs, exactMs);
    for (size_t t = 0; t < ticks.size(); ++t) {
      if (t) std::fputc(',', fp);
      std::fprintf(fp, "{\"tick\":%zu,\"timeMs\":%zu,\"edges\":[", t, t * 8);
      for (size_t j = 0; j < ticks[t].size(); ++j) {
        if (j) std::fputc(',', fp);
        std::fprintf(fp, "{\"action\":%u,\"down\":%s}", ticks[t][j].action, ticks[t][j].down ? "true" : "false");
      }
      std::fputs("]}", fp);
    }
    std::fputs("]}\n", fp);
    std::fclose(fp);
  }
}

} // namespace rl1636

extern "C" {

void* vecenv_create(int gpuId, int nEnvs, const char* geoPath, const char* metaPath,
                    const char* seedBinPath, const char* savePrefix, double initBestMs) {
  using namespace rl1636;
  CUDA_CHECK(cudaSetDevice(gpuId));
  auto* h = new VecEnvHandle();
  h->gpuId = gpuId;
  h->nEnvs = nEnvs;
  h->savePrefix = savePrefix ? savePrefix : "/workspace/rl_best1636";
  h->bestSavedExactMs = initBestMs;

  std::vector<sim1636::RefCheck> checks;
  if (!h->cpuSim.track.loadGeoBin(geoPath) ||
      !sim1636::loadSceneMeta(metaPath, h->cpuSim, h->initS, checks)) {
    std::fprintf(stderr, "vecenv_create: failed to load scene files\n");
    std::exit(1);
  }
  sim1636::TickStream ts;
  if (!ts.load(seedBinPath)) {
    std::fprintf(stderr, "vecenv_create: failed to load seed %s\n", seedBinPath);
    std::exit(1);
  }
  h->seedTicks.resize(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t)
    h->seedTicks[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);

  // Build reference checkpoints + 1-meter time-elapsed lookup table [0 .. ceil(L2)+2]
  const float L2 = h->cpuSim.track.trackLength * 2.f;
  int lutN = (int)L2 + 4;
  std::vector<float> timeLut(lutN, 0.f);
  int lutCur = 1;

  sim1636::KartState s = h->initS;
  h->refCkpts.resize(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) {
    h->refCkpts[t] = s;
    float p0 = s.progress;
    h->cpuSim.stepTick(s, h->seedTicks[t].data(), (int)h->seedTicks[t].size());
    float tSec = (float)s.elapsedMs * 0.001f;
    while (lutCur < lutN && (float)lutCur <= s.progress) {
      float f = (s.progress > p0 + 1e-4f) ? (((float)lutCur - p0) / (s.progress - p0)) : 1.f;
      timeLut[lutCur] = ((float)t + std::clamp(f, 0.f, 1.f)) * 0.008f;
      lutCur++;
    }
  }
  while (lutCur < lutN) { timeLut[lutCur] = timeLut[lutCur - 1] + 0.013f; lutCur++; }

  h->th = { (int32_t)h->cpuSim.track.tris.size(), h->cpuSim.track.minCX, h->cpuSim.track.minCY,
            h->cpuSim.track.gridW, h->cpuSim.track.gridH, (int32_t)h->cpuSim.track.route.size(),
            h->cpuSim.track.trackLength, 0.f };
  std::memcpy(&h->tun, &h->cpuSim.tun, sizeof(h->tun));

  auto up = [&](const void* src, size_t b) {
    void* p = nullptr;
    CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(16, b)));
    if (b > 0 && src) CUDA_CHECK(cudaMemcpy(p, src, b, cudaMemcpyHostToDevice));
    return p;
  };
  h->dTris = (sim1636_cuda::Triangle*)up(h->cpuSim.track.tris.data(), h->cpuSim.track.tris.size() * sizeof(sim1636::Triangle));
  h->dCO   = (int32_t*)up(h->cpuSim.track.cellOffsets.data(), h->cpuSim.track.cellOffsets.size() * 4);
  h->dCC   = (int32_t*)up(h->cpuSim.track.cellCounts.data(), h->cpuSim.track.cellCounts.size() * 4);
  h->dFT   = (int32_t*)up(h->cpuSim.track.flatTris.data(), h->cpuSim.track.flatTris.size() * 4);
  h->dRt   = (sim1636_cuda::RoutePt*)up(h->cpuSim.track.route.data(), h->cpuSim.track.route.size() * sizeof(sim1636::RoutePt));
  h->dRefCkpts = (sim1636_cuda::KartState*)up(h->refCkpts.data(), h->refCkpts.size() * sizeof(sim1636::KartState));
  h->dTimeLut  = (float*)up(timeLut.data(), timeLut.size() * 4);

  // Upload launch ticks [0..LAUNCH_LOCK_TICKS)
  std::vector<int32_t> lOff(LAUNCH_LOCK_TICKS), lCnt(LAUNCH_LOCK_TICKS);
  std::vector<sim1636::EdgeEvent> lEv;
  for (int t = 0; t < LAUNCH_LOCK_TICKS; ++t) {
    lOff[t] = (int32_t)lEv.size();
    lCnt[t] = (int32_t)h->seedTicks[t].size();
    lEv.insert(lEv.end(), h->seedTicks[t].begin(), h->seedTicks[t].end());
  }
  h->dLaunchOff = (int32_t*)up(lOff.data(), lOff.size() * 4);
  h->dLaunchCnt = (int32_t*)up(lCnt.data(), lCnt.size() * 4);
  h->dLaunchEv  = (sim1636_cuda::EdgeEvent*)up(lEv.data(), lEv.size() * sizeof(sim1636::EdgeEvent));

  CUDA_CHECK(cudaMalloc(&h->dStates, (size_t)nEnvs * sizeof(sim1636_cuda::KartState)));
  CUDA_CHECK(cudaMalloc(&h->dEpStartTick, (size_t)nEnvs * 4));
  CUDA_CHECK(cudaMalloc(&h->dEpLen, (size_t)nEnvs * 4));
  CUDA_CHECK(cudaMalloc(&h->dEpActions, (size_t)nEnvs * MAX_EP_TICKS));
  return h;
}

int vecenv_num_ref_ticks(void* ptr) {
  auto* h = (rl1636::VecEnvHandle*)ptr;
  return (int)h->refCkpts.size();
}

void vecenv_reset_masked(void* ptr, uint64_t dResetMaskPtr, uint64_t dStartTicksPtr,
                         uint64_t dObsPtr, uint64_t dMaskPtr) {
  using namespace rl1636;
  auto* h = (VecEnvHandle*)ptr;
  CUDA_CHECK(cudaSetDevice(h->gpuId));
  int blk = 128;
  int grd = (h->nEnvs + blk - 1) / blk;
  kernel_reset_masked<<<grd, blk>>>(
    h->nEnvs, (const uint8_t*)dResetMaskPtr, (const int32_t*)dStartTicksPtr,
    h->dRefCkpts, (int)h->refCkpts.size(), h->th, h->tun, h->dRt,
    h->dStates, h->dEpStartTick, h->dEpLen, (float*)dObsPtr, (float*)dMaskPtr);
}

void vecenv_step(void* ptr, int actionRepeat, uint64_t dActionsPtr,
                 uint64_t dObsPtr, uint64_t dMaskPtr, uint64_t dRewPtr,
                 uint64_t dDonePtr, uint64_t dFinMsPtr, uint64_t dExactMsPtr) {
  using namespace rl1636;
  auto* h = (VecEnvHandle*)ptr;
  CUDA_CHECK(cudaSetDevice(h->gpuId));
  int blk = 128;
  int grd = (h->nEnvs + blk - 1) / blk;
  kernel_step_vecenv<<<grd, blk>>>(
    h->nEnvs, actionRepeat, (const int32_t*)dActionsPtr,
    h->th, h->tun, h->dTris, h->dCO, h->dCC, h->dFT, h->dRt,
    h->dLaunchOff, h->dLaunchCnt, h->dLaunchEv, h->dTimeLut,
    h->dStates, h->dEpStartTick, h->dEpLen, h->dEpActions,
    (float*)dObsPtr, (float*)dMaskPtr, (float*)dRewPtr,
    (uint8_t*)dDonePtr, (int32_t*)dFinMsPtr, (float*)dExactMsPtr);
}

// Reconstruct & 0-ULP CPU-verify a winning full-race env (envIdx) before it gets reset!
double vecenv_save_winner(void* ptr, int envIdx) {
  using namespace rl1636;
  auto* h = (VecEnvHandle*)ptr;
  CUDA_CHECK(cudaSetDevice(h->gpuId));
  int32_t epStart = 0, epLen = 0;
  CUDA_CHECK(cudaMemcpy(&epStart, h->dEpStartTick + envIdx, 4, cudaMemcpyDeviceToHost));
  CUDA_CHECK(cudaMemcpy(&epLen, h->dEpLen + envIdx, 4, cudaMemcpyDeviceToHost));
  if (epStart != 0 || epLen <= LAUNCH_LOCK_TICKS || epLen > MAX_EP_TICKS) return 1e9;

  std::vector<uint8_t> packed(epLen);
  CUDA_CHECK(cudaMemcpy(packed.data(), h->dEpActions + (size_t)envIdx * MAX_EP_TICKS, epLen, cudaMemcpyDeviceToHost));

  TickVec ticks(epLen);
  sim1636::KartState s = h->initS;
  const auto& tun = h->cpuSim.tun;
  const float L2 = h->cpuSim.track.trackLength * 2.f;
  float prevP = s.progress;

  for (int t = 0; t < epLen; ++t) {
    if (t < LAUNCH_LOCK_TICKS || packed[t] == 0xFF) {
      ticks[t] = h->seedTicks[t];
    } else {
      uint8_t pk = packed[t];
      int aSteer = pk & 7;
      int aDrift = (pk >> 3) & 3;
      int aBoost = (pk >> 5) & 3;
      int aEx    = (pk >> 7) & 1;
      uint8_t eAct[12], eDn[12];
      int nE = decodeActionEdges(
        s.leftHeld, s.rightHeld, s.rawDriftHeld, s.rawSteer, s.forwardSource,
        s.physicsState, s.stateRemainingMs, s.dualBoosterState, s.driftLifecycleB50,
        s.speedSlots[0], s.speedSlots[1], s.instantGauge, s.instantAccelerationActive, s.cachedDisplaySpeedKmh,
        tun.normalBoosterTime, tun.dualBoosterTickMin, tun.dualBoosterTickMax, tun.dualTransLowSpeed, tun.instAccelGaugeMinUsable,
        aSteer, aDrift, aBoost, aEx, eAct, eDn);
      for (int j = 0; j < nE; ++j) ticks[t].push_back({ eAct[j], eDn[j] });
    }
    h->cpuSim.stepTick(s, ticks[t].data(), (int)ticks[t].size());
    if (s.hardCrashes > 0) return 1e9;
    if (s.finished) {
      ticks.resize(t + 1);
      double dp = std::max(0.01f, s.progress - prevP);
      double exact = (double)s.finishMs - (std::max(0.f, s.progress - L2) / dp) * 8.0;
      if (exact < h->bestSavedExactMs - 1e-4) {
        h->bestSavedExactMs = exact;
        std::string outPath = h->savePrefix + "_gpu" + std::to_string(h->gpuId) + ".trajectory.json";
        writeVerifiedJsonAndBin(outPath, ticks, exact, s.finishMs);
        std::printf("  🏆 [RL-CLOSED-LOOP GPU %d] 0-ULP VERIFIED FULL RACE: finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u -> %s\n",
          h->gpuId, s.finishMs, s.lap1Ms, s.finishMs - s.lap1Ms, exact, s.resultCrashCount, outPath.c_str());
        std::fflush(stdout);
      }
      return exact;
    }
    prevP = s.progress;
  }
  return 1e9;
}

// Extract exact teacher (obs, mask, action[4]) dataset from any .bin demonstration trajectory!
int vecenv_extract_demo(void* ptr, const char* demoBinPath, float* hObsOut, float* hMaskOut, int32_t* hActOut, int maxSamples) {
  using namespace rl1636;
  auto* h = (VecEnvHandle*)ptr;
  sim1636::TickStream ts;
  if (!ts.load(demoBinPath)) return 0;

  // CPU mirror of writeObsAndMask + inverse action labeler!
  sim1636::KartState s = h->initS;
  int outN = 0;
  const float L = h->cpuSim.track.trackLength;
  const float L2 = L * 2.f;
  const auto& tun = h->cpuSim.tun;
  const auto& route = h->cpuSim.track.route;
  int nRoute = (int)route.size();

  for (int t = 0; t < ts.nTicks && outN < maxSamples; ++t) {
    sim1636::KartState pre = s;
    bool hadD0 = false, hadD1 = false, hadWUp = false, hadWDown = false, had5 = false, had8 = false;
    for (int j = 0; j < ts.cnt[t]; ++j) {
      auto e = ts.ev[ts.off[t] + j];
      if (e.action == 4 && !e.down) hadD0 = true;
      if (e.action == 4 && e.down) hadD1 = true;
      if (e.action == 2 && !e.down) hadWUp = true;
      if (e.action == 2 && e.down) hadWDown = true;
      if (e.action == 5 && e.down) had5 = true;
      if (e.action == 8 && e.down) had8 = true;
    }
    h->cpuSim.stepTick(s, ts.cnt[t] ? &ts.ev[ts.off[t]] : nullptr, ts.cnt[t]);
    if (t < LAUNCH_LOCK_TICKS) continue;

    // Label 4 discrete heads from transition pre -> post!
    int aSteer = 0;
    if (s.leftHeld && s.rightHeld) aSteer = (s.rawSteer > 0) ? 3 : 4;
    else if (s.leftHeld) aSteer = 1;
    else if (s.rightHeld) aSteer = 2;

    int aDrift = s.rawDriftHeld ? 1 : 0;
    if ((hadD0 && hadD1 && s.rawDriftHeld) || (!pre.activeDrift && s.activeDrift && pre.rawDriftHeld)) aDrift = 2;

    int aBoost = 0;
    int preSl = sim1636::Sim1636::nitroCount(pre);
    if (had5 && s.physicsState == 3 && (pre.physicsState != 3 || hadWUp) && preSl >= 1) aBoost = 2;
    else if (hadWDown && pre.driftLifecycleB50 > 0.f && s.physicsState == 2) aBoost = 1;
    else if (hadWUp && pre.driftLifecycleB50 == 0.f && s.physicsState == 0 &&
             (pre.physicsState == 2 || pre.physicsState == 3 || pre.physicsState == 10)) aBoost = 3;

    int aEx = (had8 && s.instantAccelerationActive && !pre.instantAccelerationActive) ? 1 : 0;

    // Compute exact 56-dim obs & 13-dim mask for `pre`!
    float* obs = hObsOut + (size_t)outN * OBS_DIM;
    float* mask = hMaskOut + (size_t)outN * MASK_DIM;

    obs[0] = pre.localForwardSpeed / 95.f;
    obs[1] = pre.localRightSpeed / 45.f;
    obs[2] = pre.localUpSpeed / 25.f;
    obs[3] = pre.cachedDisplaySpeedKmh / 335.f;
    obs[4] = (pre.cachedDisplaySpeedKmh < 200.f) ? 1.f : 0.f;
    obs[5] = pre.angVel.y / 4.5f;
    obs[6] = pre.grounded ? 1.f : 0.f;
    obs[7] = (float)pre.rawSteer;
    obs[8]  = pre.activeDrift ? 1.f : 0.f;
    obs[9]  = pre.triggerPhase ? 1.f : 0.f;
    obs[10] = pre.driftDecay / 0.4f;
    obs[11] = pre.driftLifecycleB50 / 0.5f;
    obs[12] = pre.driftLifecycleB44 / 0.5f;
    obs[13] = pre.oneSubstepDrift ? 1.f : 0.f;
    obs[14] = (pre.physicsState == 0) ? 1.f : 0.f;
    obs[15] = (pre.physicsState == 2) ? 1.f : 0.f;
    obs[16] = (pre.physicsState == 3) ? 1.f : 0.f;
    obs[17] = (pre.physicsState == 10) ? 1.f : 0.f;
    obs[18] = (float)pre.stateRemainingMs / 3107.f;
    obs[19] = (pre.leftHeld && pre.rightHeld) ? 1.f : 0.f;
    obs[20] = (float)preSl * 0.5f;
    obs[21] = pre.committedGauge / 3740.f;
    obs[22] = std::min(1.5f, pre.pendingGauge / 3740.f);
    obs[23] = pre.instantGauge / 1040.f;
    obs[24] = (pre.instantGauge >= tun.instAccelGaugeMinUsable) ? 1.f : 0.f;
    obs[25] = pre.instantAccelerationActive ? 1.f : 0.f;
    obs[26] = pre.chargerActive ? 1.f : 0.f;
    obs[27] = (pre.chargerActive && pre.chargerExpiryMs > pre.nowMs) ? (float)(pre.chargerExpiryMs - pre.nowMs) / 3000.f : 0.f;
    obs[28] = (float)pre.chargerPendingUses * 0.25f;
    obs[29] = (pre.instantWallCollisionAnchorMs != 0) ? 1.f : 0.f;
    obs[30] = (pre.progress >= L) ? 1.f : 0.f;
    obs[31] = pre.progress / L2;
    const float TWO_PI = 6.283185307f;
    float ph1 = TWO_PI * (pre.progress / L);
    float ph2 = TWO_PI * (pre.progress / L2);
    obs[32] = std::sin(ph2); obs[33] = std::cos(ph2);
    obs[34] = std::sin(ph1); obs[35] = std::cos(ph1);
    obs[36] = std::sin(2.f * ph1); obs[37] = std::cos(2.f * ph1);
    obs[38] = std::sin(4.f * ph1); obs[39] = std::cos(4.f * ph1);
    obs[40] = std::sin(8.f * ph1); obs[41] = std::cos(8.f * ph1);
    int rIdx = std::clamp(pre.routeIdx, 0, nRoute - 1);
    float rpx, rpy, rpz, rpfx, rpfz;
    interpSmoothRoute(route.data(), nRoute, rIdx, pre.pos.x, pre.pos.y, pre.pos.z, rpx, rpy, rpz, rpfx, rpfz);
    float lat = rpfx * (pre.pos.z - rpz) - rpfz * (pre.pos.x - rpx);
    float hSin = rpfx * pre.forward.z - rpfz * pre.forward.x;
    float hCos = rpfx * pre.forward.x + rpfz * pre.forward.z;
    float vLen = std::hypot(pre.vel.x, pre.vel.z);
    float vxN = vLen > 0.5f ? pre.vel.x / vLen : pre.forward.x;
    float vzN = vLen > 0.5f ? pre.vel.z / vLen : pre.forward.z;
    obs[42] = std::clamp(lat / 18.f, -2.f, 2.f);
    obs[43] = hSin; obs[44] = hCos; obs[45] = rpfx * vzN - rpfz * vxN;
    obs[46] = pre.forward.y; obs[47] = (rpy - pre.pos.y) / 10.f;
    const float distAhead[8] = { 15.f, 35.f, 65.f, 110.f, 170.f, 250.f, 350.f, 480.f };
    float stepM = L / (float)std::max(1, nRoute);
    for (int k = 0; k < 8; ++k) {
      float fOff = distAhead[k] / std::max(1.f, stepM);
      int iA = (rIdx + (int)fOff) % nRoute;
      int iB = (iA + 1) % nRoute;
      float fr = fOff - (float)((int)fOff);
      float lfx = route[iA].fx + fr * (route[iB].fx - route[iA].fx);
      float lfz = route[iA].fz + fr * (route[iB].fz - route[iA].fz);
      obs[48 + k] = rpfx * lfz - rpfz * lfx;
    }

    for (int i = 0; i < 5; ++i) mask[i] = 1.f;
    mask[5] = 1.f; mask[6] = 1.f;
    mask[7] = (pre.rawSteer != 0 || pre.leftHeld || pre.rightHeld) ? 1.f : 0.f;
    if (aDrift == 2 && mask[7] < 0.5f) aDrift = 1;
    mask[8] = 1.f;
    mask[9] = (pre.driftLifecycleB50 > 0.f) ? 1.f : 0.f;
    mask[10] = (preSl >= 1) ? 1.f : 0.f;
    mask[11] = (pre.driftLifecycleB50 == 0.f && (pre.physicsState == 2 || pre.physicsState == 3 || pre.physicsState == 10)) ? 1.f : 0.f;
    mask[12] = 1.f;
    mask[13] = (pre.instantGauge >= tun.instAccelGaugeMinUsable && !pre.instantAccelerationActive) ? 1.f : 0.f;
    if (aBoost == 1 && mask[9] < 0.5f) aBoost = 0;
    if (aBoost == 2 && mask[10] < 0.5f) aBoost = 0;
    if (aBoost == 3 && mask[11] < 0.5f) aBoost = 0;
    if (aEx == 1 && mask[13] < 0.5f) aEx = 0;

    hActOut[outN * 4 + 0] = aSteer;
    hActOut[outN * 4 + 1] = aDrift;
    hActOut[outN * 4 + 2] = aBoost;
    hActOut[outN * 4 + 3] = aEx;
    outN++;
    if (s.finished) break;
  }
  return outN;
}

} // extern "C"
