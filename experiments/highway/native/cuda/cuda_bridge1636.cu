/**
 * cuda_bridge1636.cu — 100% On-GPU HBM3 Zero-CPU-Copy 12D State-Lock Surgical Bridge Engine
 * for stock-1636 (Light Knight Xun) on village_R01 (0-ULP IEEE-754 parity).
 *
 * Designed from first-principles physics audit of v61:
 *   1. Reclaims the two 0.000ms double-popped garbage Nitros (#3 at t=1231 and #17 at t=6287)
 *      plus the missed Manual Dual-Boost on Nitro #2 (t=704..832) and Lap-1 44d1 Uphill (+30.7ms).
 *   2. Uses non-drifting straightaway Gold-Standard Anchors (activeDrift==false, driftDecay==0,
 *      pendingGauge==0) where KartState is 100% captured by 12D Euclidean + inventory state-lock!
 *   3. Fits [32,768 x 2,304] TickSlots in 2.4 GB HBM3 (~30-50 generations/sec = >1,000,000 surgical
 *      trajectories/sec per H100 GPU!), with 4 protected species per GPU targeting distinct
 *      topologies and tick-gain tiers (-8ms to -80ms per bridge!).
 *   4. Includes double-pop suicide protection in transduceTick, and verifies every low-lockLoss
 *      breakthrough across 5 tail join offsets (dt in -2..+2) with a 2nd unmodified full-race
 *      0-ULP KartSim replay from t=0 to FINISH!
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
#include <unistd.h>
#include <utility>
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

constexpr int MAX_BRIDGE_TICKS = 10752;
constexpr int MAX_EV_PER_TICK  = 14;
constexpr int N_SP             = 4;
constexpr int SP_CAP           = 32;
constexpr int MAX_ELITES       = N_SP * SP_CAP; // 128

struct TickSlot {
  uint8_t cnt;
  uint8_t pad;
  sim1636_cuda::EdgeEvent ev[MAX_EV_PER_TICK];
  uint16_t pad2;
};
static_assert(sizeof(TickSlot) == 32, "TickSlot must be 32 bytes!");

struct CandMeta {
  int32_t parentA;
  int32_t parentB;
  int32_t focusCenter; // >0 = crash repair center
  uint32_t modeFlags;  // bit0=boost, bit1=comp, bit2=ex, bit3=crossover, bits[8..15]=gainMin, bits[16..23]=gainMax
};

struct BridgeScore {
  float lockLoss;
  float posErrM;
  float spdDiffKmh;
  float trueGainMs;
  float crashProgress;
  int32_t bestEndK;     // index of final simulated tick; actualGain = L0 - (bestEndK + 1)
  int32_t crashRelTick; // 999999 if clean through kMax
};

struct TailScore {
  double exactFinishMs;
  float crashProgress;
  int32_t finishMs;
  int32_t lap1Ms;
  int32_t crashRelTick;
};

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

__device__ __forceinline__ void pushSlot(TickSlot& sl, uint8_t act, uint8_t dn) {
  if (sl.cnt < MAX_EV_PER_TICK) {
    sl.ev[sl.cnt] = { act, dn };
    sl.cnt++;
  }
}

__device__ __forceinline__ void prependSlot1(TickSlot& sl, uint8_t a0, uint8_t d0) {
  if (sl.cnt + 1 > MAX_EV_PER_TICK) return;
  for (int j = (int)sl.cnt - 1; j >= 0; --j) sl.ev[j + 1] = sl.ev[j];
  sl.ev[0] = { a0, d0 };
  sl.cnt += 1;
}

__device__ __forceinline__ void prependSlot2(TickSlot& sl, uint8_t a0, uint8_t d0, uint8_t a1, uint8_t d1) {
  if (sl.cnt + 2 > MAX_EV_PER_TICK) return;
  for (int j = (int)sl.cnt - 1; j >= 0; --j) sl.ev[j + 2] = sl.ev[j];
  sl.ev[0] = { a0, d0 };
  sl.ev[1] = { a1, d1 };
  sl.cnt += 2;
}

// Shared Host/Device Closed-Loop Trigger-Latch Transducer WITH Double-Pop Suicide Protection & Deferred EX (exTTL) Auto-Latch!
__host__ __device__ __forceinline__ int transduceTick(
    int absTick,
    uint8_t fwdSrc, bool dualLocked, bool activeDrift, float driftDecay,
    int32_t physState, int32_t stateRem, int32_t dualState,
    int32_t sl0, int32_t sl1, float b50, float commGauge, float pendGauge, float dispSpd,
    float instGauge, bool instActive,
    int32_t normalDur, float dualMin, float dualMax, float dualLowSpd, float instMinUsable,
    const TickSlot& raw,
    int& pendNitroTTL, int& pendDualTTL,
    uint8_t outAct[28], uint8_t outDn[28]) {
  int n = 0;
  auto push = [&](uint8_t a, uint8_t d) {
    if (n < 28) { outAct[n] = a; outDn[n] = d; n++; }
  };

  if (absTick < 20) {
    for (int j = 0; j < raw.cnt; ++j) push(raw.ev[j].action, raw.ev[j].down);
    return n;
  }

  // First sanitize raw for double-pop suicide: if raw contains TWO {5,1} Nitro starts separated by {2,0}
  // (like v61's t=1231 and t=6287 slot-dump double-pops), and sl1 != 6 (we have <= 1 tank!),
  // collapse the double-pop into a single-pop so the 2nd {2,0} doesn't kill the Nitro we just started!
  TickSlot cleanRaw = raw;
  bool deferSecondPump = false;
  if (sl1 != 6 && raw.cnt >= 6) {
    int n5Dn = 0;
    for (int j = 0; j < raw.cnt; ++j) if (raw.ev[j].action == 5 && raw.ev[j].down != 0) n5Dn++;
    if (n5Dn >= 2) {
      cleanRaw.cnt = 0;
      bool seenFirst5Dn = false;
      for (int j = 0; j < raw.cnt; ++j) {
        uint8_t a = raw.ev[j].action, d = raw.ev[j].down;
        if (seenFirst5Dn) {
          if (a == 2 || (a == 5 && d != 0)) continue; // drop 2nd W-cancel + 2nd 5-down on THIS tick!
        }
        if (a == 5 && d != 0) seenFirst5Dn = true;
        cleanRaw.ev[cleanRaw.cnt++] = { a, d };
      }
      // If 2nd tank is nearly committed (sl0==6 && comm+pend >= 1950), defer 2nd Charger-pump pop until sl0 refills!
      if (sl0 == 6 && commGauge + pendGauge >= 1950.f) deferSecondPump = true;
    }
  }

  int32_t el = (physState == 3) ? (normalDur - stateRem) : -1;
  int32_t mn = (int32_t)(((float)normalDur / 100.f) * dualMin);
  int32_t mx = (int32_t)(((float)normalDur / 100.f) * dualMax);

  auto isDualOpen = [&]() -> bool {
    if (physState != 3 || dualState == 6 || dualLocked) return false;
    return el >= mn && el <= mx + 50 && dispSpd >= dualLowSpd;
  };

  int nTTL     =  pendNitroTTL        & 0x3ff;
  int sbTTL    = (pendNitroTTL >> 10) & 0xff;
  int sbCool   = (pendNitroTTL >> 18) & 0x3f;
  int sbCancel = (pendNitroTTL >> 24) & 1;
  int dTTL     =  pendDualTTL         & 0x3ff;
  int exTTL    = (pendDualTTL >> 10)  & 0x3ff;
  if (sbCool > 0) sbCool--;
  if ((physState == 3 || physState == 10) && !sbCancel) {
    sbTTL = 0; // pure {2,1} CRAB2 recovery targets ps=0/2; {2,0},{2,1} sbCancel ALSO targets ps=3/10 (e.g. t=1819, 2157, 6429)!
  }

  bool firedNitNow = false, firedDualNow = false, firedExNow = false;
  if (exTTL > 0) {
    if (instActive) {
      exTTL = 0;
    } else if (instMinUsable > 0.f && instGauge >= instMinUsable) {
      push(8, 1); push(8, 0);
      exTTL = 0;
      firedExNow = true;
    } else {
      exTTL--;
    }
  }
  if (nTTL > 0) {
    if (sl0 == 6) {
      if (physState == 0 || physState == 18) {
        if (fwdSrc == 0) push(2, 1);
        push(5, 1); push(5, 0);
      } else if (b50 == 0.f) {
        push(2, 0); push(2, 1); push(5, 1); push(5, 0);
      } else {
        push(2, 0); push(2, 1); push(2, 0); push(2, 1); push(5, 1); push(5, 0);
      }
      nTTL = 0;
      sbTTL = 0;
      sbCancel = 0;
      sbCool = 0;
      if (dTTL < 130) dTTL = 130;
      firedNitNow = true;
    } else {
      nTTL--;
    }
  }
  bool has2Up = false, has2Dn = false, has5Dn = false, has8Dn = false;
  for (int j = 0; j < cleanRaw.cnt; ++j) {
    if (cleanRaw.ev[j].action == 2 && cleanRaw.ev[j].down == 0) has2Up = true;
    if (cleanRaw.ev[j].action == 2 && cleanRaw.ev[j].down != 0) has2Dn = true;
    if (cleanRaw.ev[j].action == 5 && cleanRaw.ev[j].down != 0) has5Dn = true;
    if (cleanRaw.ev[j].action == 8 && cleanRaw.ev[j].down != 0) has8Dn = true;
  }

  if (dTTL > 0 && !firedNitNow) {
    if (isDualOpen()) {
      push(5, 1); push(5, 0);
      dTTL = 0;
      firedDualNow = true;
    } else {
      dTTL--;
    }
  } else if (!firedNitNow && absTick > 900 && isDualOpen() && el >= mx + 36 && !has5Dn) {
    // Last-Chance Dual-Window Auto-Rescue (2 ticks before mx+50 expiry; 0-change on unmodified champ!):
    push(5, 1); push(5, 0);
    dTTL = 0;
    firedDualNow = true;
  }

  // Post-Tick Deferred Short-Boost Recovery + Last-Chance b50 Auto-Rescue + Zero-Suicide {2,0},{2,1} Protection!
  // Verified across all 11,276 ticks of champ: 100% (69/69) of {2,0},{2,1} without {5,1} for t>=20 have b50 > 0,
  // and 0/11,276 ticks for t>900 ever have 0 < b50 <= 0.0161f without {2,1}/{5,1} (100% 0-ULP transparent on champ!).
  if (has2Dn && !has5Dn && b50 > 0.f) {
    sbTTL = 0;
    sbCancel = 0;
    sbCool = 0;
  }
  if (sbTTL > 0 && !firedNitNow) {
    if ((physState == 0 || physState == 2 || sbCancel != 0) && b50 > 0.f && !has5Dn && !has2Dn) {
      push(2, 1); // startDriftInstantBoost(s) directly transitions ANY physicsState -> ps=2, b44=0.5s, rem=0!
      sbTTL = 0;
      sbCancel = 0;
    } else {
      sbTTL--;
      if (sbTTL == 0) sbCancel = 0;
    }
  } else if (!firedNitNow && absTick > 900 && b50 > 0.f && b50 <= 0.0161f &&
             (physState == 0 || physState == 2) && !has2Dn && !has5Dn) {
    push(2, 1);
    sbTTL = 0;
    sbCancel = 0;
    sbCool = 10;
  }

  bool strip2 = false, strip5 = false, strip8 = false;
  if (has8Dn) {
    if (firedExNow) {
      strip8 = true;
    } else if (!instActive && instMinUsable > 0.f && instGauge < instMinUsable && instGauge >= instMinUsable - 360.f) {
      // Defer scheduled EX (action==8) up to 180 ticks when upstream +8..+24ms lead arrives 1..20 ticks before 1000.0 EX!
      strip8 = true;
      if (exTTL < 180) exTTL = 180;
    }
  }
  if (has5Dn) {
    if (physState == 3 && !has2Up) {
      if (!isDualOpen() && el >= mn - 360 && el < mn && dualState != 6 && !dualLocked) {
        strip5 = true;
        if (dTTL < 65) dTTL = 65;
      } else if (firedDualNow) {
        strip5 = true;
      }
    } else if (has2Up || physState == 0 || physState == 18) {
      bool nearTank = (commGauge + pendGauge >= 2850.f);
      if (firedNitNow) {
        strip5 = true;
        if (has2Up) strip2 = true;
      } else if (sl0 != 6 && nearTank) {
        // Defer scheduled Nitro up to 90 ticks when drift gauge hasn't committed yet (even while activeDrift is true!):
        strip5 = true;
        if (has2Up && b50 == 0.f) strip2 = true;
        if (nTTL < 90) nTTL = 90;
      }
    }
  }
  if (!strip2 && has2Up && has2Dn && b50 <= 0.f && !firedNitNow && !(has5Dn && sl0 == 6)) {
    // Same-tick {2,0},{2,1} when b50==0 AND no available Nitro tank (sl0 != 6, including t=9392 {2,0},{2,1},{5,1}):
    // block {2,0} boost-cancel suicide and defer Short-Boost until b50 > 0!
    strip2 = true;
    if (fwdSrc == 0) push(2, 1);
    if (sbCool > 0) {
      sbCool = 0; // already rescued 1..10 ticks earlier by Last-Chance b50 Auto-Rescue!
    } else {
      if (sbTTL < 26) sbTTL = 26;
      sbCancel = 1;
    }
  }

  for (int j = 0; j < cleanRaw.cnt; ++j) {
    uint8_t a = cleanRaw.ev[j].action, d = cleanRaw.ev[j].down;
    if (strip2 && a == 2) continue;
    if (strip5 && a == 5) continue;
    if (strip8 && a == 8) continue;
    push(a, d);
  }
  if (deferSecondPump && nTTL < 48) nTTL = 48;
  if (has2Dn && !has5Dn && !strip2 && !firedNitNow && b50 <= 0.f) {
    if (sbCool > 0) sbCool = 0;
    else if (sbTTL < 18) sbTTL = 18;
  }
  pendNitroTTL = (nTTL & 0x3ff) | ((sbTTL & 0xff) << 10) | ((sbCool & 0x3f) << 18) | ((sbCancel & 1) << 24);
  pendDualTTL  = (dTTL & 0x3ff) | ((exTTL & 0x3ff) << 10);
  return n;
}

__global__ void kernel_mutate_bridge(
    int nCands,
    int winLen,
    uint64_t genSeed,
    const sim1636_cuda::KartState* __restrict__ dStartPtr,
    const CandMeta* dMeta,
    const TickSlot* dElites,
    TickSlot* dCands) {
  int cid = blockIdx.x;
  if (cid >= nCands) return;

  CandMeta m = dMeta[cid];
  const TickSlot* srcA = dElites + (size_t)m.parentA * MAX_BRIDGE_TICKS;
  const TickSlot* srcB = dElites + (size_t)m.parentB * MAX_BRIDGE_TICKS;
  TickSlot* dst = dCands + (size_t)cid * MAX_BRIDGE_TICKS;

  uint64_t r0 = genSeed ^ ((uint64_t)(cid + 1) * 0x9e3779b97f4a7c15ULL);
  xorshift64(r0);
  int spliceK = (m.modeFlags & 8u) ? rng_ri(r0, 24, sim1636_cuda::max(25, winLen - 24)) : winLen;

  for (int t = threadIdx.x; t < winLen; t += blockDim.x) {
    dst[t] = (t < spliceK) ? srcA[t] : srcB[t];
  }
  __syncthreads();

  if ((m.modeFlags & 0xffu) == 0u || threadIdx.x != 0) return;

  uint64_t rng = r0 ^ 0xbf58476d1ce4e5b9ULL;
  bool allowBoost  = (m.modeFlags & 1u) != 0;
  bool allowComp   = (m.modeFlags & 2u) != 0;
  bool allowEx     = (m.modeFlags & 4u) != 0;
  bool gentleSteer = (m.modeFlags & 32u) != 0;

  int lo = 2, hi = sim1636_cuda::max(3, winLen - 3);
  if (m.focusCenter > 0) {
    int rBack = rng_ri(rng, 0, 3);
    int back = (rBack == 0) ? 34 : (rBack == 1) ? 84 : (rBack == 2) ? 195 : 460;
    lo = sim1636_cuda::max(2, m.focusCenter - back);
    hi = sim1636_cuda::min(winLen - 3, m.focusCenter + 2); // STRICT CAUSALITY: never corrupt downstream ticks after the active crash!
  } else if (winLen > 340 && rng_ri(rng, 0, 2) != 0) {
    int span = rng_ri(rng, 110, sim1636_cuda::min(560, winLen - 4));
    lo = rng_ri(rng, 2, sim1636_cuda::max(2, winLen - span - 3));
    hi = sim1636_cuda::min(winLen - 3, lo + span);
  }
  if (hi <= lo + 2) return;

  bool microSurgical = (m.focusCenter > 0) ? (rng_ri(rng, 0, 1) == 0)
                     : gentleSteer         ? (rng_ri(rng, 0, 2) != 0)
                                           : (rng_ri(rng, 0, 4) == 0);
  int nMut = microSurgical ? 1 : (gentleSteer ? rng_ri(rng, 1, 2) : rng_ri(rng, 1, 4));
  int maxShift = microSurgical ? rng_ri(rng, 1, 2) : (gentleSteer ? 3 : ((rng_ri(rng, 0, 1) == 0) ? 4 : 15));

  for (int it = 0; it < nMut; ++it) {
    int op = microSurgical ? ((rng_ri(rng, 0, 9) < 6) ? rng_ri(rng, 0, 5) : rng_ri(rng, 6, 11))
           : gentleSteer   ? rng_ri(rng, 0, 11)
                           : rng_ri(rng, 0, 17);
    if (op <= 5) {
      int t = rng_ri(rng, lo, hi);
      if (dst[t].cnt == 0) continue;
      bool hasTap2 = (dst[t].cnt >= 2 && dst[t].ev[0].action == 2 && dst[t].ev[0].down == 0 && dst[t].ev[1].action == 2 && dst[t].ev[1].down == 1);
      if (hasTap2 && allowBoost && rng_ri(rng, 0, 1) == 0) {
        int nt = sim1636_cuda::clamp(t + rng_ri(rng, -maxShift, maxShift), lo, hi);
        if (nt != t) {
          TickSlot keep{}, mov{};
          for (int j = 0; j < dst[t].cnt; ++j) {
            auto e = dst[t].ev[j];
            if (e.action == 2 || e.action == 5 || (allowEx && e.action == 8)) pushSlot(mov, e.action, e.down);
            else pushSlot(keep, e.action, e.down);
          }
          if (mov.cnt > 0 && dst[nt].cnt + mov.cnt <= MAX_EV_PER_TICK) {
            dst[t] = keep;
            for (int j = (int)dst[nt].cnt - 1; j >= 0; --j) dst[nt].ev[j + mov.cnt] = dst[nt].ev[j];
            for (int j = 0; j < mov.cnt; ++j) dst[nt].ev[j] = mov.ev[j];
            dst[nt].cnt += mov.cnt;
          }
        }
        continue;
      }
      int j = rng_ri(rng, 0, (int)dst[t].cnt - 1);
      auto ev = dst[t].ev[j];
      if (!allowBoost && (ev.action == 2 || ev.action == 5 || ev.action == 8)) continue;
      if (!allowEx && ev.action == 8) continue;
      int nt = sim1636_cuda::clamp(t + rng_ri(rng, -maxShift, maxShift), lo, hi);
      if (nt != t && dst[nt].cnt < MAX_EV_PER_TICK) {
        // Never move a stateful key edge (0, 1, 4) across another edge of the same action (prevents permanent latch inversion!)
        bool crossesSame = false;
        if (ev.action == 0 || ev.action == 1 || ev.action == 4) {
          int u0 = sim1636_cuda::min(t, nt), u1 = sim1636_cuda::max(t, nt);
          for (int u = u0; u <= u1 && !crossesSame; ++u) {
            for (int m2 = 0; m2 < dst[u].cnt; ++m2) {
              if (u == t && m2 == j) continue;
              if (dst[u].ev[m2].action == ev.action) { crossesSame = true; break; }
            }
          }
        }
        if (!crossesSame) {
          for (int k = j; k + 1 < dst[t].cnt; ++k) dst[t].ev[k] = dst[t].ev[k + 1];
          dst[t].cnt--;
          pushSlot(dst[nt], ev.action, ev.down);
        }
      }
    } else if (op <= 9) {
      // Exact State-Restoring Surgical Steer Pulse / PWM Arc-Bend / Stacked 29/61 Counter-Steer!
      // Restores exact baseline (leftHeld, rightHeld, rawSteer) at tEnd so downstream corners & grazes are NEVER latch-inverted!
      int tStart = rng_ri(rng, lo, sim1636_cuda::max(lo, hi - 3));
      int maxArc = microSurgical ? 6 : ((op <= 7) ? (gentleSteer ? 5 : 14) : (gentleSteer ? 24 : 56));
      int dur = rng_ri(rng, 1, sim1636_cuda::min(maxArc, sim1636_cuda::max(1, hi - tStart)));
      int tEnd = tStart + dur;

      bool bL = dStartPtr->leftHeld, bR = dStartPtr->rightHeld;
      int8_t bRawS = dStartPtr->rawSteer;
      bool sL = bL, sR = bR;
      for (int u = 0; u < tEnd; ++u) {
        if (u == tStart) { sL = bL; sR = bR; }
        for (int j = 0; j < dst[u].cnt; ++j) {
          uint8_t a = dst[u].ev[j].action, d = dst[u].ev[j].down;
          if (a == 0) { bL = (d != 0); bRawS = bL ? 1 : (bR ? -1 : 0); }
          else if (a == 1) { bR = (d != 0); bRawS = bR ? -1 : (bL ? 1 : 0); }
        }
      }

      int mode = microSurgical ? rng_ri(rng, 0, 2) : rng_ri(rng, 0, 4); // micro: pure Left/Right/Straight; macro: +StackedLR/RL
      int stride = (microSurgical || op <= 7) ? 1 : rng_ri(rng, 1, 3);
      bool cL = sL, cR = sR;
      int8_t cRawS = sL ? 1 : (sR ? -1 : 0);
      for (int tt = tStart; tt < tEnd; ++tt) {
        TickSlot cl{};
        for (int j = 0; j < dst[tt].cnt; ++j) {
          uint8_t a = dst[tt].ev[j].action;
          if (a != 0 && a != 1) pushSlot(cl, a, dst[tt].ev[j].down);
        }
        bool onDuty = (((tt - tStart) % stride) == 0);
        if (!onDuty || mode == 2) {
          if (cL) { pushSlot(cl, 0, 0); cL = false; }
          if (cR) { pushSlot(cl, 1, 0); cR = false; }
          cRawS = 0;
        } else if (mode == 0) {
          if (cR) { pushSlot(cl, 1, 0); cR = false; }
          if (!cL) { pushSlot(cl, 0, 1); cL = true; }
          cRawS = 1;
        } else if (mode == 1) {
          if (cL) { pushSlot(cl, 0, 0); cL = false; }
          if (!cR) { pushSlot(cl, 1, 1); cR = true; }
          cRawS = -1;
        } else if (mode == 3) {
          if (!cR) { pushSlot(cl, 1, 1); cR = true; }
          if (!cL || cRawS <= 0) { pushSlot(cl, 0, 1); cL = true; }
          cRawS = 1;
        } else {
          if (!cL) { pushSlot(cl, 0, 1); cL = true; }
          if (!cR || cRawS >= 0) { pushSlot(cl, 1, 1); cR = true; }
          cRawS = -1;
        }
        dst[tt] = cl;
      }
      if (bL && bR) {
        if (bRawS > 0) {
          if (!cL || cRawS <= 0) prependSlot1(dst[tEnd], 0, 1);
          if (!cR) prependSlot1(dst[tEnd], 1, 1);
        } else {
          if (!cR || cRawS >= 0) prependSlot1(dst[tEnd], 1, 1);
          if (!cL) prependSlot1(dst[tEnd], 0, 1);
        }
      } else {
        if (cR != bR) prependSlot1(dst[tEnd], 1, bR ? 1 : 0);
        if (cL != bL) prependSlot1(dst[tEnd], 0, bL ? 1 : 0);
      }
    } else if (op <= 11) {
      // Exact State-Restoring Drift (Action 4) Pulse!
      int tStart = rng_ri(rng, lo, sim1636_cuda::max(lo, hi - 2));
      int maxDur = gentleSteer ? 5 : 14;
      int dur = rng_ri(rng, 1, sim1636_cuda::min(maxDur, sim1636_cuda::max(1, hi - tStart)));
      int tEnd = tStart + dur;
      bool bD = dStartPtr->rawDriftHeld, sD = bD;
      for (int u = 0; u < tEnd; ++u) {
        if (u == tStart) sD = bD;
        for (int j = 0; j < dst[u].cnt; ++j)
          if (dst[u].ev[j].action == 4) bD = (dst[u].ev[j].down != 0);
      }
      bool wD = (rng_ri(rng, 0, 1) != 0);
      bool cD = sD;
      for (int tt = tStart; tt < tEnd; ++tt) {
        TickSlot cl{};
        for (int j = 0; j < dst[tt].cnt; ++j)
          if (dst[tt].ev[j].action != 4) pushSlot(cl, dst[tt].ev[j].action, dst[tt].ev[j].down);
        if (cD != wD) { pushSlot(cl, 4, wD ? 1 : 0); cD = wD; }
        dst[tt] = cl;
      }
      if (cD != bD) prependSlot1(dst[tEnd], 4, bD ? 1 : 0);
    } else if (op == 12 && allowBoost) {
      int sub = rng_ri(rng, 0, 2);
      int t0 = rng_ri(rng, lo, hi);
      if (sub == 0) {
        prependSlot2(dst[t0], 2, 0, 2, 1); // Short-boost W-tap
      } else if (sub == 1) {
        pushSlot(dst[t0], 5, 1); pushSlot(dst[t0], 5, 0); // Manual Dual tap!
      } else {
        for (int dt = 0; dt < 48 && t0 + dt <= hi; ++dt) {
          int tt = t0 + dt;
          bool h2 = false, h5 = false;
          for (int j = 0; j < dst[tt].cnt; ++j) {
            if (dst[tt].ev[j].action == 2) h2 = true;
            if (dst[tt].ev[j].action == 5) h5 = true;
          }
          if (h2 && !h5) {
            TickSlot cl{};
            for (int j = 0; j < dst[tt].cnt; ++j)
              if (dst[tt].ev[j].action != 2) pushSlot(cl, dst[tt].ev[j].action, dst[tt].ev[j].down);
            dst[tt] = cl;
            break;
          }
        }
      }
    } else if (op == 13 && allowBoost) {
      // Insert or shift full Nitro+Dual pair!
      if (rng_ri(rng, 0, 3) == 0 && hi - lo > 125) {
        int tn = rng_ri(rng, lo + 4, hi - 120);
        if (dst[tn].cnt + 4 <= MAX_EV_PER_TICK) {
          prependSlot2(dst[tn], 5, 1, 5, 0);
          prependSlot2(dst[tn], 2, 0, 2, 1);
          int td = tn + rng_ri(rng, 82, 118);
          pushSlot(dst[td], 5, 1); pushSlot(dst[td], 5, 0);
        }
      } else {
        int a = rng_ri(rng, lo + 3, sim1636_cuda::max(lo + 3, hi - 25));
        int b = sim1636_cuda::min(hi - 3, a + rng_ri(rng, 25, 340));
        int delta = (rng_ri(rng, 0, 1) == 0) ? -rng_ri(rng, 1, 4) : rng_ri(rng, 1, 4);
        if (delta < 0) {
          for (int t = a; t <= b; ++t) {
            if (t + delta < 2) continue;
            TickSlot keep{}, mov{};
            for (int j = 0; j < dst[t].cnt; ++j) {
              auto e = dst[t].ev[j];
              if (e.action == 2 || e.action == 5 || (allowEx && e.action == 8)) pushSlot(mov, e.action, e.down);
              else pushSlot(keep, e.action, e.down);
            }
            if (mov.cnt > 0 && dst[t + delta].cnt + mov.cnt <= MAX_EV_PER_TICK) {
              dst[t] = keep;
              int nt = t + delta;
              for (int j = (int)dst[nt].cnt - 1; j >= 0; --j) dst[nt].ev[j + mov.cnt] = dst[nt].ev[j];
              for (int j = 0; j < mov.cnt; ++j) dst[nt].ev[j] = mov.ev[j];
              dst[nt].cnt += mov.cnt;
            }
          }
        } else {
          for (int t = b; t >= a; --t) {
            if (t + delta >= winLen - 2) continue;
            TickSlot keep{}, mov{};
            for (int j = 0; j < dst[t].cnt; ++j) {
              auto e = dst[t].ev[j];
              if (e.action == 2 || e.action == 5 || (allowEx && e.action == 8)) pushSlot(mov, e.action, e.down);
              else pushSlot(keep, e.action, e.down);
            }
            if (mov.cnt > 0 && dst[t + delta].cnt + mov.cnt <= MAX_EV_PER_TICK) {
              dst[t] = keep;
              int nt = t + delta;
              for (int j = (int)dst[nt].cnt - 1; j >= 0; --j) dst[nt].ev[j + mov.cnt] = dst[nt].ev[j];
              for (int j = 0; j < mov.cnt; ++j) dst[nt].ev[j] = mov.ev[j];
              dst[nt].cnt += mov.cnt;
            }
          }
        }
      }
    } else if (op >= 14 && allowComp && !gentleSteer && hi - lo > 18) {
      int delta = (rng_ri(rng, 0, 2) != 0) ? -rng_ri(rng, 1, 6) : rng_ri(rng, 1, 4);
      bool localWarp = (winLen > 520 && rng_ri(rng, 0, 1) == 0);
      if (delta < 0) {
        int gain = -delta;
        if (hi - lo > gain + 6) {
          int c0 = rng_ri(rng, lo + 2, hi - gain - 2);
          int c1 = localWarp ? sim1636_cuda::min(winLen - 3, c0 + rng_ri(rng, 45, 360)) : (winLen - 2);
          if (c0 + gain < c1) {
            for (int g = 0; g < gain; ++g)
              for (int j = 0; j < dst[c0 + 1 + g].cnt; ++j)
                pushSlot(dst[c0], dst[c0 + 1 + g].ev[j].action, dst[c0 + 1 + g].ev[j].down);
            for (int t = c0 + 1; t + gain <= c1; ++t) dst[t] = dst[t + gain];
            for (int t = c1 - gain + 1; t <= c1; ++t) dst[t].cnt = 0;
          }
        }
      } else {
        int pad = delta;
        int c0 = rng_ri(rng, lo + 2, hi - 2);
        int c1 = localWarp ? sim1636_cuda::min(winLen - 3, c0 + rng_ri(rng, 45, 360)) : (winLen - 2);
        if (c0 + pad < c1) {
          if (c1 < winLen - 2) {
            for (int p = c1 - pad + 1; p <= c1; ++p)
              for (int j = 0; j < dst[p].cnt; ++j)
                pushSlot(dst[c1 - pad], dst[p].ev[j].action, dst[p].ev[j].down);
          }
          for (int t = c1; t >= c0 + pad; --t) dst[t] = dst[t - pad];
          for (int t = c0; t < c0 + pad; ++t) dst[t].cnt = 0;
        }
      }
    }
  }
}

// Pure Integer-Tick 3D Position + Velocity + Inventory 12D State-Lock Loss!
__device__ __forceinline__ float eval12DLockLoss(
    const sim1636_cuda::KartState& s,
    const sim1636_cuda::KartState& tgt,
    int gainTicks,
    float targetGainMs,
    bool isDampHop,
    float prevLeadMs,
    float& outPosErr,
    float& outSpdDiff,
    float& outTrueGainMs) {
  float dx = s.pos.x - tgt.pos.x;
  float dy = s.pos.y - tgt.pos.y;
  float dz = s.pos.z - tgt.pos.z;
  float pos2 = dx * dx + dy * dy + dz * dz;
  outSpdDiff = s.cachedDisplaySpeedKmh - tgt.cachedDisplaySpeedKmh;

  // Orthogonal Cross-Track + Deadband Longitudinal Decomposition (zero backward drag on sub-tick gains!)
  float dLong = dx * tgt.forward.x + dy * tgt.forward.y + dz * tgt.forward.z;
  float dOrtho2 = sim1636_cuda::max(0.f, pos2 - dLong * dLong);
  float vFwd = sim1636_cuda::max(18.f, tgt.vel.x * tgt.forward.x + tgt.vel.y * tgt.forward.y + tgt.vel.z * tgt.forward.z);
  float trueGainMs = (float)gainTicks * 8.0f + (dLong / vFwd) * 1000.0f;
  outTrueGainMs = trueGainMs;
  float minAllowedGainMs = isDampHop ? -240.0f : 0.8f;
  if (trueGainMs < minAllowedGainMs) {
    outPosErr = 999.f;
    return 1e9f;
  }
  float gainDef = sim1636_cuda::max(0.f, targetGainMs - trueGainMs);
  float dExcess = sim1636_cuda::max(0.f, fabsf(dLong) - 0.36f);
  outPosErr = sqrtf(dOrtho2 + dExcess * dExcess);

  float dvx = s.vel.x - tgt.vel.x;
  float dvy = s.vel.y - tgt.vel.y;
  float dvz = s.vel.z - tgt.vel.z;
  float vel2 = dvx * dvx + dvy * dvy + dvz * dvz;

  float dfx = s.forward.x - tgt.forward.x;
  float dfy = s.forward.y - tgt.forward.y;
  float dfz = s.forward.z - tgt.forward.z;
  float fwd2 = dfx * dfx + dfy * dfy + dfz * dfz;

  float davy = s.angVel.y - tgt.angVel.y;

  int tgtSl = (tgt.speedSlots[0] == 6 ? 1 : 0) + (tgt.speedSlots[1] == 6 ? 1 : 0);
  int curSl = (s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0);
  float tgtBoostE = (tgt.physicsState == 3 || tgt.physicsState == 10)
                      ? ((float)tgt.stateRemainingMs * 1.15f + ((tgt.dualBoosterState == 6 || tgt.physicsState == 10) ? 1100.f : 0.f))
                      : (tgt.physicsState == 2 ? sim1636_cuda::max(0.f, tgt.driftLifecycleB44) * 1800.f : 0.f);
  float curBoostE = (s.physicsState == 3 || s.physicsState == 10)
                      ? ((float)s.stateRemainingMs * 1.15f + ((s.dualBoosterState == 6 || s.physicsState == 10) ? 1100.f : 0.f))
                      : (s.physicsState == 2 ? sim1636_cuda::max(0.f, s.driftLifecycleB44) * 1800.f : 0.f);
  // Cap uncommitted+committed gauge at 1 tank (3740) so long drifts with pendingGauge=7000 never create phantom 2-tank targets!
  float tgtBar = sim1636_cuda::min(3740.f, tgt.committedGauge + 0.85f * tgt.pendingGauge);
  float curBar = sim1636_cuda::min(3740.f, s.committedGauge + 0.85f * s.pendingGauge);
  float tgtG = (float)tgtSl * 3740.f + tgtBar + tgtBoostE;
  float curG = (float)curSl * 3740.f + curBar + curBoostE;
  float gDef = sim1636_cuda::max(0.f, tgtG - curG);
  // Symmetric Nitro-slot conservation: if tgt holds unpopped tank(s) at anchor (tgt.ps != 3/10), never exempt curSl < tgtSl!
  bool bothBoosting = (tgt.physicsState == 3 || tgt.physicsState == 10) && (s.physicsState == 3 || s.physicsState == 10);
  int slDef = bothBoosting ? sim1636_cuda::max(0, tgtSl - curSl) : sim1636_cuda::max(0, tgtSl - curSl);

  float exDef = sim1636_cuda::max(0.f, tgt.instantGauge - s.instantGauge);

  int tgtChg = (tgt.chargerActive ? 4 : (int)tgt.chargerPendingUses);
  int curChg = (s.chargerActive ? 4 : (int)s.chargerPendingUses);
  float chgPen = (curChg < tgtChg && tgt.chargerActivations >= s.chargerActivations)
    ? (float)(tgtChg - curChg) * 2200.f : 0.f;
  if (tgt.chargerActivations > s.chargerActivations) {
    chgPen += (float)(tgt.chargerActivations - s.chargerActivations) * 2600.f;
  }
  if (tgt.chargerGrazes > s.chargerGrazes) {
    chgPen += (float)(tgt.chargerGrazes - s.chargerGrazes) * 3200.f;
  }

  bool tgtHasDual = (tgt.physicsState == 10 || tgt.dualBoosterState == 6);
  bool curHasDual = (s.physicsState == 10 || s.dualBoosterState == 6);
  bool tgtDualDead = (tgt.dualBoosterState == 3 || tgt.dualBoosterState == 4 || tgt.dualActiveSpeedLocked);
  bool curDualDead = (s.dualBoosterState == 3 || s.dualBoosterState == 4 || s.dualActiveSpeedLocked);
  float psPen = 0.f;
  if (tgt.physicsState == 10 || tgt.physicsState == 3) {
    if (s.physicsState != 3 && s.physicsState != 10) psPen = 1600.f;
    else {
      // Lock armed Dual-Booster (dualBoosterState == 6) AND prevent open Dual windows (db=2/8) from expiring dead (db=3/4)!
      if (tgtHasDual && !curHasDual) psPen += 1450.f;
      if (tgt.physicsState == 3 && !tgtDualDead && s.physicsState == 3 && curDualDead) psPen += 1650.f;
      float remScale = (s.stateRemainingMs < tgt.stateRemainingMs) ? 0.045f : 0.015f;
      float dr = (float)(s.stateRemainingMs - tgt.stateRemainingMs) * remScale;
      psPen += dr * dr;
    }
  } else if (s.physicsState == 3 || s.physicsState == 10) {
    // Prevent premature popping of tgt's saved Nitro tank right before the checkpoint anchor!
    psPen = (curSl < tgtSl) ? 1800.f : 220.f;
  } else if (tgt.physicsState == 2 && s.physicsState == 0) {
    psPen = 650.f;
  } else if (tgt.physicsState == 2 && s.physicsState == 2) {
    float db44 = sim1636_cuda::max(0.f, tgt.driftLifecycleB44 - s.driftLifecycleB44) * 35.f;
    psPen += db44 * db44;
  }
  if (tgt.instantAccelerationActive && !s.instantAccelerationActive) psPen += 900.f;
  if (tgt.driftLifecycleB50 > 0.004f) {
    if (s.driftLifecycleB50 <= 0.004f) psPen += 6500.f;
    else {
      float db50 = sim1636_cuda::max(0.f, tgt.driftLifecycleB50 - s.driftLifecycleB50) * 18.f;
      psPen += db50 * db50;
    }
  }

  float dsAng = s.steeringAngle - tgt.steeringAngle;
  float dLatV = s.localRightSpeed - tgt.localRightSpeed;
  float drPen = ((s.activeDrift != tgt.activeDrift) ? 850.f : 0.f)
              + 12.f * (s.driftDecay - tgt.driftDecay) * (s.driftDecay - tgt.driftDecay)
              + 25.f * dsAng * dsAng
              + 1.6f * dLatV * dLatV;
  if (tgt.driftTailLatch && !s.driftTailLatch) drPen += 2400.f;
  // oneSubstepDrift (1->0) ONLY opens b50 Crab-Boost when driftTailLatch is true; during !driftTailLatch 4-spray (e.g. 9558) it has zero boost effect!
  if (tgt.driftTailLatch) {
    if (tgt.oneSubstepDrift && !s.oneSubstepDrift) drPen += 1100.f;
    else if (!tgt.oneSubstepDrift && s.oneSubstepDrift) drPen += 320.f;
  } else if (tgt.oneSubstepDrift != s.oneSubstepDrift) {
    drPen += 40.f;
  }
  // KartSim handleDriftChord gates drift initiation on the hard boolean (driftDecay <= 0.f)!
  if (tgt.driftDecay <= 0.f && s.driftDecay > 0.f) drPen += 950.f + 2500.f * s.driftDecay;
  else if (tgt.driftDecay > 0.016f && s.driftDecay <= 0.f) drPen += 650.f + 1800.f * tgt.driftDecay;

  float gainTerm = isDampHop
      ? (10.0f * gainDef * gainDef +
         32.0f * sim1636_cuda::max(0.f, (prevLeadMs - 0.30f) - trueGainMs) * sim1636_cuda::max(0.f, (prevLeadMs - 0.30f) - trueGainMs) -
         2.40f * trueGainMs)
      : (14.0f * gainDef * gainDef - 0.60f * trueGainMs);

  return 145.f * dOrtho2
       + 55.f * dExcess * dExcess
       + 2.4f * vel2
       + 115.f * fwd2
       + 6.f * davy * davy
       + 0.00035f * gDef * gDef
       + 850.f * (float)slDef
       + 0.0018f * exDef * exDef
       + chgPen + psPen + drPen
       + gainTerm;
}

__global__ void kernel_sim_bridge(
    int nCands,
    int t0,
    int L0, // baseline ticks (tTarget - t0)
    int allowedWallMask, // low 16 bits = maxWalls, high 16 bits = reqChargerGrazes
    int nTotalGrazes,
    const float* __restrict__ dGrazeDists,
    const CandMeta* dMeta,
    const sim1636_cuda::TrackHeader th,
    const sim1636_cuda::Tuning1636* __restrict__ dTunPtr,
    const sim1636_cuda::Triangle* __restrict__ tris,
    const int32_t* __restrict__ cellOff,
    const int32_t* __restrict__ cellCnt,
    const int32_t* __restrict__ flatTris,
    const sim1636_cuda::RoutePt* __restrict__ route,
    const sim1636_cuda::KartState* __restrict__ dStartPtr,
    const sim1636_cuda::KartState* __restrict__ dTgtPtr,
    const TickSlot* dCands,
    BridgeScore* dScores) {
  int cid = blockIdx.x * blockDim.x + threadIdx.x;
  if (cid >= nCands) return;

  int allowedWallHits = allowedWallMask & 0xffff;
  int reqGrazes       = (allowedWallMask >> 16) & 0xffff;

  CandMeta m = dMeta[cid];
  bool isDampHop = (m.modeFlags & (1u << 24)) != 0;
  int gainMin = (int)((m.modeFlags >> 8) & 0xffu);
  int gainMax = (int)((m.modeFlags >> 16) & 0xffu);
  float targetGainMs = isDampHop ? (0.5f * (float)gainMin)
                     : (gainMin == 0) ? 1.5f
                     : (gainMin == 1) ? 6.5f
                     : (gainMin == 2) ? ((gainMax >= 4) ? 18.0f : 12.5f)
                     : 32.0f;
  float prevLeadMs = isDampHop ? sim1636_cuda::max(0.5f, targetGainMs - 1.5f) : 0.f;
  int reqHopTicks = isDampHop ? sim1636_cuda::max(0, gainMax) : 0;
  int kMax = isDampHop ? sim1636_cuda::min(MAX_BRIDGE_TICKS - 3, sim1636_cuda::max(12, L0 - 1 + 2))
                       : sim1636_cuda::max(10, L0 - gainMin - 1);
  int kMin = isDampHop ? sim1636_cuda::max(10, L0 - 1 - reqHopTicks - 4)
                       : sim1636_cuda::max(10, L0 - gainMax - 1);
  if (kMin > kMax) kMin = kMax;

  const TickSlot* seq = dCands + (size_t)cid * MAX_BRIDGE_TICKS;
  sim1636_cuda::KartState s = *dStartPtr;
  const sim1636_cuda::KartState tgtState = *dTgtPtr;
  const sim1636_cuda::Tuning1636 tun = *dTunPtr;
  int32_t hc0 = s.hardCrashes;
  int32_t cg0 = s.chargerGrazes;
  uint32_t cr0 = s.resultCrashCount;
  int pendNit = 0, pendDual = 0;

  BridgeScore sc{};
  sc.lockLoss = 1e9f;
  sc.posErrM = 999.f;
  sc.spdDiffKmh = 0.f;
  sc.trueGainMs = -999.f;
  sc.crashProgress = s.progress;
  sc.bestEndK = kMax;
  sc.crashRelTick = 999999;
  int curG = (int)s.chargerGrazes;
  int tgtMaxG = sim1636_cuda::min(nTotalGrazes, (int)tgtState.chargerGrazes);
  float minGrazeDist2 = 1e12f;
  bool chActiveNearG = false;

  for (int k = 0; k <= kMax; ++k) {
    uint8_t eAct[28], eDn[28];
    int nE = transduceTick(
      t0 + k, s.forwardSource, s.dualActiveSpeedLocked, s.activeDrift, s.driftDecay,
      s.physicsState, s.stateRemainingMs, s.dualBoosterState,
      s.speedSlots[0], s.speedSlots[1], s.driftLifecycleB50, s.committedGauge, s.pendingGauge, s.cachedDisplaySpeedKmh,
      s.instantGauge, s.instantAccelerationActive,
      tun.normalBoosterTime, tun.dualBoosterTickMin, tun.dualBoosterTickMax, tun.dualTransLowSpeed, tun.instAccelGaugeMinUsable,
      seq[k], pendNit, pendDual, eAct, eDn);
    for (int j = 0; j < nE; ++j) {
      sim1636_cuda::dispatchEdge(s, tun, eAct[j], eDn[j] != 0);
    }
    uint32_t prevTickCr = s.resultCrashCount;
    int32_t  prevTickGr = s.chargerGrazes;
    sim1636_cuda::stepTickBody(s, tun, th, tris, cellOff, cellCnt, flatTris, route);
    int gotGrazes = (int)(s.chargerGrazes - cg0);
    int cappedGrazes = sim1636_cuda::max(0, sim1636_cuda::min(gotGrazes, reqGrazes));
    sc.crashProgress = s.progress + 35.0f * (float)cappedGrazes;
    if ((int)s.chargerGrazes > curG) {
      curG = (int)s.chargerGrazes;
      minGrazeDist2 = 1e12f;
      chActiveNearG = false;
    } else if (curG >= 0 && curG < tgtMaxG && curG < 16) {
      float gDist = dGrazeDists[curG];
      if (fabsf(s.progress - gDist) < 22.0f) {
        if (s.chargerActive) chActiveNearG = true;
        float gx = s.pos.x - dGrazeDists[16 + 3 * curG + 0];
        float gy = s.pos.y - dGrazeDists[16 + 3 * curG + 1];
        float gz = s.pos.z - dGrazeDists[16 + 3 * curG + 2];
        float gd2 = gx * gx + gy * gy + gz * gz;
        if (gd2 < minGrazeDist2) minGrazeDist2 = gd2;
      }
      if (s.progress > gDist + 14.0f) {
        if (chActiveNearG) {
          float minDistM = (minGrazeDist2 < 1e11f) ? sqrtf(minGrazeDist2) : 12.0f;
          sc.crashProgress = gDist + 35.0f * (float)cappedGrazes + 14.0f - 3.5f * sim1636_cuda::min(12.0f, minDistM);
          sc.crashRelTick = sim1636_cuda::max(8, k - 96);
          sc.lockLoss = 1e9f;
          break;
        } else {
          curG++;
          minGrazeDist2 = 1e12f;
          chActiveNearG = false;
        }
      }
    }
    int newWalls = (int)(s.resultCrashCount - cr0);
    bool tickHitWall = (s.resultCrashCount > prevTickCr);
    bool tickGrazed  = (s.chargerGrazes > prevTickGr);
    bool nearKnownGraze = false;
    for (int gi = 0; gi < nTotalGrazes && gi < 16; ++gi) {
      if (fabsf(s.progress - dGrazeDists[gi]) < 9.5f) { nearKnownGraze = true; break; }
    }
    bool realScrape = tickHitWall && !tickGrazed && !nearKnownGraze && (s.prevSpeedKmh - s.cachedDisplaySpeedKmh > 12.5f);
    // Reject real wall scrapes & spinouts immediately so crash-walking heals that exact corner!
    if (s.hardCrashes > hc0 || realScrape || newWalls > allowedWallHits || ((t0 + k > 170) && s.cachedDisplaySpeedKmh < 145.f)) {
      sc.crashRelTick = k;
      sc.lockLoss = 1e9f;
      break;
    }
    if (k >= kMin && k <= kMax) {
      int gain = L0 - (k + 1);
      float pe = 999.f, sd = 0.f, tg = -999.f;
      // Physical gauge & Nitro-tank conservation are already measured directly in eval12DLockLoss (gDef, slDef, chgPen);
      // never force clean non-grazing racing lines to scrape walls!
      float loss = eval12DLockLoss(s, tgtState, gain, targetGainMs, isDampHop, prevLeadMs, pe, sd, tg);
      if (loss < sc.lockLoss) {
        sc.lockLoss = loss;
        sc.posErrM = pe;
        sc.spdDiffKmh = sd;
        sc.trueGainMs = tg;
        sc.bestEndK = k;
      }
    }
  }
  float maxAllowedLoss = isDampHop ? 5e7f : 15000.f;
  // If candidate didn't get within 18m of tgtState.progress OR skipped a mandatory Charger graze, classify as explorer!
  if (sc.crashRelTick == 999999 && (sc.lockLoss >= maxAllowedLoss || sc.posErrM > 18.f || fabsf(s.progress - tgtState.progress) > 18.f)) {
    if (s.progress < tgtState.progress - 14.f) {
      sc.crashProgress -= 120.0f; // prevent slow missed-boost zombies from hijacking crs/dc elites!
      sc.crashRelTick = L0 / 2;   // mutate middle/early window instead of getting trapped in final 8 ticks!
    } else {
      sc.crashRelTick = kMax;
    }
    sc.lockLoss = 1e9f;
  }
  dScores[cid] = sc;
}

// Kernel 2B: In-HBM3 Downstream Tail-Healer to FINISH (locks in upstream -8*g ms bridge gains!)
__global__ void kernel_sim_tail_finish(
    int nCands,
    int t0,
    int winLen,
    float L2,
    float maxAllowedExactMs,
    int champTicks,
    float minProgDeltaM,
    const float* __restrict__ dChampProg,
    int nReqGrazes,
    const float* __restrict__ dGrazeDists,
    const sim1636_cuda::TrackHeader th,
    const sim1636_cuda::Tuning1636* __restrict__ dTunPtr,
    const sim1636_cuda::Triangle* __restrict__ tris,
    const int32_t* __restrict__ cellOff,
    const int32_t* __restrict__ cellCnt,
    const int32_t* __restrict__ flatTris,
    const sim1636_cuda::RoutePt* __restrict__ route,
    const sim1636_cuda::KartState* __restrict__ dStartPtr,
    const TickSlot* dCands,
    TailScore* dTailScores) {
  int cid = blockIdx.x * blockDim.x + threadIdx.x;
  if (cid >= nCands) return;

  const TickSlot* seq = dCands + (size_t)cid * MAX_BRIDGE_TICKS;
  sim1636_cuda::KartState s = *dStartPtr;
  const sim1636_cuda::Tuning1636 tun = *dTunPtr;
  int32_t hc0 = s.hardCrashes;
  int32_t cg0 = s.chargerGrazes;
  uint32_t cr0 = s.resultCrashCount;
  float prevPosZ = s.pos.z;
  const double sfZGate = (double)route[0].z;
  int pendNit = 0, pendDual = 0;

  TailScore sc{};
  sc.exactFinishMs = 1e9;
  sc.crashProgress = s.progress;
  sc.finishMs = 0;
  sc.lap1Ms = 0;
  sc.crashRelTick = 999999;
  int curG = (int)s.chargerGrazes;
  float minGrazeDist2 = 1e12f;
  bool chActiveNearG = false;

  for (int k = 0; k < winLen; ++k) {
    uint8_t eAct[28], eDn[28];
    int nE = transduceTick(
      t0 + k, s.forwardSource, s.dualActiveSpeedLocked, s.activeDrift, s.driftDecay,
      s.physicsState, s.stateRemainingMs, s.dualBoosterState,
      s.speedSlots[0], s.speedSlots[1], s.driftLifecycleB50, s.committedGauge, s.pendingGauge, s.cachedDisplaySpeedKmh,
      s.instantGauge, s.instantAccelerationActive,
      tun.normalBoosterTime, tun.dualBoosterTickMin, tun.dualBoosterTickMax, tun.dualTransLowSpeed, tun.instAccelGaugeMinUsable,
      seq[k], pendNit, pendDual, eAct, eDn);
    for (int j = 0; j < nE; ++j) {
      sim1636_cuda::dispatchEdge(s, tun, eAct[j], eDn[j] != 0);
    }
    uint32_t prevTailCr = s.resultCrashCount;
    int32_t  prevTailGr = s.chargerGrazes;
    sim1636_cuda::stepTickBody(s, tun, th, tris, cellOff, cellCnt, flatTris, route);
    int cappedGrazes = sim1636_cuda::max(0, sim1636_cuda::min((int)s.chargerGrazes, nReqGrazes) - (int)cg0);
    int absNext = t0 + k + 1;
    float refP = (absNext <= champTicks)
                   ? dChampProg[absNext]
                   : (dChampProg[champTicks] + (float)(absNext - champTicks) * 0.62f);
    float progDeltaM = s.progress - refP;
    sc.crashProgress = s.progress + 6.0f * progDeltaM + 35.0f * (float)cappedGrazes;
    if ((int)s.chargerGrazes > curG) {
      curG = (int)s.chargerGrazes;
      minGrazeDist2 = 1e12f;
      chActiveNearG = false;
    } else if (curG >= 0 && curG < nReqGrazes && curG < 16) {
      float gDist = dGrazeDists[curG];
      if (fabsf(s.progress - gDist) < 22.0f) {
        if (s.chargerActive) chActiveNearG = true;
        float gx = s.pos.x - dGrazeDists[16 + 3 * curG + 0];
        float gy = s.pos.y - dGrazeDists[16 + 3 * curG + 1];
        float gz = s.pos.z - dGrazeDists[16 + 3 * curG + 2];
        float gd2 = gx * gx + gy * gy + gz * gz;
        if (gd2 < minGrazeDist2) minGrazeDist2 = gd2;
      }
      if (s.progress > gDist + 14.0f) {
        if (chActiveNearG) {
          float minDistM = (minGrazeDist2 < 1e11f) ? sqrtf(minGrazeDist2) : 12.0f;
          sc.crashProgress = gDist + 6.0f * progDeltaM + 35.0f * (float)cappedGrazes + 14.0f - 3.5f * sim1636_cuda::min(12.0f, minDistM);
          sc.crashRelTick = sim1636_cuda::max(8, k - 96);
          break;
        } else {
          // Charger wasn't active at this graze wall -> never deadlock at 5685.9m; advance curG and keep driving!
          curG++;
          minGrazeDist2 = 1e12f;
          chActiveNearG = false;
        }
      }
    }
    // Check valid 0-hardCrash finish FIRST using exact 3D sfZ finish-gate crossing time (<=90184.0000ms <=> tick 11273 s.pos.z <= sfZ)!
    if (s.finished && s.hardCrashes == hc0) {
      double dz = (double)sim1636_cuda::max(1e-4f, prevPosZ - s.pos.z);
      double overZ = (double)sim1636_cuda::max(0.f, (float)sfZGate - s.pos.z);
      sc.exactFinishMs = (double)s.finishMs - (overZ / dz) * 8.0;
      sc.finishMs = s.finishMs;
      sc.lap1Ms = s.lap1Ms;
      break;
    }
    // Exact Per-Tick Ghost-Car Clock-Time Pace Guard (exterminates 100% of missed-boost zombies within ~12 ticks of any missed SB/Dual/Nitro/EX!):
    if (absNext > 200 && progDeltaM < minProgDeltaM) {
      sc.crashProgress -= 240.0f;
      sc.crashRelTick = sim1636_cuda::max(8, k - 28);
      break;
    }
    // Strict Admissible A* Lower-Bound Filter (9.5 ms/m = 378.9 km/h > 332 km/h physical top speed):
    // Immediately penalize hopeless >+95ms missed-boost zombies BEFORE they can reward-hack 7576.6m by hitting the finish archway pillar 5cm before sfZ!
    float minPossibleFinishMs = (float)s.elapsedMs + sim1636_cuda::max(0.f, L2 - s.progress) * 9.5f;
    if (minPossibleFinishMs > maxAllowedExactMs) {
      sc.crashProgress -= 3500.0f;
      sc.crashRelTick = sim1636_cuda::max(10, k / 2);
      break;
    }
    bool tickHitTail = (s.resultCrashCount > prevTailCr);
    bool tickGrzTail = (s.chargerGrazes > prevTailGr);
    bool nearGrzTail = false;
    for (int gi = 0; gi < nReqGrazes && gi < 16; ++gi) {
      if (fabsf(s.progress - dGrazeDists[gi]) < 9.5f) { nearGrzTail = true; break; }
    }
    bool realScrape = tickHitTail && !tickGrzTail && !nearGrzTail && (s.prevSpeedKmh - s.cachedDisplaySpeedKmh > 13.5f);
    if (s.hardCrashes > hc0 || realScrape || ((t0 + k > 200) && s.cachedDisplaySpeedKmh < 170.f)) {
      // 3D Finish-Archway Pillar & Lateral Gate Funnel (x in [130.5, 156.5], y in [24.0, 33.0] near sfZ)!
      if (s.progress > L2 - 26.0f && !s.finished) {
        float xErr = (s.pos.x < 131.5f) ? (131.5f - s.pos.x) : ((s.pos.x > 155.5f) ? (s.pos.x - 155.5f) : 0.f);
        float yErr = (s.pos.y < 24.5f) ? (24.5f - s.pos.y) : ((s.pos.y > 32.5f) ? (s.pos.y - 32.5f) : 0.f);
        sc.crashProgress -= (1.5f + 5.0f * (xErr + yErr));
        sc.crashRelTick = sim1636_cuda::max(8, k - 18);
      } else {
        sc.crashRelTick = k;
      }
      break;
    }
    prevPosZ = s.pos.z;
  }
  if (!s.finished && sc.crashRelTick == 999999) {
    sc.crashRelTick = sim1636_cuda::max(10, winLen / 2);
    sc.crashProgress -= 3500.0f;
  }
  dTailScores[cid] = sc;
}

__global__ void kernel_gather_bridge(
    int nSelected,
    int winLen,
    const int32_t* dSrcIndices,
    const int32_t* dDstEliteSlots,
    const TickSlot* dCands,
    TickSlot* dElites) {
  int k = blockIdx.x;
  if (k >= nSelected) return;
  const TickSlot* src = dCands + (size_t)dSrcIndices[k] * MAX_BRIDGE_TICKS;
  TickSlot* dst = dElites + (size_t)dDstEliteSlots[k] * MAX_BRIDGE_TICKS;
  for (int t = threadIdx.x; t < winLen; t += blockDim.x) {
    dst[t] = src[t];
  }
}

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
        std::fprintf(fp, "{\"action\":%u,\"down\":%s}", ticks[t][j].action, ticks[t][j].down ? "true" : "false");
      }
      std::fputs("]}", fp);
    }
    std::fputs("]}\n", fp);
    std::fclose(fp);
  }
}

static std::vector<TickSlot> vecToSlots(const TickVec& w, int winLen) {
  std::vector<TickSlot> out(MAX_BRIDGE_TICKS);
  std::memset(out.data(), 0, out.size() * sizeof(TickSlot));
  int lim = std::min((int)w.size(), std::min(winLen, MAX_BRIDGE_TICKS));
  for (int t = 0; t < lim; ++t) {
    int c = std::min((int)w[t].size(), MAX_EV_PER_TICK);
    out[t].cnt = (uint8_t)c;
    for (int j = 0; j < c; ++j) out[t].ev[j] = { w[t][j].action, w[t][j].down };
  }
  return out;
}

static TickVec compressSlice(const TickVec& src, int cut, int gain) {
  int L = (int)src.size();
  if (gain <= 0 || L <= gain + 6) return src;
  int newL = L - gain;
  TickVec out(newL);
  cut = std::clamp(cut, 2, L - gain - 2);
  for (int t = 0; t < L; ++t) {
    int nt = (t >= cut + gain) ? (t - gain) : ((t >= cut) ? cut : t);
    nt = std::clamp(nt, 0, newL - 1);
    out[nt].insert(out[nt].end(), src[t].begin(), src[t].end());
  }
  return out;
}

static std::vector<EdgeEvent> reconcileStates(const KartState& cur, const KartState& tgt) {
  std::vector<EdgeEvent> rec;
  // NEVER emit {2, 0} while cur has an active boost (ps != 0), as KartSim dispatchEdge(2, false) zeroes physicsState & stateRemainingMs!
  if (cur.forwardSource > 0 && tgt.forwardSource == 0 && cur.physicsState == 0) rec.push_back({ 2, 0 });
  else if (cur.forwardSource == 0 && tgt.forwardSource > 0 &&
           !(cur.driftLifecycleB50 > 0.f && (cur.physicsState == 3 || cur.physicsState == 10))) rec.push_back({ 2, 1 });

  // Exact KartSim (rawDriftHeld, driftStartedThisHold) state-machine isomorphism:
  // Release unneeded steer keys BEFORE touching action 4 so priming {4, 1} never false-fires handleDriftChord!
  if (cur.leftHeld && !tgt.leftHeld) rec.push_back({ 0, 0 });
  if (cur.rightHeld && !tgt.rightHeld) rec.push_back({ 1, 0 });

  if (!tgt.activeDrift) {
    if (!tgt.rawDriftHeld || tgt.driftStartedThisHold) {
      // Spent or released Shift latch: MUST NOT leave cur armed (rawDriftHeld && !driftStartedThisHold),
      // and MUST NOT emit {4, 1} (which would arm cur and detonate a false drift on the next steer-down)!
      if (cur.rawDriftHeld && (!tgt.rawDriftHeld || !cur.driftStartedThisHold)) rec.push_back({ 4, 0 });
    } else {
      // Armed Shift latch (tgt.rawDriftHeld && !tgt.driftStartedThisHold, so tgt.rawSteer == 0):
      if (cur.rawDriftHeld && cur.driftStartedThisHold) {
        rec.push_back({ 4, 0 });
        rec.push_back({ 4, 1 });
      } else if (!cur.rawDriftHeld) {
        rec.push_back({ 4, 1 });
      }
    }
  } else {
    if (cur.rawDriftHeld && !tgt.rawDriftHeld) rec.push_back({ 4, 0 });
    else if (!cur.rawDriftHeld && tgt.rawDriftHeld) rec.push_back({ 4, 1 });
  }

  if (tgt.leftHeld && tgt.rightHeld) {
    if (tgt.rawSteer > 0) { if (!cur.rightHeld) rec.push_back({ 1, 1 }); rec.push_back({ 0, 1 }); }
    else { if (!cur.leftHeld) rec.push_back({ 0, 1 }); rec.push_back({ 1, 1 }); }
  } else {
    if (!cur.leftHeld && tgt.leftHeld) rec.push_back({ 0, 1 });
    if (!cur.rightHeld && tgt.rightHeld) rec.push_back({ 1, 1 });
  }
  // Seam Nitro-Pop & Dual-Booster Rescue: if tgt already popped a Nitro before this anchor (tgt.ps == 3/10) while cur still holds that tank (or is >=2850 gauge about to commit), emit {5,1} so cur pops it (or transduceTick latches nTTL=90 + dTTL=130)!
  int curTanks = (cur.speedSlots[0] == 6 ? 1 : 0) + (cur.speedSlots[1] == 6 ? 1 : 0);
  int tgtTanks = (tgt.speedSlots[0] == 6 ? 1 : 0) + (tgt.speedSlots[1] == 6 ? 1 : 0);
  if ((tgt.physicsState == 3 || tgt.physicsState == 10) && cur.physicsState != 3 && cur.physicsState != 10 &&
      (curTanks > tgtTanks || (cur.committedGauge + cur.pendingGauge >= 2850.f))) {
    if (cur.physicsState == 2 && cur.forwardSource > 0) { rec.push_back({ 2, 0 }); rec.push_back({ 2, 1 }); }
    rec.push_back({ 5, 1 }); rec.push_back({ 5, 0 });
  } else if (cur.physicsState == 3 && cur.dualBoosterState != 6 &&
             (tgt.dualBoosterState == 6 || tgt.physicsState == 10 || (cur.dualBoosterState == 8 && cur.stateRemainingMs < tgt.stateRemainingMs - 32))) {
    rec.push_back({ 5, 1 }); rec.push_back({ 5, 0 });
  }
  if (!cur.instantAccelerationActive && tgt.instantAccelerationActive) {
    rec.push_back({ 8, 1 }); rec.push_back({ 8, 0 });
  }
  return rec;
}

static std::vector<EdgeEvent> reconcileSteerDriftOnly(const KartState& cur, const KartState& tgt) {
  std::vector<EdgeEvent> rec;
  if (cur.leftHeld && !tgt.leftHeld) rec.push_back({ 0, 0 });
  if (cur.rightHeld && !tgt.rightHeld) rec.push_back({ 1, 0 });
  if (!tgt.activeDrift) {
    if (!tgt.rawDriftHeld || tgt.driftStartedThisHold) {
      if (cur.rawDriftHeld && (!tgt.rawDriftHeld || !cur.driftStartedThisHold)) rec.push_back({ 4, 0 });
    } else {
      if (cur.rawDriftHeld && cur.driftStartedThisHold) { rec.push_back({ 4, 0 }); rec.push_back({ 4, 1 }); }
      else if (!cur.rawDriftHeld) rec.push_back({ 4, 1 });
    }
  } else {
    if (cur.rawDriftHeld && !tgt.rawDriftHeld) rec.push_back({ 4, 0 });
    else if (!cur.rawDriftHeld && tgt.rawDriftHeld) rec.push_back({ 4, 1 });
  }
  if (tgt.leftHeld && tgt.rightHeld) {
    if (tgt.rawSteer > 0) { if (!cur.rightHeld) rec.push_back({ 1, 1 }); rec.push_back({ 0, 1 }); }
    else { if (!cur.leftHeld) rec.push_back({ 0, 1 }); rec.push_back({ 1, 1 }); }
  } else {
    if (!cur.leftHeld && tgt.leftHeld) rec.push_back({ 0, 1 });
    if (!cur.rightHeld && tgt.rightHeld) rec.push_back({ 1, 1 });
  }
  return rec;
}

// Decoupled {0, 1, 4} Steering+Drift Cross-Lap/Cross-Donor Transplant:
// Replaces ONLY steering & drift ({0, 1, 4}) across baseWin[rel0 .. rel0+subLen) with donFull[don0 .. don0+subLen),
// while preserving 100% of recipient's throttle/Nitro/Dual/EX ({2, 3, 5, 8}) schedule!
static TickVec transplantSteerDriftSegment(
    const TickVec& baseWin,
    int t0,
    int rel0,
    int subLen,
    const TickVec& donFull,
    const std::vector<KartState>& baseCk,
    const std::vector<KartState>& donCk,
    int don0) {
  TickVec out = baseWin;
  if (rel0 < 0 || subLen <= 4 || rel0 >= (int)out.size() || don0 < 0 || don0 >= (int)donFull.size()) return out;
  int effLen = std::min({ subLen, (int)out.size() - rel0, (int)donFull.size() - don0 });
  if (effLen <= 4) return out;
  for (int k = 0; k < effLen; ++k) {
    std::vector<EdgeEvent> tk;
    if (k == 0 && t0 + rel0 < (int)baseCk.size() && don0 < (int)donCk.size()) {
      tk = reconcileSteerDriftOnly(baseCk[t0 + rel0], donCk[don0]);
    }
    for (auto e : donFull[don0 + k]) {
      if (e.action == 0 || e.action == 1 || e.action == 4) tk.push_back(e);
    }
    for (auto e : baseWin[rel0 + k]) {
      if (e.action != 0 && e.action != 1 && e.action != 4) tk.push_back(e);
    }
    out[rel0 + k] = std::move(tk);
  }
  int endRel = rel0 + effLen;
  if (endRel < (int)out.size() && t0 + endRel < (int)baseCk.size() && don0 + effLen < (int)donCk.size()) {
    auto recBack = reconcileSteerDriftOnly(donCk[don0 + effLen], baseCk[t0 + endRel]);
    if (!recBack.empty()) {
      recBack.insert(recBack.end(), out[endRel].begin(), out[endRel].end());
      out[endRel] = std::move(recBack);
    }
  }
  return out;
}

static int pickCleanAnchorNear(const std::vector<KartState>& ck, int desired, int rad = 110) {
  if (desired <= 25) return std::max(0, desired);
  int lo = std::max(30, desired - rad);
  int hi = std::min((int)ck.size() - 40, desired + rad);
  int bestT = std::clamp(desired, 30, (int)ck.size() - 40);
  float bestCost = 1e9f;
  for (int t = lo; t <= hi; ++t) {
    const auto& s = ck[t];
    float cost = 0.04f * std::fabs((float)(t - desired));
    if (s.activeDrift) cost += 260.f;
    if (s.triggerPhase) cost += 140.f;
    if (s.driftDecay > 0.f) cost += 180.f;
    if (s.pendingGauge > 0.f) cost += 320.f;
    if (s.instantAccelerationActive) cost += 80.f;
    if (s.instantWallCollisionAnchorMs != 0) cost += 60.f;
    if (s.driftLifecycleB50 > 0.f) cost += 950.f;
    if (s.oneSubstepDrift) cost += 950.f;
    if (std::fabs(s.localRightSpeed) > 0.72f * std::max(10.f, std::fabs(s.localForwardSpeed))) cost += 480.f;
    // Never anchor inside an unarmed pre-Dual window (e.g. 6311 = 26 ticks after 6285 Nitro pop, before 6365 Dual arm) or active ps=2/driftTailLatch 4-spray!
    if (s.physicsState == 3 && s.dualBoosterState != 6 && !s.dualActiveSpeedLocked) cost += 620.f;
    if (s.physicsState == 2) cost += 380.f;
    if (s.driftTailLatch) cost += 440.f;
    // Never place an anchor within [-10..+22] ticks of a Nitro/SB/Crab-Boost/4-spray transition, OR [-20..+48] ticks of a Charger wall graze!
    int uLo = std::max(0, t - 10), uHi = std::min((int)ck.size() - 1, t + 22);
    bool nearTransition = false;
    for (int u = uLo; u <= uHi; ++u) {
      if ((u >= t - 5 && (ck[u].physicsState != s.physicsState ||
                          ck[u].speedSlots[0] != s.speedSlots[0] ||
                          ck[u].speedSlots[1] != s.speedSlots[1] ||
                          ck[u].chargerActivations != s.chargerActivations)) ||
          ck[u].driftLifecycleB50 > 0.f ||
          ck[u].oneSubstepDrift ||
          (u >= t - 5 && u <= t + 6 && (ck[u].activeDrift != s.activeDrift ||
                                        (ck[u].driftDecay > 0.f) != (s.driftDecay > 0.f) ||
                                        ck[u].pendingGauge > 0.f))) {
        nearTransition = true;
        break;
      }
    }
    if (nearTransition) cost += 340.f;
    int gLo = std::max(0, t - 20), gHi = std::min((int)ck.size() - 1, t + 48);
    if (ck[gLo].chargerGrazes != ck[gHi].chargerGrazes) cost += 420.f;
    cost += 1.5f * std::fabs(s.angVel.y);
    if (cost < bestCost) {
      bestCost = cost;
      bestT = t;
    }
  }
  // Never anchor inside a continuous ps==2 4-spray ridge (e.g. 7394..7682 or 9000..9480), active drift, unarmed pre-Dual (9984), or uncommitted slip gauge!
  bool surroundedByDrift = (bestT >= 28 && bestT + 34 < (int)ck.size() && ck[bestT - 25].activeDrift && ck[bestT + 30].activeDrift);
  bool unarmedPreDual = (ck[bestT].physicsState == 3 && ck[bestT].dualBoosterState != 6 && !ck[bestT].dualActiveSpeedLocked);
  if ((ck[bestT].physicsState == 2 || ck[bestT].activeDrift || ck[bestT].driftLifecycleB50 > 0.f || ck[bestT].pendingGauge > 0.f || unarmedPreDual || surroundedByDrift) && hi < (int)ck.size() - 45) {
    int hiExt = std::min((int)ck.size() - 40, desired + 620);
    for (int t = hi + 1; t <= hiExt; ++t) {
      const auto& s = ck[t];
      if (s.activeDrift || s.physicsState == 2 || s.driftLifecycleB50 > 0.f || s.pendingGauge > 0.f || s.driftDecay > 0.f) continue;
      if (s.physicsState == 3 && s.dualBoosterState != 6 && !s.dualActiveSpeedLocked) continue;
      if (t >= 28 && t + 34 < (int)ck.size() && (ck[t - 22].activeDrift || ck[t + 26].activeDrift)) continue;
      if (std::fabs(s.angVel.y) > 0.45f) continue;
      bestT = t;
      break;
    }
  }
  return bestT;
}

struct BridgeJob {
  int t0;
  int tTarget;
  const char* tag;
};

int main(int argc, char** argv) {
  int gpuId = 0, B = 32768, gensPerBridge = 750;
  std::string seedPath  = "/workspace/tr_sweep.trajectory.json.bin";
  std::string donorPath = "";
  std::string outPath   = "/workspace/br_out.trajectory.json";
  std::string mode      = "sec10_reclaim";

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--gpu" && i + 1 < argc) gpuId = std::atoi(argv[++i]);
    else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
    else if (a == "--gens" && i + 1 < argc) gensPerBridge = std::atoi(argv[++i]);
    else if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
    else if (a == "--donor" && i + 1 < argc) donorPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--mode" && i + 1 < argc) mode = argv[++i];
  }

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

  TickVec champ = loadBin(seedPath);
  std::vector<KartState> ckpts;
  std::vector<float> grazeDists;
  std::vector<Vec3> grazePos;
  float* dGrazeBuf = nullptr;
  float* dChampProg = nullptr;
  CUDA_CHECK(cudaMalloc(&dGrazeBuf, 64 * sizeof(float)));
  CUDA_CHECK(cudaMalloc(&dChampProg, 16384 * sizeof(float)));
  double bestExact = 1e9;
  auto rebuildTrace = [&]() {
    // Strip zero-effect phantom-drift (action==4) landmines where activeDrift/triggerPhase never engaged (100% 0-ULP transparent, prevents +2ms phase shifts from detonating unintended downstream drifts!):
    {
      std::vector<KartState> rawCk(champ.size() + 1);
      KartState rs = initS;
      for (size_t t = 0; t < champ.size(); ++t) {
        rawCk[t] = rs;
        sim.stepTick(rs, champ[t].data(), (int)champ[t].size());
      }
      rawCk[champ.size()] = rs;
      int holdStart = -1;
      bool usedDr = false;
      rs = initS;
      for (size_t t = 0; t < champ.size(); ++t) {
        for (auto e : champ[t]) {
          if (e.action == 4 && e.down != 0) { if (holdStart < 0) { holdStart = (int)t; usedDr = false; } }
          sim.dispatchEdge(rs, e.action, e.down != 0);
          if (rs.activeDrift || rs.triggerPhase || rs.delayedDriftRequest) usedDr = true;
          if (e.action == 4 && e.down == 0) {
            if (holdStart >= 0 && !usedDr && rawCk[t + 1].driftLifecycleB50 == 0.f) {
              TickVec cand = champ;
              int cRem = 0;
              for (int u = holdStart; u <= (int)t; ++u) {
                std::vector<EdgeEvent> kp;
                for (auto ce : cand[u]) { if (ce.action == 4) cRem++; else kp.push_back(ce); }
                cand[u] = std::move(kp);
              }
              if (cRem > 0) {
                KartState vs = rs; // verify locally across [holdStart..t+2] then full end
                vs = rawCk[holdStart];
                bool okM = true;
                int uLim = std::min((int)champ.size(), (int)t + 4);
                for (int u = holdStart; u < uLim; ++u) {
                  sim.stepTick(vs, cand[u].data(), (int)cand[u].size());
                  if (vs.pos.x != rawCk[u+1].pos.x || vs.pos.z != rawCk[u+1].pos.z ||
                      vs.committedGauge != rawCk[u+1].committedGauge || vs.pendingGauge != rawCk[u+1].pendingGauge ||
                      vs.driftLifecycleB50 != rawCk[u+1].driftLifecycleB50 || vs.activeDrift != rawCk[u+1].activeDrift ||
                      vs.rawDriftHeld != rawCk[u+1].rawDriftHeld || vs.driftStartedThisHold != rawCk[u+1].driftStartedThisHold) {
                    okM = false; break;
                  }
                }
                if (okM) champ = std::move(cand);
              }
            }
            holdStart = -1; usedDr = false;
          }
        }
        rs = rawCk[t + 1];
        if (rs.activeDrift || rs.triggerPhase || rs.delayedDriftRequest) usedDr = true;
      }
      // Also strip zero-effect spam {8,1}/{8,0} edges where instantAccelerationActive never engaged (keeps exTTL 100% 0-ULP transparent!):
      for (size_t t = 0; t < champ.size(); ++t) {
        if (rawCk[t].instantGauge < sim.tun.instAccelGaugeMinUsable && !rawCk[t + 1].instantAccelerationActive) {
          bool has8 = false;
          for (auto e : champ[t]) if (e.action == 8) { has8 = true; break; }
          if (has8) {
            std::vector<EdgeEvent> kp;
            for (auto e : champ[t]) if (e.action != 8) kp.push_back(e);
            KartState vs = rawCk[t];
            sim.stepTick(vs, kp.data(), (int)kp.size());
            if (vs.instantAccelerationActive == rawCk[t + 1].instantAccelerationActive &&
                vs.instantGauge == rawCk[t + 1].instantGauge && vs.pos.x == rawCk[t + 1].pos.x) {
              champ[t] = std::move(kp);
            }
          }
        }
      }
    }
    ckpts.resize(champ.size() + 1);
    grazeDists.clear();
    grazePos.clear();
    KartState s = initS;
    const double sfZHost = (double)sim.track.route[0].z;
    float prevZ = s.pos.z;
    int32_t prevG = 0;
    bestExact = 1e9;
    for (size_t t = 0; t < champ.size(); ++t) {
      ckpts[t] = s;
      sim.stepTick(s, champ[t].data(), (int)champ[t].size());
      while (s.chargerGrazes > prevG) {
        grazeDists.push_back(s.progress);
        grazePos.push_back(s.pos);
        prevG++;
      }
      if (s.finished && bestExact > 1e8) {
        double dz = std::max(1e-4, (double)prevZ - (double)s.pos.z);
        double overZ = std::max(0.0, sfZHost - (double)s.pos.z);
        bestExact = (double)s.finishMs - (overZ / dz) * 8.0;
      }
      prevZ = s.pos.z;
    }
    ckpts[champ.size()] = s;
    std::vector<float> hChampProg(16384, s.progress);
    for (size_t u = 0; u <= std::min<size_t>(16383, champ.size()); ++u) hChampProg[u] = ckpts[u].progress;
    CUDA_CHECK(cudaMemcpy(dChampProg, hChampProg.data(), 16384 * sizeof(float), cudaMemcpyHostToDevice));
    float gTmp[64] = { 0.f };
    for (size_t gi = 0; gi < std::min<size_t>(16, grazeDists.size()); ++gi) {
      gTmp[gi] = grazeDists[gi];
      gTmp[16 + 3 * gi + 0] = grazePos[gi].x;
      gTmp[16 + 3 * gi + 1] = grazePos[gi].y;
      gTmp[16 + 3 * gi + 2] = grazePos[gi].z;
    }
    CUDA_CHECK(cudaMemcpy(dGrazeBuf, gTmp, 64 * sizeof(float), cudaMemcpyHostToDevice));
  };
  auto hasMissedGraze = [&](const KartState& st) -> bool {
    return (st.chargerGrazes >= 0 &&
            (size_t)st.chargerGrazes < grazeDists.size() &&
            st.progress > grazeDists[(size_t)st.chargerGrazes] + 15.0f);
  };
  rebuildTrace();
  std::printf("=== HBM3 12D State-Lock Surgical Bridge Engine (GPU %d | mode=%s | B=%d) ===\n", gpuId, mode.c_str(), B);
  std::printf("Seed %s: finishMs=%d (L1=%d/L2=%d) exact=%.4fms\n",
    seedPath.c_str(), ckpts.back().finishMs, ckpts.back().lap1Ms,
    ckpts.back().finishMs - ckpts.back().lap1Ms, bestExact);
  std::fflush(stdout);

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

  TickSlot *dElites = nullptr, *dCands = nullptr;
  CandMeta* dMeta = nullptr;
  BridgeScore* dScores = nullptr;
  TailScore* dTailScores = nullptr;
  int32_t *dSrcIdx = nullptr, *dDstSlot = nullptr;
  CUDA_CHECK(cudaMalloc(&dElites,     (size_t)MAX_ELITES * MAX_BRIDGE_TICKS * sizeof(TickSlot)));
  CUDA_CHECK(cudaMalloc(&dCands,      (size_t)B * MAX_BRIDGE_TICKS * sizeof(TickSlot)));
  CUDA_CHECK(cudaMalloc(&dMeta,       (size_t)B * sizeof(CandMeta)));
  CUDA_CHECK(cudaMalloc(&dScores,     (size_t)B * sizeof(BridgeScore)));
  CUDA_CHECK(cudaMalloc(&dTailScores, (size_t)B * sizeof(TailScore)));
  CUDA_CHECK(cudaMalloc(&dSrcIdx,     MAX_ELITES * 4));
  CUDA_CHECK(cudaMalloc(&dDstSlot,    MAX_ELITES * 4));
  auto* dTunBuf   = (sim1636_cuda::Tuning1636*)up(&tun, sizeof(tun));
  sim1636_cuda::KartState *dKs0Buf = nullptr, *dKsTgtBuf = nullptr;
  CUDA_CHECK(cudaMalloc(&dKs0Buf,   sizeof(sim1636_cuda::KartState)));
  CUDA_CHECK(cudaMalloc(&dKsTgtBuf, sizeof(sim1636_cuda::KartState)));

  std::vector<BridgeJob> jobs;
  if (mode == "snap_direct_endgame") {
    jobs = {
      { 0,   99999, "SNAP-CUT0-4SP-ENDGAME" },
      { -18, 99999, "SNAP-CUT18-4SP-ENDGAME" },
      { -32, 99999, "SNAP-CUT32-4SP-ENDGAME" },
      { -56, 99999, "SNAP-CUT56-4SP-ENDGAME" },
      { -120,99999, "SNAP-CUT120-4SP-ENDGAME" }
    };
  } else if (mode == "l2_995a_downhill_leak") {
    jobs = {
      { 8960,  9760,  "L2-995A-DOWNHILL-4SPRAY-BRIDGE" },
      { 8960,  99999, "L2-995A-DOWNHILL-TO-FINISH" },
      { 8440,  9620,  "L2-995A-GRAZE45-DOWNHILL" },
      { 9220,  99999, "L2-995A-MIDDOWNHILL-FINISH" }
    };
  } else if (mode == "l2_995a_hairpin_decoupled" || mode == "l2_asym4_hairpin_endgame") {
    jobs = {
      { 9850,  10340, "L2-ASYM4-DECOUPLED-BRIDGE" },
      { 9850,  99999, "L2-ASYM4-DECOUPLED-TO-FINISH" },
      { 9630,  99999, "L2-PREHAIRPIN-BIGC-TO-FINISH" },
      { 10100, 99999, "L2-BIGC-GRAZE6-TO-FINISH" }
    };
  } else if (mode == "l2_995a_endgame_leak" || mode == "l2_endgame_gap10972") {
    jobs = {
      { 10910, 99999, "L2-CHICANE-DONOR-FINISH" },
      { 10760, 99999, "L2-JUMP2-EARLYDROP-FINISH" },
      { 10450, 99999, "L2-POST-EX4-JUMPS-FINISH" },
      { 10280, 99999, "L2-GRAZE6-EX4-FINISH" }
    };
  } else if (mode == "l2_995a_bridge_refine" || mode == "l2_asym3_bridge_endgame") {
    jobs = {
      { 8010,  8860,  "L2-980A-BRIDGE-ARCH-LOCK" },
      { 8010,  99999, "L2-980A-BRIDGE-TO-FINISH" },
      { 8520,  99999, "L2-ARCH-EXIT-TO-FINISH" },
      { 7780,  8680,  "L2-PREBRIDGE-ENTRY-LOCK" }
    };
  } else if (mode == "l1_decoupled_uphill") {
    jobs = {
      { 1350,  2120,  "L1-UPHILL-DECOUPLED-L2DONOR" },
      { 1326,  2677,  "L1-UPHILL-FULL-DECOUPLED" },
      { 1139,  2150,  "L1-PREUPHILL-EX1-LOCK" },
      { 1814,  2973,  "L1-1954-SB-CREST-GRAZE1" }
    };
  } else if (mode == "l1_decoupled_jump2_sec10") {
    jobs = {
      { 5175,  99999, "L1-JUMP2-DECOUPLED-DIRECT-FINISH" },
      { 5175,  5960,  "L1-JUMP2-DECOUPLED-CROSSLINE" },
      { 5195,  6365,  "SEC10-6285-DOUBLEPOP-RECLAIM" },
      { 4740,  99999, "L1-EX2-CROSSLINE-DIRECT-FINISH" }
    };
  } else if (mode == "l1_decoupled_turn2_dual") {
    jobs = {
      { 540,   1050,  "L1-300M-DECOUPLED-L2DONOR" },
      { 540,   1326,  "L1-TURN2-4-DUAL-RECLAIM" },
      { 640,   1580,  "L1-NITRO2-DUAL-1231-RECLAIM" },
      { 390,   1326,  "L1-TURN1-0MS-NITRO3-SPEND" }
    };
  } else if (mode == "l2_turn1_uphill_chain") {
    jobs = {
      { 6224,  7273,  "L2-6285-RECLAIM-TO-EX3" },
      { 5758,  6904,  "L2-TURN1-TO-TURN5-6285" },
      { 6904,  8090,  "L2-UPHILL-TO-BRIDGE-ENTRY" },
      { 7486,  8546,  "L2-CREST-TO-GRAZE4" }
    };
  } else if (mode == "l1_all_asym") {
    jobs = {
      { 5195,  6365,  "SEC10-POST6287-ISOMORPH" },
      { 4737,  5938,  "L1-CHICANE-CROSSLINE" },
      { 540,   1326,  "L1-ASYM1-L2DONOR-TURN2-4" },
      { 640,   1580,  "L1-NITRO2-DUAL-UPHILL-BASE" },
      { 1326,  2677,  "L1-UPHILL-44D1-RECLAIM" },
      { 4740,  99999, "L1-EX2-CROSSLINE-TO-FINISH" }
    };
  } else if (mode == "l1_asym1_turn2_dual" || mode == "turn1_sec10_reclaim" || mode == "turn1_reclaim") {
    jobs = {
      { 540,   1326,  "L1-ASYM1-L2DONOR-TURN2-4" },
      { 640,   1580,  "L1-NITRO2-DUAL-UPHILL-BASE" },
      { 390,   1326,  "TURN1-RECLAIM-0MS-NITRO3" },
      { 195,   1139,  "TURN1-TO-TURN4" },
      { 20,    1326,  "START-TO-TURN5-FULL" }
    };
  } else if (mode == "l1_asym5_crossline" || mode == "sec10_reclaim") {
    jobs = {
      { 5195,  6365,  "SEC10-POST6287-ISOMORPH" },
      { 4737,  5938,  "L1-CHICANE-CROSSLINE" },
      { 4790,  5760,  "L1-EX7STEP-CHICANE-CROSS" },
      { 4740,  99999, "L1-EX2-CROSSLINE-TO-FINISH" },
      { 5017,  6718,  "BIGC-EXIT-TO-L2-TURN4" }
    };
  } else if (mode == "l1_uphill_ridge_donor" || mode == "uphill_reclaim") {
    jobs = {
      { 1326,  2677,  "L1-UPHILL-44D1-RECLAIM" },
      { 1814,  2973,  "L1-1954-SB-DEL-CREST" },
      { 1139,  2150,  "L1-HAIRPIN1-UPHILL-EX-POOL" },
      { 2677,  3693,  "L1-HAIRPIN-COMPLEX-A" },
      { 3513,  4737,  "L1-HAIRPIN-TO-BIGC" }
    };
  } else if (mode == "l2_compound_direct" || mode == "lap2_full_direct") {
    jobs = {
      { 9580,  99999, "L2-HAIRPIN-ASYM4-GAP-FINISH" },
      { 7486,  99999, "L2-CREST-7684-TO-FINISH" },
      { 6224,  99999, "L2-TURN3-UPHILL-TO-FINISH" },
      { 10460, 99999, "L2-EX4-JUMPS-TO-FINISH" }
    };
  } else if (mode == "disarmed_endgame_polish") {
    jobs = {
      { 9520,  99999, "DISARMED-END-9520" },
      { 8860,  99999, "DISARMED-END-8860" },
      { 7486,  99999, "DISARMED-END-7486" },
      { 6224,  99999, "DISARMED-END-6224" },
      { 10450, 99999, "DISARMED-END-10450" },
      { 10820, 99999, "DISARMED-END-10820" }
    };
  } else if (mode == "lap2_endgame_macro") {
    jobs = {
      { 10770, 99999, "L2-JUMP2-EARLYDROP-FINISH" },
      { 10310, 99999, "L2-GRAZE6-EX-JUMPS-FINISH" },
      { 9630,  99999, "L2-BIGC-PLAYER3-TO-FINISH" },
      { 8906,  99999, "L2-HAIRPIN-BIGC-TO-FINISH" }
    };
  } else {
    // l2_uphill_bridges / lap2_bridges: Surgical Lap-2 upstream bridges + integer-tick CHAIN-HOP forwarding!
    jobs = {
      { 6224,  7273,  "L2-TURN3-TO-UPHILL-EX" },
      { 5758,  6904,  "L2-TURN1-TO-TURN5" },
      { 6904,  8254,  "L2-UPHILL-FULL" },
      { 7486,  8546,  "L2-CREST-7684-SLOTDUMP" },
      { 8254,  9266,  "L2-DOWNHILL-S-COMPLEX" },
      { 8906,  9987,  "L2-HAIRPIN-TO-BIGC-ENTRY" }
    };
  }

  auto evalFullTicksExact = [&](const TickVec& tv, int& outFinMs, int& outL1Ms, uint32_t& outCr) -> double {
    KartState vs = initS;
    const double sfZHost = (double)sim.track.route[0].z;
    float prevZ = vs.pos.z;
    for (size_t t = 0; t < tv.size(); ++t) {
      sim.stepTick(vs, tv[t].data(), (int)tv[t].size());
      if (vs.hardCrashes > 0) return 1e9;
      if (vs.finished) {
        double dz = std::max(1e-4, (double)prevZ - (double)vs.pos.z);
        double overZ = std::max(0.0, sfZHost - (double)vs.pos.z);
        outFinMs = vs.finishMs;
        outL1Ms  = vs.lap1Ms;
        outCr    = vs.resultCrashCount;
        return (double)vs.finishMs - (overZ / dz) * 8.0;
      }
      prevZ = vs.pos.z;
    }
    return 1e9;
  };

  const std::string globalBestPath = "/workspace/global_best.bin";
  auto publishGlobalBest = [&]() {
    TickStream gts;
    if (FILE* gf = std::fopen(globalBestPath.c_str(), "rb")) {
      std::fclose(gf);
      if (gts.load(globalBestPath.c_str()) && gts.nTicks > 1000) {
        TickVec gv(gts.nTicks);
        for (int t = 0; t < gts.nTicks; ++t)
          gv[t].assign(gts.ev.data() + gts.off[t], gts.ev.data() + gts.off[t] + gts.cnt[t]);
        int fM = 0, l1M = 0; uint32_t cr = 0;
        double gEx = evalFullTicksExact(gv, fM, l1M, cr);
        if (gEx <= bestExact + 1e-5) return;
      }
    }
    std::string tmpP = globalBestPath + ".tmp." + std::to_string(gpuId) + "." + std::to_string((int)getpid());
    saveBin(tmpP, champ);
    std::rename(tmpP.c_str(), globalBestPath.c_str());
  };

  auto syncGlobalBest = [&]() {
    if (FILE* gf = std::fopen(globalBestPath.c_str(), "rb")) {
      std::fclose(gf);
      TickStream gts;
      if (gts.load(globalBestPath.c_str()) && gts.nTicks > 1000) {
        TickVec gv(gts.nTicks);
        for (int t = 0; t < gts.nTicks; ++t)
          gv[t].assign(gts.ev.data() + gts.off[t], gts.ev.data() + gts.off[t] + gts.cnt[t]);
        int fM = 0, l1M = 0; uint32_t cr = 0;
        double gEx = evalFullTicksExact(gv, fM, l1M, cr);
        if (gEx < bestExact - 1e-4) {
          double gainMs = bestExact - gEx;
          bestExact = gEx;
          champ = std::move(gv);
          rebuildTrace();
          saveJson(outPath, champ, bestExact, fM);
          std::printf("  🌐 [GPU %d] Adopted faster sibling champion (-%.3fms)! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u\n",
            gpuId, gainMs, fM, l1M, fM - l1M, bestExact, cr);
          std::fflush(stdout);
        }
      }
    }
  };

  uint64_t hostSeed = 0x517cc1b727220a95ULL ^ ((uint64_t)(gpuId + 1) * 0x9e3779b97f4a7c15ULL) ^ ((uint64_t)getpid() * 0xbf58476d1ce4e5b9ULL);
  auto hostNext = [&]() { hostSeed ^= hostSeed << 13; hostSeed ^= hostSeed >> 7; hostSeed ^= hostSeed << 17; return hostSeed; };

  std::vector<CandMeta> hMeta(B);
  std::vector<BridgeScore> hScores(B);
  std::vector<TailScore> hTailScores(B);
  std::vector<TickSlot> hWinBuf(MAX_BRIDGE_TICKS);

  // In-HBM3 GPU Downstream Tail-Healer: freezes [0 .. healT0) (preserving 100% of upstream -8*g ms gain!)
  // and heals any downstream corner offset across [healT0 .. FINISH] at 32,768 candidates/gen!
  auto healSplicedTailOnGPU = [&](const TickVec& rawSpliced, int minFreezeT, int healGens, const char* tag, int sp, int gTicks) -> bool {
    // Replay spliced on CPU WITH transduceTick from minFreezeT onward so deferred EX (exTTL), Nitro (nTTL), Dual (dTTL) & SB (sbTTL)
    // are 100% preserved in sCk[healT0] (NEVER baking a dead missed EX #3/#4 between minFreezeT and crashT-340 into dKs0Buf!)
    TickVec spliced = rawSpliced;
    spliced.resize(rawSpliced.size() + 24);
    std::vector<KartState> sCk(spliced.size() + 1);
    KartState s = initS;
    int crashT = -1;
    int pnPre = 0, pdPre = 0;
    std::vector<int> pnSnap(spliced.size() + 1, 0), pdSnap(spliced.size() + 1, 0);
    for (size_t t = 0; t < spliced.size(); ++t) {
      sCk[t] = s;
      pnSnap[t] = pnPre;
      pdSnap[t] = pdPre;
      if (t >= (size_t)std::max(20, minFreezeT)) {
        TickSlot slPre{}; slPre.cnt = (uint8_t)std::min((int)spliced[t].size(), MAX_EV_PER_TICK);
        for (int j = 0; j < slPre.cnt; ++j) slPre.ev[j] = { spliced[t][j].action, spliced[t][j].down };
        uint8_t eAP[28], eDP[28];
        int nEP = transduceTick((int)t, s.forwardSource, s.dualActiveSpeedLocked, s.activeDrift, s.driftDecay,
          s.physicsState, s.stateRemainingMs, s.dualBoosterState, s.speedSlots[0], s.speedSlots[1],
          s.driftLifecycleB50, s.committedGauge, s.pendingGauge, s.cachedDisplaySpeedKmh,
          s.instantGauge, s.instantAccelerationActive,
          sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
          slPre, pnPre, pdPre, eAP, eDP);
        std::vector<EdgeEvent> tkP(nEP);
        for (int j = 0; j < nEP; ++j) tkP[j] = { eAP[j], eDP[j] };
        spliced[t] = std::move(tkP);
      }
      sim.stepTick(s, spliced[t].data(), (int)spliced[t].size());
      if (s.finished && s.hardCrashes == 0) {
        spliced.resize(t + 1);
        int fMD = 0, l1MD = 0; uint32_t crD = 0;
        double cpuExD = evalFullTicksExact(spliced, fMD, l1MD, crD);
        if (cpuExD < bestExact - 1e-4) {
          double gainMs = bestExact - cpuExD;
          bestExact = cpuExD;
          champ = std::move(spliced);
          rebuildTrace();
          saveJson(outPath, champ, bestExact, fMD);
          publishGlobalBest();
          std::printf("  🏆⚡ [GPU %d %s TAIL-TRANSDUCE-DIRECT SP %d g=%+d] NEW 0-ULP RECORD (-%.3fms)! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u ticks=%zu -> %s\n",
            gpuId, tag, sp, gTicks, gainMs, fMD, l1MD, fMD - l1MD, bestExact, crD, champ.size(), outPath.c_str());
          std::fflush(stdout);
          return true;
        }
        break;
      }
      float minPosPre = (float)s.elapsedMs + std::max(0.f, L2 - s.progress) * 9.5f;
      if (t >= (size_t)minFreezeT && minPosPre > (float)(bestExact + 92.0)) { crashT = (int)t; break; }
      bool tickHitS = (s.resultCrashCount > sCk[t].resultCrashCount);
      bool tickGrzS = (s.chargerGrazes > sCk[t].chargerGrazes);
      bool nearGrzS = false;
      for (float gd : grazeDists) if (std::fabs(s.progress - gd) < 9.5f) { nearGrzS = true; break; }
      bool scrapeS = (t >= (size_t)minFreezeT) && tickHitS && !tickGrzS && !nearGrzS && (s.prevSpeedKmh - s.cachedDisplaySpeedKmh > 13.5f);
      if (s.hardCrashes > 0 || scrapeS || ((t > 200) && s.cachedDisplaySpeedKmh < 170.f)) { crashT = (int)t; break; }
      if (s.chargerActive && (size_t)s.chargerGrazes < grazeDists.size() && s.progress > grazeDists[s.chargerGrazes] + 18.0f) {
        crashT = (int)t; break;
      }
    }
    if (spliced.size() > rawSpliced.size()) spliced.resize(rawSpliced.size());
    int healT0 = (crashT >= 0)
        ? std::max(minFreezeT, crashT - 340)
        : std::clamp(minFreezeT, 20, std::max(20, (int)rawSpliced.size() - 120));
    int tailLen = std::min(MAX_BRIDGE_TICKS - 8, (int)rawSpliced.size() - healT0 + 160);
    if (healT0 < 20 || tailLen < 40 || (int)rawSpliced.size() - healT0 > MAX_BRIDGE_TICKS - 12) return false;

    TickVec baseTail(rawSpliced.begin() + healT0, rawSpliced.end());
    if (!baseTail.empty()) {
      if (((pdSnap[healT0] >> 10) & 0x3ff) > 0) { baseTail[0].push_back({ 8, 1 }); baseTail[0].push_back({ 8, 0 }); }
      if ((pnSnap[healT0] & 0x3ff) > 0 || (pdSnap[healT0] & 0x3ff) > 0) { baseTail[0].push_back({ 5, 1 }); baseTail[0].push_back({ 5, 0 }); }
    }
    baseTail.resize(tailLen);
    auto sl0 = vecToSlots(baseTail, tailLen);
    int nEl = 0;
    int elFoc[64];
    std::memset(elFoc, 0, sizeof(elFoc));
    auto traceTailFoc = [&](const TickVec& tv) -> int {
      KartState ps = sCk[healT0];
      int32_t hc0 = ps.hardCrashes;
      int32_t cg0 = ps.chargerGrazes;
      uint32_t cr0 = ps.resultCrashCount;
      int pn = 0, pd = 0;
      for (int k = 0; k < tailLen; ++k) {
        TickSlot sl{}; sl.cnt = (uint8_t)std::min((int)tv[k].size(), MAX_EV_PER_TICK);
        for (int j = 0; j < sl.cnt; ++j) sl.ev[j] = { tv[k][j].action, tv[k][j].down };
        uint8_t eA[28], eD[28];
        int nE = transduceTick(healT0 + k, ps.forwardSource, ps.dualActiveSpeedLocked, ps.activeDrift, ps.driftDecay,
          ps.physicsState, ps.stateRemainingMs, ps.dualBoosterState, ps.speedSlots[0], ps.speedSlots[1],
          ps.driftLifecycleB50, ps.committedGauge, ps.pendingGauge, ps.cachedDisplaySpeedKmh,
          ps.instantGauge, ps.instantAccelerationActive,
          sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
          sl, pn, pd, eA, eD);
        std::vector<EdgeEvent> tk(nE); for (int j = 0; j < nE; ++j) tk[j] = { eA[j], eD[j] };
        uint32_t prevPsCr = ps.resultCrashCount;
        int32_t  prevPsGr = ps.chargerGrazes;
        sim.stepTick(ps, tk.data(), (int)tk.size());
        if (ps.finished && ps.hardCrashes == hc0) return 0;
        float minPosF = (float)ps.elapsedMs + std::max(0.f, L2 - ps.progress) * 9.5f;
        if (minPosF > (float)(bestExact + 92.0)) return std::clamp(k / 2, 10, tailLen - 10);
        bool nearGrzF = false;
        for (float gd : grazeDists) if (std::fabs(ps.progress - gd) < 9.5f) { nearGrzF = true; break; }
        bool realScr = (ps.resultCrashCount > prevPsCr) && (ps.chargerGrazes == prevPsGr) && !nearGrzF && (ps.prevSpeedKmh - ps.cachedDisplaySpeedKmh > 13.5f);
        if (ps.hardCrashes > hc0 || realScr || ((healT0 + k > 200) && ps.cachedDisplaySpeedKmh < 170.f)) return std::clamp(k, 10, tailLen - 10);
        if (ps.chargerActive && (size_t)ps.chargerGrazes < grazeDists.size() && ps.progress > grazeDists[ps.chargerGrazes] + 14.0f)
          return std::clamp(k - 96, 10, tailLen - 10);
      }
      return 0;
    };
    int initFoc = traceTailFoc(baseTail);
    int initElFoc[24] = { 0 };
    CUDA_CHECK(cudaMemcpy(dElites + (size_t)nEl * MAX_BRIDGE_TICKS, sl0.data(), MAX_BRIDGE_TICKS * sizeof(TickSlot), cudaMemcpyHostToDevice));
    initElFoc[nEl] = initFoc;
    elFoc[nEl++] = initFoc;
    // ALWAYS seed seam-compressed, pre-crash-compressed, pre-chicane-compressed AND pre-graze steer-nudge slices!
    {
      int cutSeam = std::clamp(82, 10, std::max(11, (initFoc > 0 ? initFoc - 12 : tailLen / 3)));
      int cutPre  = std::clamp((initFoc > 0 ? initFoc - 52 : (tailLen * 2) / 3), 12, std::max(13, tailLen - 28));
      int cutChic = (tailLen > 520) ? std::clamp(tailLen - 270, 20, tailLen - 35) : cutPre;
      for (int cg = 1; cg <= 3 && nEl < 11; ++cg) {
        for (int cut : { cutSeam, cutPre, cutChic }) {
          if (nEl >= 11 || tailLen <= cut + cg + 6) continue;
          if (cut == cutChic && cutChic == cutPre) continue;
          TickVec ct = compressSlice(baseTail, cut, cg);
          ct.resize(tailLen);
          int cf = traceTailFoc(ct);
          auto slC = vecToSlots(ct, tailLen);
          CUDA_CHECK(cudaMemcpy(dElites + (size_t)nEl * MAX_BRIDGE_TICKS, slC.data(), MAX_BRIDGE_TICKS * sizeof(TickSlot), cudaMemcpyHostToDevice));
          initElFoc[nEl] = cf;
          elFoc[nEl++] = cf;
          if (cutSeam == cutPre && cutChic == cutPre) break;
        }
      }
      // Pre-graze / pre-corner state-restoring left/right 6-tick nudge seeds (immediately bridges 5..40cm Charger-graze misses on Gen 0!):
      if (initFoc > 40) {
        for (int backOff : { 32, 64, 96 }) {
          int p0 = std::clamp(initFoc - backOff, 8, std::max(9, tailLen - 20));
          for (uint8_t dirAct : { (uint8_t)0, (uint8_t)1 }) {
            if (nEl >= 19 || p0 + 8 >= tailLen) continue;
            TickVec nt = baseTail;
            bool hadKey = false;
            for (int u = 0; u <= p0 + 6; ++u)
              for (auto e : nt[u]) if (e.action == dirAct) hadKey = (e.down != 0);
            nt[p0].push_back({ dirAct, 1 });
            if (!hadKey) nt[p0 + 6].push_back({ dirAct, 0 });
            int nf = traceTailFoc(nt);
            auto slN = vecToSlots(nt, tailLen);
            CUDA_CHECK(cudaMemcpy(dElites + (size_t)nEl * MAX_BRIDGE_TICKS, slN.data(), MAX_BRIDGE_TICKS * sizeof(TickSlot), cudaMemcpyHostToDevice));
            initElFoc[nEl] = nf;
            elFoc[nEl++] = nf;
          }
        }
      }
    }
    const int initElCnt = nEl;

    bool landed = false;
    int landedAtHg = -1;
    float bestCrEver = -1e9f;
    int stagGens = 0;
    float tabuCeil = 1e18f;
    sim1636_cuda::KartState ksStart{};
    std::memcpy(&ksStart, &sCk[healT0], sizeof(ksStart));
    CUDA_CHECK(cudaMemcpy(dKs0Buf, &ksStart, sizeof(ksStart), cudaMemcpyHostToDevice));

    for (int hg = 0; hg < healGens; ++hg) {
      for (int i = 0; i < B; ++i) {
        if (i < nEl && i < 3) {
          hMeta[i] = { i, i, 0, 0 };
        } else {
          int pa = i % nEl;
          int pb = (int)(hostNext() % (uint64_t)nEl);
          int foc = elFoc[pa];
          uint32_t fl = 16u;
          if ((i % 8) == 0) fl |= 4u; // allow EX (action 8) co-evolution!
          if (foc > 0) {
            // Causal Crash Repair + 50% upstream phase-sync compression & boost timing shift!
            if ((i & 3) == 1) fl |= 1u;
            else if ((i & 1) == 1) fl |= 1u | 2u;
            hMeta[i] = { pa, pa, foc, fl };
          } else {
            if ((i & 1) == 0) fl |= 32u; // 50% gentle PWM polish
            else if ((i & 3) == 1) fl |= 1u;
            else fl |= 1u | 2u;
            if (nEl > 2 && (i % 5 == 0)) fl |= 8u;
            hMeta[i] = { pa, pb, 0, fl };
          }
        }
      }
      CUDA_CHECK(cudaMemcpy(dMeta, hMeta.data(), (size_t)B * sizeof(CandMeta), cudaMemcpyHostToDevice));
      kernel_mutate_bridge<<<B, 128>>>(B, tailLen, hostNext(), dKs0Buf, dMeta, dElites, dCands);
      kernel_sim_tail_finish<<<(B + 127) / 128, 128>>>(B, healT0, tailLen, L2, (float)(bestExact + 92.0), (int)champ.size(), -1.75f, dChampProg, (int)grazeDists.size(), dGrazeBuf, th, dTunBuf, dTris, dCO, dCC, dFT, dRt, dKs0Buf, dCands, dTailScores);
      CUDA_CHECK(cudaDeviceSynchronize());
      CUDA_CHECK(cudaMemcpy(hTailScores.data(), dTailScores, (size_t)B * sizeof(TailScore), cudaMemcpyDeviceToHost));

      struct TF { double ex; int idx; };
      struct TC { float prog; int idx; int relT; };
      std::vector<TF> fins;
      std::vector<TC> crs;
      int bestNew = -1;
      double bestNewEx = bestExact;
      for (int i = 0; i < B; ++i) {
        if (hTailScores[i].finishMs > 0 && hTailScores[i].crashRelTick == 999999) {
          // Reject +140ms..+600ms missed-Nitro zombie finishers so they NEVER squat in immortal slots 0..7!
          if (hTailScores[i].exactFinishMs > bestExact + 115.0) {
            crs.push_back({ hTailScores[i].crashProgress - 3500.0f, i, std::max(10, tailLen / 2) });
            continue;
          }
          fins.push_back({ hTailScores[i].exactFinishMs, i });
          if (hTailScores[i].exactFinishMs < bestNewEx - 1e-4) {
            bestNewEx = hTailScores[i].exactFinishMs;
            bestNew = i;
          }
        } else {
          int rT = (hTailScores[i].crashRelTick < 999999) ? hTailScores[i].crashRelTick : 0;
          crs.push_back({ hTailScores[i].crashProgress, i, rT });
        }
      }
      std::sort(fins.begin(), fins.end(), [](const TF& a, const TF& b) { return a.ex < b.ex; });
      std::sort(crs.begin(), crs.end(), [](const TC& a, const TC& b) { return a.prog > b.prog; });

      if (bestNew >= 0) {
        CUDA_CHECK(cudaMemcpy(hWinBuf.data(), dCands + (size_t)bestNew * MAX_BRIDGE_TICKS,
                              tailLen * sizeof(TickSlot), cudaMemcpyDeviceToHost));
        TickVec candFull(spliced.begin(), spliced.begin() + healT0);
        candFull.reserve(healT0 + tailLen);
        KartState ts = sCk[healT0];
        int pn = 0, pd = 0;
        for (int k = 0; k < tailLen; ++k) {
          uint8_t eAct[28], eDn[28];
          int nE = transduceTick(
            healT0 + k, ts.forwardSource, ts.dualActiveSpeedLocked, ts.activeDrift, ts.driftDecay,
            ts.physicsState, ts.stateRemainingMs, ts.dualBoosterState,
            ts.speedSlots[0], ts.speedSlots[1], ts.driftLifecycleB50, ts.committedGauge, ts.pendingGauge, ts.cachedDisplaySpeedKmh,
            ts.instantGauge, ts.instantAccelerationActive,
            sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
            hWinBuf[k], pn, pd, eAct, eDn);
          std::vector<EdgeEvent> tk(nE);
          for (int j = 0; j < nE; ++j) tk[j] = { eAct[j], eDn[j] };
          sim.stepTick(ts, tk.data(), (int)tk.size());
          candFull.push_back(std::move(tk));
          if (ts.hardCrashes > 0 || ts.finished) break;
        }
        KartState vs = initS;
        const double sfZHost = (double)sim.track.route[0].z;
        float prevZ = vs.pos.z;
        bool ok2 = true;
        for (size_t t = 0; t < candFull.size(); ++t) {
          sim.stepTick(vs, candFull[t].data(), (int)candFull[t].size());
          if (vs.hardCrashes > 0) { ok2 = false; break; }
          if (vs.finished) {
            candFull.resize(t + 1);
            double dz = std::max(1e-4, (double)prevZ - (double)vs.pos.z);
            double overZ = std::max(0.0, sfZHost - (double)vs.pos.z);
            double cpuEx = (double)vs.finishMs - (overZ / dz) * 8.0;
            if (ok2 && cpuEx < bestExact - 1e-4) {
              double gainMs = bestExact - cpuEx;
              bestExact = cpuEx;
              champ = std::move(candFull);
              rebuildTrace();
              saveJson(outPath, champ, bestExact, vs.finishMs);
              publishGlobalBest();
              std::printf("  🏆🔥 [GPU %d %s TAIL-HEAL hg=%d SP %d g=%+d] NEW 0-ULP RECORD (-%.3fms)! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u ticks=%zu -> %s\n",
                gpuId, tag, hg, sp, gTicks, gainMs, vs.finishMs, vs.lap1Ms, vs.finishMs - vs.lap1Ms, bestExact, vs.resultCrashCount, champ.size(), outPath.c_str());
              std::fflush(stdout);
              landed = true;
              if (landedAtHg < 0) landedAtHg = hg;
            }
            break;
          }
          prevZ = vs.pos.z;
        }
      }

      std::vector<int32_t> sI, dS;
      int nS = 0;
      int maxFinKeep = (!fins.empty() && fins[0].ex > bestExact + 250.0) ? 8 : 32;
      double lastFinEx = -1e18;
      for (size_t k = 0; k < fins.size() && nS < maxFinKeep; ++k) {
        double minExStep = (nS == 0) ? 0.0 : ((nS < 18) ? 1e-4 : 1.5e-2);
        if (nS > 0 && std::fabs(fins[k].ex - lastFinEx) < minExStep) continue;
        lastFinEx = fins[k].ex;
        sI.push_back(fins[k].idx); dS.push_back(nS); elFoc[nS] = 0; nS++;
      }
      // Never ban the closest Charger-graze frontier with tabuCeil (tabuCeil -2.2m banned minDistM < 0.63m to Charger walls!);
      // Dual-scale stratified crash buckets (0.06m fine frontier + 2.60m wide exploration) preserve both frontier & diversity!
      (void)bestCrEver; (void)stagGens;
      tabuCeil = 1e18f;
      // Dual-Scale Stratified Crash Buckets in slots [nS..63] (frontier ALWAYS in slot 0 so dead 4900m seeds never squat in 0..7!):
      float lastTailCrProg = -1e9f;
      for (size_t k = 0; k < crs.size() && nS < 64; ++k) {
        if (nS < maxFinKeep + 24 && crs[k].prog > tabuCeil) continue;
        float minStep = (nS < maxFinKeep + 18) ? 0.06f : 2.60f;
        if (lastTailCrProg > -1e8f && std::fabs(crs[k].prog - lastTailCrProg) < minStep) continue;
        lastTailCrProg = crs[k].prog;
        sI.push_back(crs[k].idx); dS.push_back(nS);
        elFoc[nS] = (crs[k].relT == 0) ? 0 : std::clamp(crs[k].relT, 10, tailLen - 10);
        nS++;
      }
      if (nS == 0 && !crs.empty()) {
        sI.push_back(crs[0].idx); dS.push_back(0);
        elFoc[0] = (crs[0].relT == 0) ? 0 : std::clamp(crs[0].relT, 10, tailLen - 10);
        nS = 1;
      }
      if (!sI.empty()) {
        nEl = nS;
        int nG = (int)sI.size();
        CUDA_CHECK(cudaMemcpy(dSrcIdx, sI.data(), nG * 4, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMemcpy(dDstSlot, dS.data(), nG * 4, cudaMemcpyHostToDevice));
        kernel_gather_bridge<<<nG, 128>>>(nG, tailLen, dSrcIdx, dDstSlot, dCands, dElites);
        CUDA_CHECK(cudaDeviceSynchronize());
      }
      if (hg % 80 == 0 || hg == healGens - 1) {
        std::printf("     [G%d %s END-HEAL hg=%3d] fins=%zu best=%.4fms bestCr=%.1fm\n",
          gpuId, tag, hg, fins.size(), fins.empty() ? 99999.0 : fins[0].ex, crs.empty() ? 0.f : crs[0].prog);
        std::fflush(stdout);
      }
      if (landed && hg >= landedAtHg + 40) break; // polish 40 extra gens after landing, then re-anchor!
    }
    return landed;
  };

  auto matchStateToChampProgress = [&](const KartState& st, int centerT, int rad) -> int {
    int cm = std::clamp(centerT, 20, (int)champ.size() - 25);
    float bD2 = 1e30f;
    int mLo = std::max(20, centerT - rad);
    int mHi = std::min((int)champ.size() - 25, centerT + rad);
    for (int m = mLo; m <= mHi; ++m) {
      if (ckpts[m].lap != st.lap) continue;
      float dx = st.pos.x - ckpts[m].pos.x;
      float dy = st.pos.y - ckpts[m].pos.y;
      float dz = st.pos.z - ckpts[m].pos.z;
      // Weight longitudinal station alignment (along ckpts[m].forward) 3x over lateral apex offset so inside-apex lines never jump backwards!
      float dLong = dx * ckpts[m].forward.x + dy * ckpts[m].forward.y + dz * ckpts[m].forward.z;
      float d2 = (dx * dx + dy * dy + dz * dz) + 2.0f * dLong * dLong;
      if (d2 < bD2) { bD2 = d2; cm = m; }
    }
    return cm;
  };

  // True Receding-Horizon GPU MPC Relay (430-tick lookahead, ~205-tick commit, carryTail warm-start, exact carryEndRefT, non-decaying lead)!
  auto runMpcRelay = [&](const TickVec& initPref, const KartState& initMidS, int initRefT, float initLeadMs, const char* tag, int spId, TickVec initCarry = {}, int initCarryEndRefT = -1) -> bool {
    if (initLeadMs < 1.1f) return false;
    TickVec mpcPref = initPref;
    KartState mpcS  = initMidS;
    int mpcRefT     = std::clamp(initRefT, 30, (int)champ.size() - 40);
    float curLeadMs = initLeadMs;
    int subGainStreak = 0;
    TickVec carryTail = std::move(initCarry);
    int carryEndRefT = initCarryEndRefT;
    int skippedRefFrom = -1;
    bool mpcAlive   = true;
    bool landedAny  = false;
    // Snapshot peak clean sub-40cm checkpoint so later hop erosion NEVER discards a +4ms / 1cm goldmine (like T=9054~c[9055])!
    TickVec peakPref = mpcPref;
    TickVec peakCarry = carryTail;
    int peakCarryEndRefT = carryEndRefT;
    KartState peakS  = mpcS;
    int peakRefT     = mpcRefT;
    float peakLeadMs = (initCarry.empty()) ? curLeadMs : 0.f;

    for (int hop = 0; hop < 64 && mpcAlive && !landedAny; ++hop) {
      if ((int)champ.size() - mpcRefT <= 660) break; // hop all the way past Graze #6 (10409), EX #4 (10472) & Nitro #30 (10584), then hand off to wide-open 660-tick Endgame!

      // Short-Horizon ~190-tick ChainLock MPC step (Gen-0 Seed 0 survives with df > 10,000 & <0.3m lateral drift across every single corner!):
      int tgtRefT = pickCleanAnchorNear(ckpts, std::min((int)champ.size() - 55, mpcRefT + 190), 68);
      int Ld = tgtRefT - mpcRefT;
      int L0_cum = tgtRefT - (int)mpcPref.size();
      int bankedTicks = std::max(0, mpcRefT - (int)mpcPref.size());
      if (Ld < 85 || Ld > 680 || L0_cum < 75 || L0_cum > 740) { mpcAlive = false; break; }

      int padEndT = std::min((int)champ.size(), tgtRefT + 14);
      TickVec baseDamp(champ.begin() + mpcRefT, champ.begin() + padEndT);
      if (!baseDamp.empty()) {
        auto rec0 = reconcileStates(mpcS, ckpts[mpcRefT]);
        if (skippedRefFrom >= 0 && skippedRefFrom < mpcRefT) {
          bool resc5 = false, resc8 = false;
          for (int st = skippedRefFrom; st < mpcRefT && st < (int)champ.size(); ++st) {
            for (auto e : champ[st]) {
              if (e.action == 5 && e.down != 0) resc5 = true;
              if (e.action == 8 && e.down != 0) resc8 = true;
            }
          }
          if (resc5) { rec0.push_back({ 5, 1 }); rec0.push_back({ 5, 0 }); }
          if (resc8) { rec0.push_back({ 8, 1 }); rec0.push_back({ 8, 0 }); }
        }
        skippedRefFrom = -1;
        rec0.insert(rec0.end(), baseDamp[0].begin(), baseDamp[0].end());
        baseDamp[0] = std::move(rec0);
      }
      int dWin = std::max((int)baseDamp.size(), std::max(Ld, L0_cum) + 14);
      int dElCnt = 0;
      int dFoc[32] = { 0 };

      int dReqG = std::max(0, (int)ckpts[tgtRefT].chargerGrazes - (int)mpcS.chargerGrazes);
      int dRawW = std::max(dReqG, (int)ckpts[tgtRefT].resultCrashCount - (int)ckpts[mpcRefT].resultCrashCount) + 4 * dReqG + 4;
      int dWallMask = dRawW | (dReqG << 16);

      // Build primary reference tape primarySeed (prefer carryTail warm-start so unfrozen bridge exits stay intact!)
      TickVec primarySeed = baseDamp;
      if (!carryTail.empty()) {
        TickVec warm = carryTail;
        KartState ws = mpcS;
        bool warmClean = true;
        for (size_t k = 0; k < warm.size(); ++k) {
          sim.stepTick(ws, warm[k].data(), (int)warm[k].size());
          if (ws.hardCrashes > 0) { warm.resize(k); warmClean = false; break; }
        }
        // Preserve exact carryEndRefT when warm finishes cleanly so +lead never skips champ[carryEndRefT] Nitro/Dual edges!
        int refAfter = (warmClean && carryEndRefT > mpcRefT && carryEndRefT < (int)champ.size())
                         ? carryEndRefT
                         : matchStateToChampProgress(ws, mpcRefT + (int)warm.size(), 38);
        for (int t = refAfter; t < padEndT && (int)warm.size() < dWin; ++t) {
          std::vector<EdgeEvent> tk = (t == refAfter) ? reconcileStates(ws, ckpts[refAfter]) : std::vector<EdgeEvent>{};
          tk.insert(tk.end(), champ[t].begin(), champ[t].end());
          warm.push_back(std::move(tk));
        }
        primarySeed = std::move(warm);
      }

      // Helper to pre-trace any MPC seed on CPU (0.04ms!) so Gen 0 knows each seed's exact causal crash tick!
      auto traceMpcFoc = [&](const TickVec& tv) -> int {
        KartState ps = mpcS;
        int32_t hc0 = ps.hardCrashes;
        int32_t cg0 = ps.chargerGrazes;
        uint32_t cr0 = ps.resultCrashCount;
        int tgtMaxG = std::min((int)grazeDists.size(), (int)ckpts[tgtRefT].chargerGrazes);
        int pnS = 0, pdS = 0;
        int kLim = std::min((int)tv.size(), L0_cum + 2);
        for (int k = 0; k < kLim; ++k) {
          TickSlot sl{}; sl.cnt = (uint8_t)std::min((int)tv[k].size(), MAX_EV_PER_TICK);
          for (int j = 0; j < sl.cnt; ++j) sl.ev[j] = { tv[k][j].action, tv[k][j].down };
          uint8_t eA[28], eD[28];
          int nE = transduceTick((int)mpcPref.size() + k, ps.forwardSource, ps.dualActiveSpeedLocked, ps.activeDrift, ps.driftDecay,
            ps.physicsState, ps.stateRemainingMs, ps.dualBoosterState, ps.speedSlots[0], ps.speedSlots[1],
            ps.driftLifecycleB50, ps.committedGauge, ps.pendingGauge, ps.cachedDisplaySpeedKmh,
            ps.instantGauge, ps.instantAccelerationActive,
            sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
            sl, pnS, pdS, eA, eD);
          std::vector<EdgeEvent> tk(nE); for (int j = 0; j < nE; ++j) tk[j] = { eA[j], eD[j] };
          uint32_t prevMpcCr = ps.resultCrashCount;
          int32_t  prevMpcGr = ps.chargerGrazes;
          sim.stepTick(ps, tk.data(), (int)tk.size());
          int nw = (int)(ps.resultCrashCount - cr0);
          bool nearGrzM = false;
          for (float gd : grazeDists) if (std::fabs(ps.progress - gd) < 9.5f) { nearGrzM = true; break; }
          bool realScr = (ps.resultCrashCount > prevMpcCr) && (ps.chargerGrazes == prevMpcGr) && !nearGrzM && (ps.prevSpeedKmh - ps.cachedDisplaySpeedKmh > 12.5f);
          if (ps.hardCrashes > hc0 || realScr || nw > dRawW || (((int)mpcPref.size() + k > 170) && ps.cachedDisplaySpeedKmh < 145.f)) {
            return std::clamp(k, 8, std::max(10, Ld - 8));
          }
          if (ps.chargerActive && ps.chargerGrazes >= 0 && ps.chargerGrazes < tgtMaxG &&
              ps.progress > grazeDists[ps.chargerGrazes] + 14.0f) {
            return std::clamp(k - 22, 8, std::max(10, Ld - 8));
          }
        }
        return 0;
      };
      int seed1Foc = traceMpcFoc(primarySeed);
      int initSeedFoc[10] = { 0 };

      // Seed 0 + Seam-Phase-Synced Seeds (cg = 1..3 at carryTail seam & pre-crash, ALWAYS seeded even when seed1Foc > 0!):
      TickVec s1 = primarySeed;
      s1.resize(dWin);
      auto slD1 = vecToSlots(s1, dWin);
      CUDA_CHECK(cudaMemcpy(dElites + (size_t)dElCnt * MAX_BRIDGE_TICKS, slD1.data(), MAX_BRIDGE_TICKS * sizeof(TickSlot), cudaMemcpyHostToDevice));
      initSeedFoc[dElCnt] = seed1Foc;
      dFoc[dElCnt++] = seed1Foc;

      {
        int cutSeam = std::clamp((int)carryTail.size() + 3, 8, std::max(9, (seed1Foc > 0 ? seed1Foc - 10 : Ld / 3)));
        int cutPre  = std::clamp((seed1Foc > 0 ? seed1Foc - 48 : Ld / 2), 10, std::max(11, Ld - 14));
        for (int cg = 1; cg <= 3 && dElCnt < 6; ++cg) {
          for (int cut : { cutSeam, cutPre }) {
            if (dElCnt >= 6 || dWin <= cut + cg + 6) continue;
            TickVec cs = compressSlice(s1, cut, cg);
            cs.resize(dWin);
            int cf = traceMpcFoc(cs);
            auto slC = vecToSlots(cs, dWin);
            CUDA_CHECK(cudaMemcpy(dElites + (size_t)dElCnt * MAX_BRIDGE_TICKS, slC.data(), MAX_BRIDGE_TICKS * sizeof(TickSlot), cudaMemcpyHostToDevice));
            initSeedFoc[dElCnt] = cf;
            dFoc[dElCnt++] = cf;
            if (cutSeam == cutPre) break;
          }
        }
        if (!carryTail.empty() && dElCnt < 7) {
          TickVec bd = baseDamp; bd.resize(dWin);
          int bf = traceMpcFoc(bd);
          auto slB = vecToSlots(bd, dWin);
          CUDA_CHECK(cudaMemcpy(dElites + (size_t)dElCnt * MAX_BRIDGE_TICKS, slB.data(), MAX_BRIDGE_TICKS * sizeof(TickSlot), cudaMemcpyHostToDevice));
          initSeedFoc[dElCnt] = bf;
          dFoc[dElCnt++] = bf;
        }
      }
      const int initSeedCnt = dElCnt;

      sim1636_cuda::KartState ksD0{}, ksDTgt{};
      std::memcpy(&ksD0,   &mpcS,          sizeof(ksD0));
      std::memcpy(&ksDTgt, &ckpts[tgtRefT], sizeof(ksDTgt));
      CUDA_CHECK(cudaMemcpy(dKs0Buf,   &ksD0,   sizeof(ksD0),   cudaMemcpyHostToDevice));
      CUDA_CHECK(cudaMemcpy(dKsTgtBuf, &ksDTgt, sizeof(ksDTgt), cudaMemcpyHostToDevice));

      uint32_t reqTicksU = (uint32_t)std::clamp(bankedTicks, 0, 16);
      uint32_t reqHalfMs = (uint32_t)std::clamp((int)std::round((curLeadMs + 1.5f) * 2.0f), 4, 240);
      int dampGens = (dReqG > 0 || seed1Foc > 0) ? 150 : 120;
      int bestWinIdx = -1, bestWinEndK = Ld - 1, lastBestDcRelT = -1;
      float bestWinLoss = 1e9f, bestWinPe = 999.f, bestWinGainMs = -999.f, lastBestDcProg = 0.f;
      size_t lastDfCnt = (seed1Foc == 0) ? 1 : 0;

      for (int dg = 0; dg < dampGens && !landedAny; ++dg) {
        if (dg == dampGens - 1 && lastDfCnt == 0 && dampGens < 140) dampGens = 140;
        uint32_t gBits0 = (1u << 24) | (reqHalfMs << 8) | (reqTicksU << 16);
        for (int i = 0; i < B; ++i) {
          if (i < dElCnt && i < 4) hMeta[i] = { i, i, 0, gBits0 };
          else {
            int pa = i % dElCnt, pb = (int)(hostNext() % (uint64_t)dElCnt);
            int foc = dFoc[pa];
            uint32_t fl = gBits0 | 16u;
            if ((i % 8) == 0) fl |= 4u; // allow EX (action 8) co-evolution!
            if (foc > 0) {
              if ((i & 3) == 2) fl |= 1u;
              else if ((i & 3) == 3) fl |= 1u | 2u;
              hMeta[i] = { pa, pa, foc, fl };
            } else {
              if ((i & 1) == 0) fl |= 32u;
              else if ((i & 3) == 1) fl |= 1u;
              else fl |= 1u | 2u;
              if (dElCnt > 2 && (i % 6 == 0)) fl |= 8u;
              hMeta[i] = { pa, pb, 0, fl };
            }
          }
        }
        CUDA_CHECK(cudaMemcpy(dMeta, hMeta.data(), (size_t)B * sizeof(CandMeta), cudaMemcpyHostToDevice));
        kernel_mutate_bridge<<<B, 128>>>(B, dWin, hostNext(), dKs0Buf, dMeta, dElites, dCands);
        kernel_sim_bridge<<<(B + 127) / 128, 128>>>(B, (int)mpcPref.size(), L0_cum, dWallMask, (int)grazeDists.size(), dGrazeBuf, dMeta, th, dTunBuf, dTris, dCO, dCC, dFT, dRt, dKs0Buf, dKsTgtBuf, dCands, dScores);
        CUDA_CHECK(cudaDeviceSynchronize());
        CUDA_CHECK(cudaMemcpy(hScores.data(), dScores, (size_t)B * sizeof(BridgeScore), cudaMemcpyDeviceToHost));

        struct DL { float loss; int idx; int endK; float pe; float gainMs; };
        struct DC { float prog; int idx; int relT; };
        std::vector<DL> df; std::vector<DC> dc;
        for (int i = 0; i < B; ++i) {
          if (hScores[i].crashRelTick == 999999 && hScores[i].lockLoss < 5e7f)
            df.push_back({ hScores[i].lockLoss, i, hScores[i].bestEndK, hScores[i].posErrM, hScores[i].trueGainMs });
          else dc.push_back({ hScores[i].crashProgress, i, hScores[i].crashRelTick });
        }
        std::sort(df.begin(), df.end(), [](const DL& a, const DL& b) { return a.loss < b.loss; });
        std::sort(dc.begin(), dc.end(), [](const DC& a, const DC& b) { return a.prog > b.prog; });
        lastDfCnt = df.size();
        if (!dc.empty()) { lastBestDcProg = dc[0].prog; lastBestDcRelT = dc[0].relT; }
        if (!df.empty() && (dg == dampGens - 1 || df[0].loss < bestWinLoss)) {
          bestWinLoss   = df[0].loss;
          bestWinIdx    = df[0].idx;
          bestWinEndK   = df[0].endK;
          bestWinPe     = df[0].pe;
          bestWinGainMs = df[0].gainMs;
        }

        std::vector<int32_t> sI, dS; int nS = 0;
        if (df.empty()) {
          // Keep initial uncorrupted + seam-phase-synced seeds IMMORTAL until df > 0!
          for (int u = 0; u < initSeedCnt; ++u)
            dFoc[u] = (initSeedFoc[u] > 0) ? initSeedFoc[u] : std::clamp(Ld / 2, 10, std::max(12, Ld - 10));
          nS = initSeedCnt;
        }
        float lastDfLoss = -1e18f;
        for (size_t k = 0; k < df.size() && nS < 22; ++k) {
          float minLossStep = (nS == 0) ? 0.f : ((nS < 14) ? 2e-3f : 0.25f);
          if (nS > 0 && std::fabs(df[k].loss - lastDfLoss) < minLossStep) continue;
          lastDfLoss = df[k].loss;
          sI.push_back(df[k].idx); dS.push_back(nS); dFoc[nS] = 0; nS++;
        }
        float lastDcProg = -1e9f;
        for (size_t k = 0; k < dc.size() && nS < 32; ++k) {
          float minStep = (nS < 17) ? 0.05f : 2.40f;
          if (lastDcProg > -1e8f && std::fabs(dc[k].prog - lastDcProg) < minStep) continue;
          lastDcProg = dc[k].prog;
          sI.push_back(dc[k].idx); dS.push_back(nS); dFoc[nS] = std::clamp(dc[k].relT, 8, std::max(10, Ld - 8)); nS++;
        }
        if (!sI.empty()) {
          dElCnt = nS;
          int nG = (int)sI.size();
          CUDA_CHECK(cudaMemcpy(dSrcIdx, sI.data(), nG * 4, cudaMemcpyHostToDevice));
          CUDA_CHECK(cudaMemcpy(dDstSlot, dS.data(), nG * 4, cudaMemcpyHostToDevice));
          kernel_gather_bridge<<<nG, 128>>>(nG, dWin, dSrcIdx, dDstSlot, dCands, dElites);
          CUDA_CHECK(cudaDeviceSynchronize());
        }
      }

      bool allowWideCornerSetup = ((bestWinPe <= 0.85f && bestWinGainMs >= -5.20f) || (bestWinPe <= 1.55f && bestWinGainMs >= -2.50f)) && subGainStreak == 0;
      float maxHopPe = (bestWinGainMs >= 2.0f) ? 3.25f : 2.65f;
      if (bestWinIdx < 0 || bestWinPe > maxHopPe || (bestWinGainMs < 0.45f && !allowWideCornerSetup)) {
        std::printf("     ↳ [GPU %d %s MPC#%d] stalled at T=%zu~c[%d]->c[%d] (df=%zu pe=%.2fm endGain=%+.2fms seedFoc=%d dc=%.1fm@%d tgt=%.1fm)\n",
          gpuId, tag, hop, mpcPref.size(), mpcRefT, tgtRefT, lastDfCnt, bestWinPe, bestWinGainMs, seed1Foc, lastBestDcProg, lastBestDcRelT, ckpts[tgtRefT].progress);
        std::fflush(stdout);
        mpcAlive = false;
        break;
      }
      subGainStreak = (bestWinGainMs < 0.45f) ? (subGainStreak + 1) : 0;

      CUDA_CHECK(cudaMemcpy(hWinBuf.data(), dCands + (size_t)bestWinIdx * MAX_BRIDGE_TICKS,
                            (bestWinEndK + 1) * sizeof(TickSlot), cudaMemcpyDeviceToHost));

      TickVec bakedWin;
      bakedWin.reserve(bestWinEndK + 1);
      KartState endWinS = mpcS;
      KartState commitS = mpcS;
      int commitLen = std::clamp((bestWinEndK + 1) / 2, 65, 165);
      if (commitLen > bestWinEndK) commitLen = bestWinEndK + 1;
      int pnW = 0, pdW = 0;
      bool okW = true;
      for (int k = 0; k <= bestWinEndK; ++k) {
        uint8_t eA[28], eD[28];
        int nE = transduceTick((int)mpcPref.size() + k, endWinS.forwardSource, endWinS.dualActiveSpeedLocked, endWinS.activeDrift, endWinS.driftDecay,
          endWinS.physicsState, endWinS.stateRemainingMs, endWinS.dualBoosterState, endWinS.speedSlots[0], endWinS.speedSlots[1],
          endWinS.driftLifecycleB50, endWinS.committedGauge, endWinS.pendingGauge, endWinS.cachedDisplaySpeedKmh,
          endWinS.instantGauge, endWinS.instantAccelerationActive,
          sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
          hWinBuf[k], pnW, pdW, eA, eD);
        std::vector<EdgeEvent> tk(nE);
        for (int j = 0; j < nE; ++j) tk[j] = { eA[j], eD[j] };
        sim.stepTick(endWinS, tk.data(), (int)tk.size());
        bakedWin.push_back(std::move(tk));
        if (k + 1 == commitLen) commitS = endWinS;
        if (endWinS.hardCrashes > 0) { okW = false; break; }
      }
      if (!okW) { mpcAlive = false; break; }

      // Instant 0.3ms Full-Race Splice Check at tgtRefT!
      for (int dt2 = -3; dt2 <= 3 && !landedAny; ++dt2) {
        int jT2 = std::clamp(tgtRefT + dt2, tgtRefT - 3, (int)champ.size() - 5);
        const KartState& jCk2 = ckpts[jT2];
        float dx2 = endWinS.pos.x - jCk2.pos.x, dy2 = endWinS.pos.y - jCk2.pos.y, dz2 = endWinS.pos.z - jCk2.pos.z;
        if (dx2 * dx2 + dy2 * dy2 + dz2 * dz2 > 1.8f) continue;
        TickVec cf2 = mpcPref;
        cf2.insert(cf2.end(), bakedWin.begin(), bakedWin.end());
        KartState ts2 = endWinS;
        int pna = 0, pda = 0;
        for (size_t t = (size_t)jT2; t < champ.size() + 20; ++t) {
          std::vector<EdgeEvent> rv = (t == (size_t)jT2) ? reconcileStates(endWinS, ckpts[jT2]) : std::vector<EdgeEvent>{};
          if (t < champ.size()) rv.insert(rv.end(), champ[t].begin(), champ[t].end());
          TickSlot sl{}; sl.cnt = (uint8_t)std::min((int)rv.size(), MAX_EV_PER_TICK);
          for (int j = 0; j < sl.cnt; ++j) sl.ev[j] = { rv[j].action, rv[j].down };
          uint8_t eA[28], eD[28];
          int nE = transduceTick((int)cf2.size(), ts2.forwardSource, ts2.dualActiveSpeedLocked, ts2.activeDrift, ts2.driftDecay,
            ts2.physicsState, ts2.stateRemainingMs, ts2.dualBoosterState, ts2.speedSlots[0], ts2.speedSlots[1],
            ts2.driftLifecycleB50, ts2.committedGauge, ts2.pendingGauge, ts2.cachedDisplaySpeedKmh,
            ts2.instantGauge, ts2.instantAccelerationActive,
            sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
            sl, pna, pda, eA, eD);
          std::vector<EdgeEvent> tk(nE); for (int j = 0; j < nE; ++j) tk[j] = { eA[j], eD[j] };
          sim.stepTick(ts2, tk.data(), (int)tk.size());
          cf2.push_back(std::move(tk));
          if (ts2.hardCrashes > 0 || ts2.finished) break;
        }
        if (ts2.finished && ts2.hardCrashes == 0) {
          int fM = 0, l1M = 0; uint32_t cr = 0;
          double cpuEx = evalFullTicksExact(cf2, fM, l1M, cr);
          if (cpuEx < bestExact - 1e-4) {
            KartState vs = initS;
            for (size_t t = 0; t < cf2.size(); ++t) { sim.stepTick(vs, cf2[t].data(), (int)cf2[t].size()); if (vs.finished) { cf2.resize(t + 1); break; } }
            double gMs = bestExact - cpuEx;
            bestExact = cpuEx; champ = std::move(cf2); rebuildTrace();
            saveJson(outPath, champ, bestExact, fM);
            publishGlobalBest();
            std::printf("  🏆🚀 [GPU %d %s MPC-SPLICE hop=%d SP %d] NEW 0-ULP RECORD (-%.3fms)! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u -> %s\n",
              gpuId, tag, hop, spId, gMs, fM, l1M, fM - l1M, bestExact, cr, outPath.c_str());
            std::fflush(stdout);
            landedAny = true;
          }
        }
      }
      if (landedAny) break;

      // Clean-to-Clean Advance straight onto Gold-Standard pickCleanAnchorNear tgtRefT (NEVER commit missing Nitro tanks loss>380 or unfreeze 32 ticks back into drift!):
      bool fullCleanCommit = (bestWinPe <= 0.92f && bestWinLoss <= 380.f) ||
                             (bestWinPe <= 1.25f && bestWinLoss <= 180.f && bestWinGainMs >= 2.5f) ||
                             ((int)champ.size() - tgtRefT <= 780 && bestWinLoss <= 380.f);
      if (fullCleanCommit) {
        int tailUnfreeze = 0;
        int cleanLen = std::max(80, (bestWinEndK + 1) - tailUnfreeze);
        if (cleanLen >= bestWinEndK + 1) {
          mpcPref.insert(mpcPref.end(), bakedWin.begin(), bakedWin.end());
          carryTail.clear();
          carryEndRefT = -1;
          mpcS = endWinS;
          // Bank exact integer tick(s) immediately by matching endWinS.progress to ckpts (e.g. +8.91ms @ 6375 -> mpcRefT = 6376 with 4cm 3D match!)
          int nextRefT = matchStateToChampProgress(endWinS, tgtRefT, 24);
          skippedRefFrom = (nextRefT > tgtRefT) ? tgtRefT : -1;
          mpcRefT = nextRefT;
        } else {
          KartState cleanS = mpcS;
          for (int k = 0; k < cleanLen; ++k) {
            sim.stepTick(cleanS, bakedWin[k].data(), (int)bakedWin[k].size());
            mpcPref.push_back(bakedWin[k]);
          }
          carryTail.assign(bakedWin.begin() + cleanLen, bakedWin.end());
          carryEndRefT = tgtRefT;
          mpcS = cleanS;
          mpcRefT = matchStateToChampProgress(cleanS, std::max(30, tgtRefT - tailUnfreeze), 24);
        }
        curLeadMs = bestWinGainMs;
        if (bestWinPe <= 0.40f && bestWinLoss <= 180.f && curLeadMs >= 1.25f && curLeadMs >= peakLeadMs - 0.15f) {
          peakPref = mpcPref;
          peakCarry = carryTail;
          peakCarryEndRefT = carryEndRefT;
          peakS = mpcS;
          peakRefT = mpcRefT;
          peakLeadMs = curLeadMs;
        }
      } else {
        for (int k = 0; k < commitLen; ++k) mpcPref.push_back(bakedWin[k]);
        carryTail.assign(bakedWin.begin() + commitLen, bakedWin.end());
        carryEndRefT = tgtRefT;
        mpcS = commitS;
        mpcRefT = matchStateToChampProgress(mpcS, mpcRefT + commitLen, 34);
        float vProg = std::max(18.f, (ckpts[std::min((int)champ.size(), mpcRefT + 1)].progress - ckpts[mpcRefT].progress) / 0.008f);
        float stationLeadMs = (float)(mpcRefT - (int)mpcPref.size()) * 8.0f + ((mpcS.progress - ckpts[mpcRefT].progress) / vProg) * 1000.0f;
        // Preserve late-apex mid-corner slingshot (where mid-corner stationLeadMs is temporarily negative while carryTail exits at +6.00ms!):
        curLeadMs = (bestWinGainMs >= 1.50f && bestWinPe <= 1.85f)
                      ? std::max(stationLeadMs, 0.80f * bestWinGainMs)
                      : stationLeadMs;
      }
      std::printf("     🚀 [GPU %d %s MPC#%2d%s] T=%5zu~c[%5d] lead=%+.2fms winEndGain=%+.2fms endPe=%.2fm loss=%.1f df=%zu\n",
        gpuId, tag, hop, fullCleanCommit ? "*" : "", mpcPref.size(), mpcRefT, curLeadMs, bestWinGainMs, bestWinPe, bestWinLoss, lastDfCnt);
      std::fflush(stdout);
      // Golden Sub-16cm Low-Loss Checkpoint Probe: immediately test 280-gen END-HEAL on ultra-clean locks (like T=9054~c[9055] pe=0.00m loss=6.0!) BEFORE risking later hops!
      if (!landedAny && fullCleanCommit && carryTail.empty() && bestWinPe <= 0.16f && bestWinLoss <= 45.0f &&
          curLeadMs >= 1.80f && (int)champ.size() - mpcRefT <= 2080 && (int)champ.size() - mpcRefT > 660) {
        TickVec probeSpl = mpcPref;
        for (int t = mpcRefT; t < (int)champ.size(); ++t) {
          std::vector<EdgeEvent> tk = (t == mpcRefT) ? reconcileStates(mpcS, ckpts[mpcRefT]) : std::vector<EdgeEvent>{};
          tk.insert(tk.end(), champ[t].begin(), champ[t].end());
          probeSpl.push_back(std::move(tk));
        }
        int probeFreeze = std::max(20, (int)mpcPref.size() - 64);
        std::printf("  💎🚀 [GPU %d %s GOLDEN-PROBE hop=%d lead=%+.2fms pe=%.2fm loss=%.1f T=%zu~c[%d]] Probing %d ticks to FINISH...\n",
          gpuId, tag, hop, curLeadMs, bestWinPe, bestWinLoss, mpcPref.size(), mpcRefT, (int)probeSpl.size() - probeFreeze);
        std::fflush(stdout);
        if (healSplicedTailOnGPU(probeSpl, probeFreeze, 280, tag, spId, mpcRefT - (int)mpcPref.size())) {
          landedAny = true;
          break;
        }
      }
      if (curLeadMs < -3.80f || (curLeadMs < 0.25f && subGainStreak >= 3)) { mpcAlive = false; break; }
    }

    // Restore peak clean checkpoint if later hops eroded lead by > 0.8ms!
    if (!landedAny && peakLeadMs >= 1.25f && curLeadMs < peakLeadMs - 0.80f) {
      mpcPref = std::move(peakPref);
      carryTail = std::move(peakCarry);
      carryEndRefT = peakCarryEndRefT;
      mpcS = peakS;
      mpcRefT = peakRefT;
      curLeadMs = peakLeadMs;
    }

    // Stage B: Endgame HBM3 Tail-Healer straight through the 3D Finish Gate (active up to 10,680 ticks <= MAX_BRIDGE_TICKS when curLeadMs >= 0.9ms!)
    if (!landedAny && curLeadMs >= 0.90f && (int)champ.size() - mpcRefT <= 10680) {
      TickVec endSpliced = mpcPref;
      KartState ws = mpcS;
      bool carryOk = true;
      for (size_t k = 0; k < carryTail.size(); ++k) {
        sim.stepTick(ws, carryTail[k].data(), (int)carryTail[k].size());
        if (ws.hardCrashes > 0) { carryOk = false; break; }
        endSpliced.push_back(carryTail[k]);
      }
      int refTail = (carryOk && !carryTail.empty() && carryEndRefT > mpcRefT && carryEndRefT < (int)champ.size())
                      ? carryEndRefT
                      : matchStateToChampProgress(ws, mpcRefT + (int)(endSpliced.size() - mpcPref.size()), 34);
      for (int t = refTail; t < (int)champ.size(); ++t) {
        std::vector<EdgeEvent> tk = (t == refTail) ? reconcileStates(ws, ckpts[refTail]) : std::vector<EdgeEvent>{};
        tk.insert(tk.end(), champ[t].begin(), champ[t].end());
        endSpliced.push_back(std::move(tk));
      }
      int fM0 = 0, l1M0 = 0; uint32_t cr0 = 0;
      double ex0 = evalFullTicksExact(endSpliced, fM0, l1M0, cr0);
      if (ex0 < bestExact - 1e-4) {
        KartState vs = initS;
        for (size_t t = 0; t < endSpliced.size(); ++t) { sim.stepTick(vs, endSpliced[t].data(), (int)endSpliced[t].size()); if (vs.finished) { endSpliced.resize(t + 1); break; } }
        double gMs = bestExact - ex0;
        bestExact = ex0; champ = std::move(endSpliced); rebuildTrace();
        saveJson(outPath, champ, bestExact, fM0);
        publishGlobalBest();
        std::printf("  🏆🚀 [GPU %d %s MPC-DIRECT-FINISH SP %d] NEW 0-ULP RECORD (-%.3fms)! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u -> %s\n",
          gpuId, tag, spId, gMs, fM0, l1M0, fM0 - l1M0, bestExact, cr0, outPath.c_str());
        std::fflush(stdout);
        landedAny = true;
      } else {
        if (curLeadMs >= 1.85f && (int)mpcPref.size() >= 8500) {
          std::string snapP = "/workspace/mpc_snap_" + std::to_string((int)getpid()) + "_" + std::to_string(mpcRefT) + ".bin";
          saveBin(snapP, mpcPref);
        }
        int freezeAt = std::max(20, (int)mpcPref.size() - 80);
        int endTailTicks = (int)endSpliced.size() - freezeAt;
        int endHealGens = (endTailTicks <= 2600) ? ((curLeadMs >= 4.0f) ? 760 : 520) : ((curLeadMs >= 3.2f) ? 640 : 380);
        std::printf("  🔧🚀 [GPU %d %s MPC-END-HEAL SP %d lead=%+.2fms T=%zu~c[%d]] Healing final %d ticks to FINISH...\n",
          gpuId, tag, spId, curLeadMs, mpcPref.size(), mpcRefT, endTailTicks);
        std::fflush(stdout);
        if (healSplicedTailOnGPU(endSpliced, freezeAt, endHealGens, tag, spId, mpcRefT - (int)mpcPref.size())) {
          landedAny = true;
        } else if (curLeadMs >= 1.85f && endTailTicks <= 2400) {
          int freezeWide = std::max(20, (int)mpcPref.size() - 260);
          if (healSplicedTailOnGPU(endSpliced, freezeWide, 460, tag, spId, mpcRefT - (int)mpcPref.size())) {
            landedAny = true;
          }
        }
      }
    }
    return landedAny;
  };

  // Optional Cross-Family & Arbitrary-Length Super-Prefix / Tail Donor (supports 820-tick pref_873c1, 5610-tick pref_854d1, and full-race tail donors like cuda_v65!)
  TickVec optDonor;
  std::vector<KartState> optDonorCk;
  if (!donorPath.empty()) {
    TickVec donor = loadBin(donorPath);
    if (donor.size() >= 200) {
      std::vector<KartState> dCk(donor.size() + 1);
      KartState ds = initS;
      bool donorClean = true;
      for (size_t t = 0; t < donor.size(); ++t) {
        dCk[t] = ds;
        sim.stepTick(ds, donor[t].data(), (int)donor[t].size());
        if (ds.hardCrashes > 0) { donorClean = false; break; }
      }
      dCk[donor.size()] = ds;
      if (donorClean) {
        optDonor = donor;
        optDonorCk = dCk;
      }
      if (donorClean && mode != "snap_direct_endgame") {
        std::vector<int> anchorList;
        bool donorLanded = false;
        if (donor.size() < champ.size() - 40) {
          anchorList.push_back((int)donor.size());
          if (donor.size() > 240) anchorList.push_back((int)donor.size() - 16);
          if (donor.size() > 280) anchorList.push_back((int)donor.size() - 48);
          if (donor.size() > 600) anchorList.push_back((int)donor.size() - 96);
        } else {
          for (int ab : { 2098, 3800, 2545, 4884 }) anchorList.push_back(ab);
        }
        for (size_t ai = 0; ai < anchorList.size(); ++ai) {
          int anchorBase = anchorList[ai];
          syncGlobalBest();
          int dT = (ai == 0 && donor.size() < champ.size() - 40 && !dCk[anchorBase].activeDrift)
                     ? anchorBase
                     : pickCleanAnchorNear(dCk, std::min(anchorBase, (int)donor.size() - 1), 35);
          if (dT <= 40 || dT > (int)donor.size() || dCk[dT].hardCrashes > 0) continue;
          int cT = matchStateToChampProgress(dCk[dT], dT, 28);
          const KartState& rCk = ckpts[cT];
          float dxD = dCk[dT].pos.x - rCk.pos.x, dyD = dCk[dT].pos.y - rCk.pos.y, dzD = dCk[dT].pos.z - rCk.pos.z;
          float errD = std::sqrt(dxD * dxD + dyD * dyD + dzD * dzD);
          float dLongD = dxD * rCk.forward.x + dyD * rCk.forward.y + dzD * rCk.forward.z;
          float vFwdD = std::max(18.f, rCk.vel.x * rCk.forward.x + rCk.vel.y * rCk.forward.y + rCk.vel.z * rCk.forward.z);
          float dLeadMs = (float)(cT - dT) * 8.0f + (dLongD / vFwdD) * 1000.0f;
          std::printf("  🧬 [GPU %d DONOR-PREFIX anchor=%d~c[%d]] lead=%+.2fms err3D=%.3fm\n", gpuId, dT, cT, dLeadMs, errD);
          std::fflush(stdout);
          if (dLeadMs >= 1.1f && errD <= 1.85f) {
            TickVec dPref(donor.begin(), donor.begin() + dT);
            if (runMpcRelay(dPref, dCk[dT], cT, dLeadMs, "SUPER-PREFIX-RELAY", anchorBase)) {
              donorLanded = true;
              break;
            }
          }
        }
        if (!donorLanded && donor.size() >= 5450 && donor.size() <= 5660) {
          for (int rawCut : { (int)donor.size() - 14, std::min((int)donor.size(), 5548), (int)donor.size() }) {
            if (rawCut <= 200 || rawCut > (int)donor.size()) continue;
            syncGlobalBest();
            int cMatch = matchStateToChampProgress(dCk[rawCut], rawCut, 24);
            TickVec spl(donor.begin(), donor.begin() + rawCut);
            for (int t = cMatch; t < (int)champ.size(); ++t) {
              std::vector<EdgeEvent> tk = (t == cMatch) ? reconcileStates(dCk[rawCut], ckpts[cMatch]) : std::vector<EdgeEvent>{};
              tk.insert(tk.end(), champ[t].begin(), champ[t].end());
              spl.push_back(std::move(tk));
            }
            std::printf("  ⚡🧬 [GPU %d SUPER-PREFIX-DIRECT cut=%d~c[%d]] Direct 880-gen HBM3 evolution to FINISH...\n", gpuId, rawCut, cMatch);
            std::fflush(stdout);
            if (healSplicedTailOnGPU(spl, std::max(20, rawCut - 48), 880, "SUPER-PREFIX-DIRECT", rawCut, cMatch - rawCut)) break;
          }
        }
      }
    }
  }

  for (int pass = 0; pass < 3; ++pass) {
    for (size_t ji = 0; ji < jobs.size(); ++ji) {
      syncGlobalBest();
      int t0 = pickCleanAnchorNear(ckpts, jobs[ji].t0, (jobs[ji].t0 < 60) ? 5 : 65);

      // Direct Full-Horizon Endgame Solver (4 Protected Species + v52 Progressive Stage-Relay Snapshot Super-Prefix Endgame!)
      if (jobs[ji].tTarget >= (int)champ.size() - 5) {
        const bool useSnapPref = (mode == "snap_direct_endgame" && !optDonor.empty() && optDonor.size() < champ.size() - 40);
        if (useSnapPref) {
          t0 = std::clamp((int)optDonor.size() + jobs[ji].t0, 40, (int)optDonor.size());
        }
        TickVec curPref = useSnapPref
                            ? TickVec(optDonor.begin(), optDonor.begin() + t0)
                            : TickVec(champ.begin(), champ.begin() + t0);
        KartState curStart = useSnapPref ? optDonorCk[t0] : ckpts[t0];
        const int maxRelayStages = useSnapPref ? 5 : 1;

        for (int relayHop = 0; relayHop < maxRelayStages; ++relayHop) {
        t0 = (int)curPref.size();
        const KartState& startState = curStart;
        const int rawMatch = useSnapPref ? matchStateToChampProgress(startState, t0, 20) : t0;
        const int cMatchEnd = useSnapPref
                                ? ((relayHop == 0 && startState.progress >= ckpts[std::min(t0, (int)ckpts.size() - 1)].progress - 0.50f)
                                     ? std::max(t0, rawMatch)
                                     : rawMatch)
                                : t0;
        int tailLen = std::min(MAX_BRIDGE_TICKS - 8, (int)champ.size() - cMatchEnd + 160);
        if (t0 < 20 || tailLen < 60 || tailLen >= MAX_BRIDGE_TICKS - 10) break;

        auto buildSeamTail = [&](int cm) -> TickVec {
          int cmClamped = std::clamp(cm, 40, (int)champ.size() - 16);
          TickVec bt;
          bt.reserve((int)champ.size() - cmClamped + 16);
          for (int ct = cmClamped; ct < (int)champ.size(); ++ct) {
            std::vector<EdgeEvent> tk = (ct == cmClamped) ? reconcileStates(startState, ckpts[cmClamped]) : std::vector<EdgeEvent>{};
            tk.insert(tk.end(), champ[ct].begin(), champ[ct].end());
            bt.push_back(std::move(tk));
          }
          bt.resize(tailLen);
          return bt;
        };

        TickVec baseTail;
        if (!useSnapPref) {
          baseTail.assign(champ.begin() + t0, champ.end());
          baseTail.resize(tailLen);
        } else {
          baseTail = buildSeamTail(cMatchEnd);
        }
        int eCnt[N_SP] = { 0, 0, 0, 0 };
        int eFoc[N_SP][SP_CAP];
        std::memset(eFoc, 0, sizeof(eFoc));
        auto traceEndFoc = [&](const TickVec& tv) -> int {
          KartState ps = startState;
          int32_t hc0 = ps.hardCrashes;
          int pn = 0, pd = 0;
          int lim = std::min((int)tv.size(), tailLen);
          for (int k = 0; k < lim; ++k) {
            TickSlot sl{}; sl.cnt = (uint8_t)std::min((int)tv[k].size(), MAX_EV_PER_TICK);
            for (int j = 0; j < sl.cnt; ++j) sl.ev[j] = { tv[k][j].action, tv[k][j].down };
            uint8_t eA[28], eD[28];
            int nE = transduceTick(t0 + k, ps.forwardSource, ps.dualActiveSpeedLocked, ps.activeDrift, ps.driftDecay,
              ps.physicsState, ps.stateRemainingMs, ps.dualBoosterState, ps.speedSlots[0], ps.speedSlots[1],
              ps.driftLifecycleB50, ps.committedGauge, ps.pendingGauge, ps.cachedDisplaySpeedKmh,
              ps.instantGauge, ps.instantAccelerationActive,
              sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
              sl, pn, pd, eA, eD);
            std::vector<EdgeEvent> tk(nE); for (int j = 0; j < nE; ++j) tk[j] = { eA[j], eD[j] };
            sim.stepTick(ps, tk.data(), (int)tk.size());
            if (ps.hardCrashes > hc0) return std::clamp(k, 10, tailLen - 10);
            if (ps.chargerActive && (size_t)ps.chargerGrazes < grazeDists.size() && ps.progress > grazeDists[ps.chargerGrazes] + 14.0f)
              return std::clamp(k - 96, 10, tailLen - 10);
            if (ps.finished) return 0;
          }
          return 0;
        };
        auto pushEndSp = [&](int sp, const TickVec& tv, int fallbackFoc) {
          if (sp < 0 || sp >= N_SP || eCnt[sp] >= SP_CAP) return;
          auto sl = vecToSlots(tv, tailLen);
          int slot = sp * SP_CAP + eCnt[sp];
          CUDA_CHECK(cudaMemcpy(dElites + (size_t)slot * MAX_BRIDGE_TICKS,
                                sl.data(), MAX_BRIDGE_TICKS * sizeof(TickSlot), cudaMemcpyHostToDevice));
          int tf = (!useSnapPref && sp == 0) ? 0 : traceEndFoc(tv);
          eFoc[sp][eCnt[sp]] = (tf > 0) ? tf : ((fallbackFoc > 0 && sp > 0) ? 0 : 0);
          eCnt[sp]++;
        };
        // Species 0: exact spatial seam (cm = cMatchEnd) + pre-crash micro-steer nudges!
        pushEndSp(0, baseTail, 0);
        if (useSnapPref) {
          // Species 1 & 2: cm = cMatchEnd + 1 (-8ms = 11,273 ticks = 1:30.184 directly baked in at the seam with ZERO boost-spacing distortion!)
          // Species 3:     cm = cMatchEnd + 2 (-16ms = 11,272 ticks = 1:30.176 directly baked in at the seam!)
          TickVec btPlus1 = buildSeamTail(cMatchEnd + 1);
          TickVec btPlus2 = buildSeamTail(cMatchEnd + 2);
          pushEndSp(1, btPlus1, 0);
          pushEndSp(2, btPlus1, 0);
          pushEndSp(3, btPlus2, 0);

          auto seedSteerNudges = [&](int dstSp, const TickVec& refBt, int dur) {
            int foc = traceEndFoc(refBt);
            if (foc <= 14) return;
            for (int back : { 12, 26, 48, 78, 112, 152 }) {
              int p0 = std::clamp(foc - back, 3, std::max(4, tailLen - dur - 4));
              for (uint8_t dirA : { (uint8_t)0, (uint8_t)1 }) {
                if (p0 + dur + 2 >= tailLen) continue;
                TickVec nt = refBt;
                bool hadK = false;
                for (int u = 0; u <= p0 + dur; ++u)
                  for (auto e : nt[u]) if (e.action == dirA) hadK = (e.down != 0);
                nt[p0].push_back({ dirA, 1 });
                if (!hadK) nt[p0 + dur].push_back({ dirA, 0 });
                pushEndSp(dstSp, nt, 0);
              }
            }
          };
          seedSteerNudges(0, baseTail, 4);
          seedSteerNudges(0, baseTail, 8);
          seedSteerNudges(1, btPlus1,  4);
          seedSteerNudges(1, btPlus1,  9);
          seedSteerNudges(2, btPlus1, 15);
          seedSteerNudges(3, btPlus2,  6);
          seedSteerNudges(3, btPlus2, 12);

          // Also seed Jump-2 Early-Drop on btPlus1 in Species 2 when entering final 1,000 ticks!
          if (cMatchEnd + 1 <= 10845) {
            int cm1 = cMatchEnd + 1;
            for (int dropT : { 10852, 10872, 10892 }) {
              if (dropT <= cm1 + 6 || dropT + 20 >= cm1 + tailLen) continue;
              for (int dur : { 10, 18 }) {
                TickVec mod = btPlus1;
                for (int tt = dropT - cm1; tt <= dropT - cm1 + dur && tt < tailLen; tt += 2) {
                  std::vector<EdgeEvent> cl;
                  for (auto e : mod[tt]) if (e.action != 0 && e.action != 1) cl.push_back(e);
                  cl.push_back({ 0, 0 }); cl.push_back({ 1, 1 });
                  mod[tt] = std::move(cl);
                }
                pushEndSp(2, mod, 0);
              }
            }
          }
          for (int cg = 1; cg <= 2; ++cg) {
            for (int c = 0; c < 6; ++c) {
              int cut = 18 + (c * std::max(1, tailLen - 72)) / 6;
              if (tailLen <= cut + cg + 8) continue;
              TickVec cw = compressSlice((cg == 1) ? baseTail : btPlus1, cut, 1);
              cw.resize(tailLen);
              pushEndSp((cg == 1) ? 1 : 3, cw, 0);
            }
          }
        }

        if (!useSnapPref) {
        // v46 External Full-Race Donor Tail Leak Recovery (e.g. --donor cuda_v65_ticks.bin across 995a's [9032..11274] -5.14ms leak!)
        if (!optDonor.empty() && optDonor.size() >= 11200 && t0 >= 8400 && t0 < (int)champ.size() - 60) {
          for (int rel0 : { 0, 18, 48, 96 }) {
            int cRef = t0 + rel0;
            if (cRef >= (int)champ.size() - 40) continue;
            // Match exact track progress in optDonorCk
            int dMatch = std::clamp(cRef, 8000, (int)optDonor.size() - 20);
            float bPD = 1e9f;
            for (int u = std::max(8000, cRef - 10); u <= std::min((int)optDonor.size() - 10, cRef + 10); ++u) {
              float pd = std::fabs(optDonorCk[u].progress - ckpts[cRef].progress);
              if (pd < bPD) { bPD = pd; dMatch = u; }
            }
            for (int dSft : { -1, 0, 1 }) {
              int don0 = dMatch + dSft;
              if (don0 < 8000 || don0 >= (int)optDonor.size() - 20) continue;
              int subLen = std::min((int)champ.size() - cRef, (int)optDonor.size() - don0);
              TickVec sdHyb = transplantSteerDriftSegment(baseTail, t0, rel0, subLen, optDonor, ckpts, optDonorCk, don0);
              sdHyb.resize(tailLen);
              pushEndSp(1, sdHyb, 0);
              for (int cg : { 1, 2 }) {
                if (tailLen > rel0 + 48 + cg) {
                  TickVec cw = compressSlice(sdHyb, std::clamp(rel0 + 48, 10, tailLen - 24), cg);
                  cw.resize(tailLen);
                  pushEndSp((cg == 1) ? 2 : 3, cw, 0);
                }
              }
            }
          }
        }

        // v46 Lap-2 -> Lap-1 Jump-2 / Pre-Chicane Decoupled {0,1,4} Direct Endgame ([10775..11045] -> [5202..5472], -33.74ms asymmetry!)
        if (t0 >= 4700 && t0 <= 5235 && (int)champ.size() >= 11100) {
          for (int l1A : { std::max(t0 + 6, 5195), std::max(t0 + 6, 5212), std::max(t0 + 6, 5232) }) {
            int rel0 = l1A - t0;
            for (int subL : { 215, 245, 275 }) {
              for (int dOff : { 5571, 5573, 5575 }) {
                int don0 = l1A + dOff;
                if (don0 + subL >= (int)champ.size() - 15) continue;
                TickVec sdHyb = transplantSteerDriftSegment(baseTail, t0, rel0, subL, champ, ckpts, ckpts, don0);
                pushEndSp(1, sdHyb, 0);
                for (int cg : { 1, 2, 3 }) {
                  TickVec cw = compressSlice(sdHyb, std::clamp(rel0 + subL - 18, 15, tailLen - 30), cg);
                  cw.resize(tailLen);
                  pushEndSp((cg == 1) ? 1 : ((cg == 2) ? 2 : 3), cw, 0);
                }
              }
            }
          }
        }

        int sbOrig = -1, nitEnd = -1, nit30 = -1;
        for (int gt = std::max(t0 + 2, 10565); gt < std::min((int)champ.size(), 10605); ++gt) {
          bool h2 = false, h5 = false;
          for (auto e : champ[gt]) { if (e.action == 2) h2 = true; if (e.action == 5 && e.down == 1) h5 = true; }
          if (h2 && h5) { nit30 = gt; break; }
        }
        for (int gt = std::max(t0 + 2, 10965); gt < std::min((int)champ.size(), 10995); ++gt) {
          for (auto e : champ[gt]) if (e.action == 2 && e.down == 1) { sbOrig = gt; break; }
          if (sbOrig > 0) break;
        }
        for (int gt = std::max(t0 + 4, 11090); gt < std::min((int)champ.size(), 11125); ++gt) {
          bool h2 = false, h5 = false;
          for (auto e : champ[gt]) { if (e.action == 2) h2 = true; if (e.action == 5) h5 = true; }
          if (h2 && h5) { nitEnd = gt; break; }
        }
        // NEW v34 + v46 Discovery: Lap-1 -> Lap-2 ASYM-4 Hairpin-to-BigC Decoupled {0,1,4} + Coupled Donor ([4336..4558] -> [9910..10133], -8.54ms!)
        if (t0 >= 9450 && t0 <= 9940 && (int)champ.size() > 10350) {
          for (int l2A : { std::max(t0 + 4, 9902), std::max(t0 + 4, 9912), std::max(t0 + 4, 9936) }) {
            int rel0 = l2A - t0;
            for (int subL : { 180, 218, 248 }) {
              for (int dOff : { -5574, -5573, -5572 }) {
                int don0 = l2A + dOff;
                if (don0 < 4200 || l2A + subL >= (int)champ.size() - 60) continue;
                TickVec sdHyb = transplantSteerDriftSegment(baseTail, t0, rel0, subL, champ, ckpts, ckpts, don0);
                sdHyb.resize(tailLen);
                pushEndSp(1, sdHyb, 0);
                for (int cg : { 1, 2 }) {
                  TickVec cw = compressSlice(sdHyb, std::clamp(rel0 + subL - 12, 12, tailLen - 25), cg);
                  cw.resize(tailLen);
                  pushEndSp((cg == 1) ? 2 : 3, cw, 0);
                }
              }
            }
          }
          for (int l2A : { std::max(t0 + 4, 9908), std::max(t0 + 4, 9914) }) {
            int l1A = l2A - 5574;
            if (l1A < 4200 || l2A >= (int)champ.size() - 250) continue;
            for (int l1B : { 4544, 4558 }) {
              int l2B = l1B + 5575; // -1 full 8ms tick baked in!
              if (l1B <= l1A + 30 || l2B >= (int)champ.size() - 80) continue;
              TickVec hyb(champ.begin() + t0, champ.begin() + l2A);
              for (int u = l1A; u < l1B; ++u) {
                std::vector<EdgeEvent> tk = (u == l1A) ? reconcileStates(ckpts[l2A], ckpts[l1A]) : std::vector<EdgeEvent>{};
                tk.insert(tk.end(), champ[u].begin(), champ[u].end());
                hyb.push_back(std::move(tk));
              }
              for (int u = l2B; u < (int)champ.size(); ++u) {
                std::vector<EdgeEvent> tk = (u == l2B) ? reconcileStates(ckpts[l1B], ckpts[l2B]) : std::vector<EdgeEvent>{};
                tk.insert(tk.end(), champ[u].begin(), champ[u].end());
                hyb.push_back(std::move(tk));
              }
              hyb.resize(tailLen);
              pushEndSp(2, hyb, 0);
            }
          }
        }
        // NEW v34 Discovery: Lap-1 -> Lap-2 ASYM-3 Bridge-Entry + Graze #4 Donor ([2505..2983] -> [8078..8557], -8.24ms!)
        if (t0 >= 7980 && t0 <= 8120 && (int)champ.size() > 10350) {
          for (int l2A : { std::max(t0 + 4, 8078), std::max(t0 + 4, 8095), std::max(t0 + 4, 8117) }) {
            int l1A = l2A - 5573;
            if (l1A < 2400 || l2A >= (int)champ.size() - 500) continue;
            for (int l1B : { 2965, 2983, 3005 }) {
              int l2B = l1B + 5574; // -1 full 8ms tick baked in!
              if (l1B <= l1A + 60 || l2B >= (int)champ.size() - 200) continue;
              TickVec hyb(champ.begin() + t0, champ.begin() + l2A);
              for (int u = l1A; u < l1B; ++u) {
                std::vector<EdgeEvent> tk = (u == l1A) ? reconcileStates(ckpts[l2A], ckpts[l1A]) : std::vector<EdgeEvent>{};
                tk.insert(tk.end(), champ[u].begin(), champ[u].end());
                hyb.push_back(std::move(tk));
              }
              for (int u = l2B; u < (int)champ.size(); ++u) {
                std::vector<EdgeEvent> tk = (u == l2B) ? reconcileStates(ckpts[l1B], ckpts[l2B]) : std::vector<EdgeEvent>{};
                tk.insert(tk.end(), champ[u].begin(), champ[u].end());
                hyb.push_back(std::move(tk));
              }
              hyb.resize(tailLen);
              pushEndSp(1, hyb, 0);
              // Compound ASYM-3 + ASYM-4 (-16ms = 2 full ticks baked in!) in Species 3!
              if (l1B == 2983 && 9910 - t0 > 600 && 10133 < (int)champ.size() - 80) {
                TickVec comp(champ.begin() + t0, champ.begin() + l2A);
                for (int u = l1A; u < l1B; ++u) {
                  std::vector<EdgeEvent> tk = (u == l1A) ? reconcileStates(ckpts[l2A], ckpts[l1A]) : std::vector<EdgeEvent>{};
                  tk.insert(tk.end(), champ[u].begin(), champ[u].end());
                  comp.push_back(std::move(tk));
                }
                for (int u = l2B; u < 9910; ++u) {
                  std::vector<EdgeEvent> tk = (u == l2B) ? reconcileStates(ckpts[l1B], ckpts[l2B]) : std::vector<EdgeEvent>{};
                  tk.insert(tk.end(), champ[u].begin(), champ[u].end());
                  comp.push_back(std::move(tk));
                }
                for (int u = 4336; u < 4558; ++u) {
                  std::vector<EdgeEvent> tk = (u == 4336) ? reconcileStates(ckpts[9910], ckpts[4336]) : std::vector<EdgeEvent>{};
                  tk.insert(tk.end(), champ[u].begin(), champ[u].end());
                  comp.push_back(std::move(tk));
                }
                for (int u = 10133; u < (int)champ.size(); ++u) {
                  std::vector<EdgeEvent> tk = (u == 10133) ? reconcileStates(ckpts[4558], ckpts[10133]) : std::vector<EdgeEvent>{};
                  tk.insert(tk.end(), champ[u].begin(), champ[u].end());
                  comp.push_back(std::move(tk));
                }
                comp.resize(tailLen);
                pushEndSp(3, comp, 0);
              }
            }
          }
        }
        // NEW v34 Discovery: Shift Nitro #30 (t=10584) +2..+8 ticks & SB (t=10980) -6..0 ticks to eliminate 10972..10979 64ms ps=0 coasting gap!
        if (nit30 > t0 + 3 && sbOrig > nit30 + 300) {
          for (int dN30 : { 2, 4, 6, 8 }) {
            for (int dSB : { -6, -4, -2, 0 }) {
              if (dN30 - dSB < 4) continue; // ensure >= 32ms of the 64ms unboosted gap is closed!
              for (int compG : { 0, 1, 2 }) {
                if (compG == 0 && dN30 == 0 && dSB == 0) continue;
                TickVec mod = baseTail;
                int r30 = nit30 - t0;
                if (r30 + dN30 < tailLen - 20) {
                  std::vector<EdgeEvent> k30, m30;
                  for (auto e : mod[r30]) { if (e.action == 2 || e.action == 5) m30.push_back(e); else k30.push_back(e); }
                  mod[r30] = k30;
                  mod[r30 + dN30].insert(mod[r30 + dN30].begin(), m30.begin(), m30.end());
                }
                if (dSB < 0) {
                  int rSB = sbOrig - t0;
                  std::vector<EdgeEvent> kS;
                  for (auto e : mod[rSB]) if (e.action != 2) kS.push_back(e);
                  mod[rSB] = kS;
                  mod[rSB + dSB].insert(mod[rSB + dSB].begin(), { {2,0},{2,1} });
                }
                if (compG > 0) mod = compressSlice(mod, std::clamp(sbOrig - t0 + 18, 10, tailLen - 24), compG);
                mod.resize(tailLen);
                pushEndSp((compG == 0) ? 1 : 3, mod, 0);
              }
            }
          }
        }
        // Macro New-Route Species 1 & 2 when t0 <= 10450 (Player #3 Wide-Entry/Deep-Apex Big-C + whoiszero_ Left-Platform/Early-Drop!)
        if (t0 <= 9750) {
          for (int wOff = 35; wOff <= 95; wOff += 20) {
            for (int aOff = 185; aOff <= 305; aOff += 40) {
              if (aOff + 40 >= tailLen) continue;
              TickVec mod = baseTail;
              for (int tt = wOff; tt <= wOff + 16 && tt < tailLen; tt += 2) {
                std::vector<EdgeEvent> cl;
                for (auto e : mod[tt]) if (e.action != 0 && e.action != 1) cl.push_back(e);
                cl.push_back({ 1, 0 }); cl.push_back({ 0, 1 });
                mod[tt] = std::move(cl);
              }
              for (int tt = aOff; tt <= aOff + 24 && tt < tailLen; tt += 2) {
                std::vector<EdgeEvent> cl;
                for (auto e : mod[tt]) if (e.action != 0 && e.action != 1) cl.push_back(e);
                cl.push_back({ 0, 0 }); cl.push_back({ 1, 1 });
                mod[tt] = std::move(cl);
              }
              for (int g : { 2, 4 }) {
                TickVec cw = compressSlice(mod, std::clamp(aOff + 60, 15, tailLen - 30), g);
                cw.resize(tailLen);
                pushEndSp(1, cw, std::clamp(10415 - t0, 15, tailLen - 15));
              }
            }
          }
        }
        if (t0 <= 10450) {
          // Jump-1 / Jump-2 Left-Sidewalk Pre-Aim + Early Right Drop-Off into Final Chicane!
          for (int jAim = 10540; jAim <= 10745; jAim += 65) {
            if (jAim <= t0 + 6 || jAim + 160 >= t0 + tailLen) continue;
            for (int dropT : { 10845, 10870, 10895 }) {
              if (dropT <= jAim + 30 || dropT + 28 >= t0 + tailLen) continue;
              TickVec mod = baseTail;
              for (int tt = jAim - t0; tt <= jAim - t0 + 18 && tt < tailLen; tt += 2) {
                std::vector<EdgeEvent> cl;
                for (auto e : mod[tt]) if (e.action != 0 && e.action != 1) cl.push_back(e);
                cl.push_back({ 1, 0 }); cl.push_back({ 0, 1 });
                mod[tt] = std::move(cl);
              }
              for (int tt = dropT - t0; tt <= dropT - t0 + 22 && tt < tailLen; tt += 2) {
                std::vector<EdgeEvent> cl;
                for (auto e : mod[tt]) if (e.action != 0 && e.action != 1) cl.push_back(e);
                cl.push_back({ 0, 0 }); cl.push_back({ 1, 1 });
                mod[tt] = std::move(cl);
              }
              for (int g : { 1, 3 }) {
                TickVec cw = compressSlice(mod, std::clamp(dropT - t0 + 28, 12, tailLen - 25), g);
                cw.resize(tailLen);
                pushEndSp(2, cw, std::clamp(10990 - t0, 15, tailLen - 15));
              }
            }
          }
        }
        // Reclaim 6287 0ms Double-Popped Nitro #17 directly to FINISH when t0 <= 6100!
        if (t0 <= 6100 && (int)champ.size() > 6500) {
          for (int tn = 5790; tn <= 6180; tn += 26) {
            if (tn <= t0 + 6 || tn + 140 >= t0 + tailLen) continue;
            TickVec mod = baseTail;
            mod[tn - t0].insert(mod[tn - t0].begin(), { {2,0},{2,1},{5,1},{5,0} });
            mod[tn + 114 - t0].push_back({ 5, 1 }); mod[tn + 114 - t0].push_back({ 5, 0 });
            for (int g : { 2, 4 }) {
              TickVec cw = compressSlice(mod, std::clamp(tn - t0 + 95, 12, tailLen - 30), g);
              cw.resize(tailLen);
              pushEndSp((g == 2) ? 1 : 3, cw, std::clamp(6410 - t0, 15, tailLen - 15));
            }
          }
        }
        if (mode == "disarmed_endgame_polish") {
          // Pure disarmed multi-anchor -8ms/-16ms/-24ms phase-compressed & micro-surgical seeds WITHOUT falsified 10980->10972 early osd poison!
          for (int cg = 1; cg <= 3; ++cg) {
            int dstSp = cg;
            for (int c = 0; c < 14; ++c) {
              int cut = 12 + (c * std::max(1, tailLen - 64)) / 14;
              if (tailLen <= cut + cg + 10) continue;
              TickVec cw = compressSlice(baseTail, cut, cg);
              cw.resize(tailLen);
              pushEndSp(dstSp, cw, std::clamp(cut + 45, 12, tailLen - 12));
            }
          }
          pushEndSp(1, baseTail, 0);
          pushEndSp(2, baseTail, 0);
        }
        // Species 1 & 3: Close 10975..10982 64ms unboosted gap + 1..3 tick chicane compression + earlier 11106 Nitro+Dual (NEVER compG=0&&nSft=0 0ms clones!)
        if (mode != "disarmed_endgame_polish" && sbOrig > t0 + 3) {
          for (int sbT = sbOrig - 8; sbT <= sbOrig - 2; ++sbT) {
            if (sbT <= t0 + 1) continue;
            for (int compG = 1; compG <= 3; ++compG) {
              for (int nSft : { 0, -2, -4 }) {
                TickVec mod = baseTail;
                std::vector<EdgeEvent> cl;
                for (auto e : mod[sbOrig - t0]) if (e.action != 2) cl.push_back(e);
                mod[sbOrig - t0] = cl;
                mod[sbT - t0].insert(mod[sbT - t0].begin(), { {2,0},{2,1} });
                if (nSft < 0 && nitEnd > sbOrig + 20 && nitEnd - t0 + 118 < tailLen) {
                  int rN = nitEnd - t0;
                  std::vector<EdgeEvent> kN, mN;
                  for (auto e : mod[rN]) {
                    if (e.action == 2 || e.action == 5) mN.push_back(e); else kN.push_back(e);
                  }
                  mod[rN] = kN;
                  mod[rN + nSft].insert(mod[rN + nSft].begin(), mN.begin(), mN.end());
                  int rD = rN + 116;
                  if (rD + nSft > 4 && rD < tailLen) {
                    mod[rD + nSft].push_back({ 5, 1 }); mod[rD + nSft].push_back({ 5, 0 });
                  }
                }
                mod = compressSlice(mod, std::clamp(sbOrig - t0 + 22, 8, tailLen - 20), compG);
                mod.resize(tailLen);
                int dstSp = (compG == 1) ? 1 : 3;
                pushEndSp(dstSp, mod, std::clamp(11155 - t0, 12, tailLen - 12));
              }
            }
          }
        }
        // Species 2 (PURE, NO Seed 0!): True PWM Jump-2 Left-Ledge Early-Drop + 10975 Gap Closure!
        if (t0 <= 10840) {
          for (int dropT = 10848; dropT <= 10912; dropT += 8) {
            if (dropT <= t0 + 4 || dropT + 26 >= t0 + tailLen) continue;
            for (int dur : { 10, 18, 26 }) {
              bool touchesGnd = false;
              for (int gu = dropT; gu <= dropT + dur && gu < (int)ckpts.size(); ++gu)
                if (ckpts[gu].contactWorking) { touchesGnd = true; break; }
              if (!touchesGnd) continue;
              for (int strd : { 1, 2 }) {
                TickVec mod = baseTail;
                for (int tt = dropT - t0; tt <= dropT - t0 + dur && tt < tailLen; tt += strd) {
                  std::vector<EdgeEvent> cl;
                  for (auto e : mod[tt]) if (e.action != 0 && e.action != 1) cl.push_back(e);
                  cl.push_back({ 0, 0 }); cl.push_back({ 1, 1 });
                  mod[tt] = std::move(cl);
                }
                if (sbOrig > dropT + 18 && strd == 2) {
                  std::vector<EdgeEvent> cl;
                  for (auto e : mod[sbOrig - t0]) if (e.action != 2) cl.push_back(e);
                  mod[sbOrig - t0] = cl;
                  mod[sbOrig - 6 - t0].insert(mod[sbOrig - 6 - t0].begin(), { {2,0},{2,1} });
                }
                pushEndSp(2, mod, std::clamp(11120 - t0, 12, tailLen - 12));
              }
            }
          }
        }
        } // end if (!useSnapPref)
        for (int sp = 1; sp < N_SP; ++sp) {
          if (eCnt[sp] == 0) {
            TickVec cw = compressSlice(baseTail, std::clamp(24, 6, tailLen - 16), sp);
            cw.resize(tailLen);
            pushEndSp(sp, cw, std::clamp(tailLen - 130, 12, tailLen - 12));
          }
        }

        sim1636_cuda::KartState ksStart{};
        std::memcpy(&ksStart, &startState, sizeof(ksStart));
        CUDA_CHECK(cudaMemcpy(dKs0Buf, &ksStart, sizeof(ksStart), cudaMemcpyHostToDevice));
        int endGens = useSnapPref ? 520 : ((tailLen <= 680) ? 1280 : (tailLen <= 1250) ? 920 : (tailLen <= 2500) ? 600 : std::max(380, gensPerBridge * 2));
        int spQE = B / N_SP;
        auto tEnd0 = std::chrono::steady_clock::now();
        std::printf("\n--- [GPU %d | DIRECT-ENDGAME %s hop#%d | t0=%5d~c[%5d] -> FINISH (tailLen=%d, spSeeds=%d/%d/%d/%d) | curBest=%.4fms] ---\n",
          gpuId, jobs[ji].tag, relayHop, t0, cMatchEnd, tailLen, eCnt[0], eCnt[1], eCnt[2], eCnt[3], bestExact);
        std::fflush(stdout);

        const double initShieldEx = bestExact;
        for (int hg = 0; hg < endGens; ++hg) {
          for (int sp = 0; sp < N_SP; ++sp) {
            int i0 = sp * spQE, i1 = (sp == N_SP - 1) ? B : (i0 + spQE);
            int cnt = std::max(1, eCnt[sp]);
            int baseSlot = sp * SP_CAP;
            for (int i = i0; i < i1; ++i) {
              int loc = i - i0;
              if (loc < cnt && loc < 3) hMeta[i] = { baseSlot + loc, baseSlot + loc, 0, 0 };
              else {
                int pa = loc % cnt, pb = (int)(hostNext() % (uint64_t)cnt);
                int foc = (loc % 4 == 0) ? 0 : eFoc[sp][pa];
                uint32_t fl = 16u;
                if ((loc & 1) == 0 || (sp == 0 && (loc & 3) != 3)) {
                  if (eFoc[sp][pa] == 0) fl |= 32u;
                } else if ((loc & 3) == 1) fl |= 1u;
                else fl |= 1u | 2u;
                if (loc % 6 == 0) fl |= 4u; // allow EX (action 8) co-evolution with steering & drift!
                if (cnt > 2 && (loc % 5 == 0)) fl |= 8u;
                hMeta[i] = { baseSlot + pa, baseSlot + pb, foc, fl };
              }
            }
          }
          CUDA_CHECK(cudaMemcpy(dMeta, hMeta.data(), (size_t)B * sizeof(CandMeta), cudaMemcpyHostToDevice));
          const float minTailProgDelta = useSnapPref ? -1.65f : -1.85f;
          kernel_mutate_bridge<<<B, 128>>>(B, tailLen, hostNext(), dKs0Buf, dMeta, dElites, dCands);
          kernel_sim_tail_finish<<<(B + 127) / 128, 128>>>(B, t0, tailLen, L2, (float)(bestExact + 125.0), (int)champ.size(), minTailProgDelta, dChampProg, (int)grazeDists.size(), dGrazeBuf, th, dTunBuf, dTris, dCO, dCC, dFT, dRt, dKs0Buf, dCands, dTailScores);
          CUDA_CHECK(cudaDeviceSynchronize());
          CUDA_CHECK(cudaMemcpy(hTailScores.data(), dTailScores, (size_t)B * sizeof(TailScore), cudaMemcpyDeviceToHost));

          int bestNew = -1, bestNewSp = 0; double bestNewEx = bestExact;
          std::vector<int32_t> sI, dS;
          std::string eSum;
          for (int sp = 0; sp < N_SP; ++sp) {
            int i0 = sp * spQE, i1 = (sp == N_SP - 1) ? B : (i0 + spQE);
            struct TF { double ex; int idx; };
            struct TC { float prog; int idx; int relT; };
            std::vector<TF> fins; std::vector<TC> crs;
            for (int i = i0; i < i1; ++i) {
              if (hTailScores[i].finishMs > 0 && hTailScores[i].crashRelTick == 999999) {
                // Asymmetric clone shield on sp > 0 + missed-Nitro zombie filter (> bestExact + 140ms):
                if (sp > 0 && hTailScores[i].exactFinishMs >= initShieldEx - 1e-5 && hTailScores[i].exactFinishMs < initShieldEx + 0.012) continue;
                if (hTailScores[i].exactFinishMs > bestExact + 140.0) {
                  crs.push_back({ hTailScores[i].crashProgress - 3500.0f, i, std::max(10, tailLen / 2) });
                  continue;
                }
                fins.push_back({ hTailScores[i].exactFinishMs, i });
                if (hTailScores[i].exactFinishMs < bestNewEx - 1e-4) {
                  bestNewEx = hTailScores[i].exactFinishMs; bestNew = i; bestNewSp = sp;
                }
              } else {
                int rT = (hTailScores[i].crashRelTick < 999999) ? hTailScores[i].crashRelTick : 0;
                crs.push_back({ hTailScores[i].crashProgress, i, rT });
              }
            }
            std::sort(fins.begin(), fins.end(), [](const TF& a, const TF& b) { return a.ex < b.ex; });
            std::sort(crs.begin(), crs.end(), [](const TC& a, const TC& b) { return a.prog > b.prog; });
            int baseSlot = sp * SP_CAP, nS = 0;
            double lastEndEx = -1e18;
            for (size_t k = 0; k < fins.size() && nS < 20; ++k) {
              double minExStep = (nS == 0) ? 0.0 : ((nS < 12) ? 1e-4 : 1.5e-2);
              if (nS > 0 && std::fabs(fins[k].ex - lastEndEx) < minExStep) continue;
              lastEndEx = fins[k].ex;
              sI.push_back(fins[k].idx); dS.push_back(baseSlot + nS); eFoc[sp][nS] = 0; nS++;
            }
            float lastEndCrProg = -1e9f;
            for (size_t k = 0; k < crs.size() && nS < SP_CAP; ++k) {
              float minStep = (nS < 16) ? 0.05f : 2.50f;
              if (lastEndCrProg > -1e8f && std::fabs(crs[k].prog - lastEndCrProg) < minStep) continue;
              lastEndCrProg = crs[k].prog;
              sI.push_back(crs[k].idx); dS.push_back(baseSlot + nS);
              eFoc[sp][nS] = (crs[k].relT == 0) ? 0 : std::clamp(crs[k].relT, 10, tailLen - 10);
              nS++;
            }
            if (nS > 0) eCnt[sp] = nS;
            char b[96];
            if (!fins.empty()) std::snprintf(b, sizeof(b), "sp%d:%.4f(%zu)", sp, fins[0].ex, fins.size());
            else std::snprintf(b, sizeof(b), "sp%d:cr@%.1f", sp, crs.empty() ? 0.f : crs[0].prog);
            if (sp) eSum += " | ";
            eSum += b;
          }

          if (bestNew >= 0) {
            CUDA_CHECK(cudaMemcpy(hWinBuf.data(), dCands + (size_t)bestNew * MAX_BRIDGE_TICKS,
                                  tailLen * sizeof(TickSlot), cudaMemcpyDeviceToHost));
            TickVec candFull = useSnapPref
                                 ? curPref
                                 : TickVec(champ.begin(), champ.begin() + t0);
            candFull.reserve(t0 + tailLen);
            KartState ts = startState; int pn = 0, pd = 0;
            for (int k = 0; k < tailLen; ++k) {
              uint8_t eA[28], eD[28];
              int nE = transduceTick(t0 + k, ts.forwardSource, ts.dualActiveSpeedLocked, ts.activeDrift, ts.driftDecay,
                ts.physicsState, ts.stateRemainingMs, ts.dualBoosterState, ts.speedSlots[0], ts.speedSlots[1],
                ts.driftLifecycleB50, ts.committedGauge, ts.pendingGauge, ts.cachedDisplaySpeedKmh,
                ts.instantGauge, ts.instantAccelerationActive,
                sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
                hWinBuf[k], pn, pd, eA, eD);
              std::vector<EdgeEvent> tk(nE); for (int j = 0; j < nE; ++j) tk[j] = { eA[j], eD[j] };
              sim.stepTick(ts, tk.data(), (int)tk.size());
              candFull.push_back(std::move(tk));
              if (ts.hardCrashes > 0 || ts.finished) break;
            }
            int fM = 0, l1M = 0; uint32_t cr = 0;
            double cpuEx = evalFullTicksExact(candFull, fM, l1M, cr);
            if (cpuEx < bestExact - 1e-4) {
              KartState vs2 = initS;
              for (size_t t = 0; t < candFull.size(); ++t) {
                sim.stepTick(vs2, candFull[t].data(), (int)candFull[t].size());
                if (vs2.finished) { candFull.resize(t + 1); break; }
              }
              double gainMs = bestExact - cpuEx;
              bestExact = cpuEx; champ = std::move(candFull); rebuildTrace();
              saveJson(outPath, champ, bestExact, fM);
              publishGlobalBest();
              std::printf("  🏆⚡ [GPU %d %s hop#%d ENDGAME hg=%d SP %d] NEW 0-ULP RECORD (-%.3fms)! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u ticks=%zu -> %s\n",
                gpuId, jobs[ji].tag, relayHop, hg, bestNewSp, gainMs, fM, l1M, fM - l1M, bestExact, cr, champ.size(), outPath.c_str());
              std::fflush(stdout);
            }
          }
          if (!sI.empty()) {
            int nTot = (int)sI.size();
            CUDA_CHECK(cudaMemcpy(dSrcIdx, sI.data(), nTot * 4, cudaMemcpyHostToDevice));
            CUDA_CHECK(cudaMemcpy(dDstSlot, dS.data(), nTot * 4, cudaMemcpyHostToDevice));
            kernel_gather_bridge<<<nTot, 128>>>(nTot, tailLen, dSrcIdx, dDstSlot, dCands, dElites);
            CUDA_CHECK(cudaDeviceSynchronize());
          }
          if (hg % 80 == 0 || hg == endGens - 1) {
            double elS = std::chrono::duration<double>(std::chrono::steady_clock::now() - tEnd0).count();
            std::printf("  [G%d %s#%d hg=%3d %.1f/s] %s\n",
              gpuId, jobs[ji].tag, relayHop, hg, (hg + 1) / std::max(1e-3, elS), eSum.c_str());
            std::fflush(stdout);
          }
        }

        // v52 Progressive Stage-Relay Freeze & Spatial Re-Splice:
        // If useSnapPref hasn't finished < bestExact yet, extract the farthest energy-conserving, graze-complete survivor
        // across all 4 species, freeze up to its cleanest high-lead anchor (>= 120 ticks forward), re-align champ[cMatch..end]
        // with 0.0m spatial phase error, and launch the next shorter relay hop straight through the finish gate!
        if (!useSnapPref || relayHop + 1 >= maxRelayStages) break;
        auto calcBoostE = [](const KartState& s) -> float {
          int sl = (s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0);
          float be = (s.physicsState == 3 || s.physicsState == 10)
            ? ((float)s.stateRemainingMs * 1.15f + ((s.dualBoosterState == 6 || s.physicsState == 10) ? 1100.f : 0.f))
            : (s.physicsState == 2 ? std::max(0.f, s.driftLifecycleB44) * 1800.f : 0.f);
          float bar = std::min(3740.f, s.committedGauge + 0.85f * s.pendingGauge);
          return (float)sl * 3740.f + bar + be;
        };
        float bestRelayScore = -1e9f, bestRelayLead = 0.f;
        int bestRelayKA = -1, bestRelayCM = -1, bestRelaySp = -1;
        TickVec bestRelaySlice;
        KartState bestRelayState{};
        for (int sp = 0; sp < N_SP; ++sp) {
          for (int es = 0; es < std::min(6, eCnt[sp]); ++es) {
          CUDA_CHECK(cudaMemcpy(hWinBuf.data(), dElites + (size_t)(sp * SP_CAP + es) * MAX_BRIDGE_TICKS,
                                tailLen * sizeof(TickSlot), cudaMemcpyDeviceToHost));
          std::vector<KartState> stV;
          TickVec tkV;
          stV.reserve(tailLen + 1);
          tkV.reserve(tailLen);
          KartState ws = startState;
          int32_t hc0 = ws.hardCrashes;
          int pn = 0, pd = 0;
          stV.push_back(ws);
          for (int k = 0; k < tailLen; ++k) {
            uint8_t eA[28], eD[28];
            int nE = transduceTick(t0 + k, ws.forwardSource, ws.dualActiveSpeedLocked, ws.activeDrift, ws.driftDecay,
              ws.physicsState, ws.stateRemainingMs, ws.dualBoosterState, ws.speedSlots[0], ws.speedSlots[1],
              ws.driftLifecycleB50, ws.committedGauge, ws.pendingGauge, ws.cachedDisplaySpeedKmh,
              ws.instantGauge, ws.instantAccelerationActive,
              sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
              hWinBuf[k], pn, pd, eA, eD);
            std::vector<EdgeEvent> tk(nE); for (int j = 0; j < nE; ++j) tk[j] = { eA[j], eD[j] };
            uint32_t pCr = ws.resultCrashCount;
            int32_t  pGr = ws.chargerGrazes;
            sim.stepTick(ws, tk.data(), (int)tk.size());
            bool nearG = false;
            for (float gd : grazeDists) if (std::fabs(ws.progress - gd) < 9.5f) { nearG = true; break; }
            bool scr = (ws.resultCrashCount > pCr) && (ws.chargerGrazes == pGr) && !nearG && (ws.prevSpeedKmh - ws.cachedDisplaySpeedKmh > 13.5f);
            if (ws.hardCrashes > hc0 || scr || ws.cachedDisplaySpeedKmh < 170.f) break;
            if (ws.chargerActive && (size_t)ws.chargerGrazes < grazeDists.size() && ws.progress > grazeDists[ws.chargerGrazes] + 14.0f) break;
            tkV.push_back(std::move(tk));
            stV.push_back(ws);
            if (ws.finished) break;
          }
          int maxKA = std::min((int)tkV.size() - 24, tailLen - 56);
          for (int kA = maxKA; kA >= 200; kA -= 2) {
            const KartState& candS = stV[kA];
            if (candS.activeDrift) continue;
            int cM = matchStateToChampProgress(candS, t0 + kA, 28);
            if ((int)champ.size() - cM < 85) continue;
            const KartState& refS = ckpts[cM];
            if (refS.activeDrift || candS.physicsState != refS.physicsState) continue;
            if (candS.chargerGrazes < refS.chargerGrazes) continue;
            int candChg = (candS.chargerActive ? 4 : (int)candS.chargerPendingUses) + candS.chargerGrazes * 4;
            int refChg  = (refS.chargerActive  ? 4 : (int)refS.chargerPendingUses)  + refS.chargerGrazes * 4;
            if (candChg < refChg) continue;
            float dx = candS.pos.x - refS.pos.x, dy = candS.pos.y - refS.pos.y, dz = candS.pos.z - refS.pos.z;
            float dLong = dx * refS.forward.x + dy * refS.forward.y + dz * refS.forward.z;
            float dOrtho = std::sqrt(std::max(0.f, (dx*dx + dy*dy + dz*dz) - dLong * dLong));
            if (dOrtho > 1.85f) continue;
            float vFwd = std::max(18.f, refS.vel.x * refS.forward.x + refS.vel.y * refS.forward.y + refS.vel.z * refS.forward.z);
            float leadMs = (float)(cM - (t0 + kA)) * 8.0f + (dLong / vFwd) * 1000.0f;
            if (leadMs < 1.35f || leadMs > 9.80f) continue;
            float dSpd = candS.cachedDisplaySpeedKmh - refS.cachedDisplaySpeedKmh;
            if (dSpd < -4.5f) continue;
            float dBE = calcBoostE(candS) - calcBoostE(refS);
            if (dBE < -420.f) continue;
            float candEx = candS.instantGauge + (candS.instantAccelerationActive ? 1000.f : 0.f);
            float refEx  = refS.instantGauge  + (refS.instantAccelerationActive  ? 1000.f : 0.f);
            if (candEx < refEx - 120.f) continue;
            float sc = (float)kA * 0.09f + leadMs * 1.15f + 0.08f * dSpd + 0.0005f * std::min(400.f, dBE) - 0.65f * dOrtho;
            if (sc > bestRelayScore) {
              bestRelayScore = sc;
              bestRelayLead  = leadMs;
              bestRelayKA    = kA;
              bestRelayCM    = cM;
              bestRelaySp    = sp;
              bestRelayState = candS;
              bestRelaySlice.assign(tkV.begin(), tkV.begin() + kA);
            }
          }
          }
        }
        if (bestRelayKA < 200) break;
        curPref.insert(curPref.end(), bestRelaySlice.begin(), bestRelaySlice.end());
        curStart = bestRelayState;
        if (bestRelayLead >= 1.85f && (int)curPref.size() >= 9600) {
          std::string rSnap = "/workspace/mpc_snap_relay_" + std::to_string((int)getpid()) + "_" + std::to_string(bestRelayCM) + ".bin";
          saveBin(rSnap, curPref);
        }
        std::printf("  🔗🚀 [GPU %d %s RELAY-HOP #%d->#%d from SP %d] Froze +%d ticks -> T=%zu~c[%d] (lead=%+.2fms, grz=%d, rem=%d ticks)!\n",
          gpuId, jobs[ji].tag, relayHop, relayHop + 1, bestRelaySp, bestRelayKA, curPref.size(), bestRelayCM,
          bestRelayLead, curStart.chargerGrazes, (int)champ.size() - bestRelayCM);
        std::fflush(stdout);
        } // end for (relayHop)
        continue;
      }

      int tTarget = pickCleanAnchorNear(ckpts, jobs[ji].tTarget, 85);
      int L0 = tTarget - t0;
      if (L0 < 120 || L0 > MAX_BRIDGE_TICKS - 16 || tTarget >= (int)champ.size() - 25) continue;

      TickVec baseBr(champ.begin() + t0, champ.begin() + tTarget);
      int winLen = L0 + 4;
      baseBr.resize(winLen);

      int spCnt[N_SP] = { 0, 0, 0, 0 };
      int spFocus[N_SP][SP_CAP];
      std::memset(spFocus, 0, sizeof(spFocus));

      // Pure integer-tick gain tiers (sp0 ALWAYS g>=1 = -8ms, NEVER frozen g=0!):
      bool isBigReclaim = (std::strstr(jobs[ji].tag, "RECLAIM") != nullptr || std::strstr(jobs[ji].tag, "BIGC") != nullptr || std::strstr(jobs[ji].tag, "ISOMORPH") != nullptr || std::strstr(jobs[ji].tag, "DONOR") != nullptr);
      uint32_t spGMin[N_SP] = { 1u, 1u, (uint32_t)(isBigReclaim ? 3 : 2), (uint32_t)(isBigReclaim ? 5 : 3) };
      uint32_t spGMax[N_SP] = { 1u, 3u, (uint32_t)(isBigReclaim ? 6 : 4), (uint32_t)(isBigReclaim ? 9 : 7) };
      int reqGrazes = std::max(0, (int)ckpts[tTarget].chargerGrazes - (int)ckpts[t0].chargerGrazes);
      int rawWalls = std::max(0, (int)ckpts[tTarget].resultCrashCount - (int)ckpts[t0].resultCrashCount) + 4 * reqGrazes + 3;
      int allowedWallHits = rawWalls | (reqGrazes << 16);

      auto pushSpSeed = [&](int sp, const TickVec& w, int focusRelT) {
        if (sp < 0 || sp >= N_SP || spCnt[sp] >= SP_CAP) return;
        auto sl = vecToSlots(w, winLen);
        int slot = sp * SP_CAP + spCnt[sp];
        CUDA_CHECK(cudaMemcpy(dElites + (size_t)slot * MAX_BRIDGE_TICKS,
                              sl.data(), MAX_BRIDGE_TICKS * sizeof(TickSlot), cudaMemcpyHostToDevice));
        spFocus[sp][spCnt[sp]] = (focusRelT > 0) ? std::clamp(focusRelT, 8, L0 - 8) : 0;
        spCnt[sp]++;
      };

      // Species 0: Clean baseline + 1-tick cuts
      pushSpSeed(0, baseBr, 0);
      for (int c = 0; c < 10; ++c) {
        int cut = 12 + (c * std::max(1, L0 - 30)) / 10;
        TickVec cw = compressSlice(baseBr, cut, 1);
        cw.resize(winLen);
        pushSpSeed(0, cw, 0);
      }

      // First-Principles Topological & v46 Decoupled {0,1,4} Seeds per Bridge!
      // External Full-Race Donor Bridge Seed (e.g. --donor cuda_v65_ticks.bin across 995a's [8960..9760] -2.98ms Downhill 4-spray leak!)
      if (!optDonor.empty() && optDonor.size() >= 11200 && t0 >= 8400 && tTarget <= (int)champ.size() - 25) {
        int dMatch = std::clamp(t0, 8000, (int)optDonor.size() - L0 - 10);
        float bPD = 1e9f;
        for (int u = std::max(8000, t0 - 10); u <= std::min((int)optDonor.size() - L0 - 5, t0 + 10); ++u) {
          float pd = std::fabs(optDonorCk[u].progress - ckpts[t0].progress);
          if (pd < bPD) { bPD = pd; dMatch = u; }
        }
        for (int dSft : { -2, -1, 0, 1, 2 }) {
          int don0 = dMatch + dSft;
          if (don0 < 8000 || don0 + L0 >= (int)optDonor.size() - 5) continue;
          TickVec sdHyb = transplantSteerDriftSegment(baseBr, t0, 0, L0 - 8, optDonor, ckpts, optDonorCk, don0);
          for (int g = 1; g <= 3; ++g) {
            TickVec cw = compressSlice(sdHyb, std::clamp(L0 / 2, 14, L0 - 20), g);
            cw.resize(winLen);
            pushSpSeed(g, cw, 0);
          }
        }
      }
      if (t0 <= 720 && tTarget >= 980 && tTarget <= 1620) {
        // v46 Decoupled {0,1,4} Lap-2 -> Lap-1 [300..600m] Steering+Drift Transplant (-24.09ms asymmetry, retains Lap-1 {2,5,8} boosts!)
        if (champ.size() >= 7000 && t0 >= 480 && t0 <= 720) {
          int l2OffA = 5580;
          for (int sft = -4; sft <= 4; sft += 2) {
            int don0 = t0 + l2OffA + sft;
            int subL = std::min(L0 - 16, 460);
            if (don0 < 5800 || don0 + subL >= (int)champ.size()) continue;
            TickVec sdHyb = transplantSteerDriftSegment(baseBr, t0, 4, subL, champ, ckpts, ckpts, don0 + 4);
            for (int g = 1; g <= 3; ++g) {
              TickVec cw = compressSlice(sdHyb, std::clamp(subL - 20, 15, L0 - 20), g);
              cw.resize(winLen);
              pushSpSeed((g == 1) ? 1 : ((g == 2) ? 2 : 3), cw, 0);
            }
          }
        }
        // Discovery A: Nitro #2 (704..832) Manual Dual-Boost + Reclaim 0ms Double-Pop Nitro #3 (t=1231)!
        for (int dTap = 782; dTap <= 820; dTap += 4) {
          if (dTap <= t0 + 4 || dTap >= tTarget - 10) continue;
          TickVec mod = baseBr;
          mod[dTap - t0].push_back({ 5, 1 }); mod[dTap - t0].push_back({ 5, 0 });
          if (832 - t0 > 10 && 848 - t0 < L0) {
            // Optional: let 1.99x Dual burn 12..24 extra ticks before SB!
            if (dTap % 8 == 0) {
              std::vector<EdgeEvent> cl;
              for (auto e : mod[832 - t0]) if (e.action != 2) cl.push_back(e);
              mod[832 - t0] = cl;
              mod[846 - t0].insert(mod[846 - t0].begin(), { {2,0},{2,1} });
            }
          }
          for (int g = 1; g <= 3; ++g) {
            TickVec cw = compressSlice(mod, std::clamp(860 - t0, 10, L0 - 15), g);
            cw.resize(winLen);
            pushSpSeed(1, cw, std::clamp(1180 - t0, 20, L0 - 15));
          }
        }
        // Lap-2 Sector-A Donor ([6150..6905] -> [568..1326], where Lap 2 is 25.76ms faster on 300..600m!)
        if (champ.size() >= 7000 && t0 >= 500 && t0 <= 720) {
          int l2OffA = 6151 - 568; // 5583 ticks exact progress match at 294.5m!
          for (int sft = -4; sft <= 4; sft += 2) {
            for (int g = 2; g <= 5; ++g) {
              TickVec hyb;
              int don0 = t0 + l2OffA + sft;
              for (int k = 0; k < L0 && don0 + k < (int)champ.size(); ++k) {
                std::vector<EdgeEvent> tk = (k == 0 && don0 >= 0) ? reconcileStates(ckpts[t0], ckpts[don0]) : std::vector<EdgeEvent>{};
                tk.insert(tk.end(), champ[don0 + k].begin(), champ[don0 + k].end());
                hyb.push_back(std::move(tk));
              }
              TickVec cw = compressSlice(hyb, std::clamp(220, 15, (int)hyb.size() - 20), g);
              cw.resize(winLen);
              pushSpSeed((g <= 3) ? 2 : 3, cw, std::clamp(200, 20, L0 - 15));
            }
          }
        }
        if (t0 <= 440) {
          // Species 2 & 3: Spend 0ms garbage Nitro #3 early at Turn 1-2 (t=412..520) + strip old W-taps so Dual activates!
          for (int tn = 412; tn <= 520; tn += 12) {
            if (tn <= t0 + 6 || tn + 140 >= tTarget) continue;
            TickVec mod = baseBr;
            for (int st = tn - t0 + 1; st < std::min(L0 - 4, tn - t0 + 195); ++st) {
              std::vector<EdgeEvent> cl;
              for (auto e : mod[st]) if (e.action != 2) cl.push_back(e);
              mod[st] = cl;
            }
            mod[tn - t0].insert(mod[tn - t0].begin(), { {2,0},{2,1},{5,1},{5,0} });
            mod[tn + 115 - t0].push_back({ 5, 1 }); mod[tn + 115 - t0].push_back({ 5, 0 });
            if (815 - t0 > 0 && 815 < tTarget) {
              mod[815 - t0].push_back({ 5, 1 }); mod[815 - t0].push_back({ 5, 0 });
            }
            for (int g = 3; g <= 6; ++g) {
              TickVec cw = compressSlice(mod, std::clamp(tn - t0 + 90, 12, L0 - 20), g);
              cw.resize(winLen);
              pushSpSeed((g <= 4) ? 2 : 3, cw, std::clamp(tn - t0 + 130, 20, L0 - 15));
            }
          }
        }
      } else if (t0 >= 4950 && t0 <= 5300 && tTarget >= 5850 && tTarget <= 7000 && champ.size() >= 11260) {
        // v46 Decoupled {0,1,4} Lap-2 -> Lap-1 Jump-2 / Pre-Chicane Transplant ([10775..11045] -> [5202..5472], -33.74ms asymmetry!)
        for (int l1A : { std::max(t0 + 6, 5195), std::max(t0 + 6, 5215) }) {
          int rel0 = l1A - t0;
          for (int subL : { 215, 255 }) {
            if (rel0 + subL >= L0 - 12) continue;
            for (int dOff : { 5571, 5573, 5575 }) {
              int don0 = l1A + dOff;
              if (don0 + subL >= (int)champ.size() - 12) continue;
              TickVec sdHyb = transplantSteerDriftSegment(baseBr, t0, rel0, subL, champ, ckpts, ckpts, don0);
              for (int g = 1; g <= 4; ++g) {
                TickVec cw = compressSlice(sdHyb, std::clamp(rel0 + subL - 14, 15, L0 - 20), g);
                cw.resize(winLen);
                pushSpSeed((g == 1) ? 1 : ((g <= 3) ? 2 : 3), cw, 0);
              }
            }
          }
        }
        // Discovery C: Reclaim 0ms Double-Pop Nitro #17 (t=6287) as Lap-1 Sec 10 Early-Nitro + Dual!
        // Strip old SB W-taps (5583, 5645) inside [tn+1 .. tn+210] so Dual activates cleanly without Boost-Cancel!
        for (int tn = 5528; tn <= 5576; tn += 8) {
          if (tn <= t0 + 10 || tn + 130 >= tTarget) continue;
          TickVec mod = baseBr;
          for (int st = tn - t0 + 1; st < std::min(L0 - 4, tn - t0 + 210); ++st) {
            if (t0 + st >= 5800) break; // preserve 5806 Lap-2 Turn-1 Nitro!
            std::vector<EdgeEvent> cl;
            for (auto e : mod[st]) if (e.action != 2) cl.push_back(e);
            mod[st] = cl;
          }
          mod[tn - t0].insert(mod[tn - t0].begin(), { {2,0},{2,1},{5,1},{5,0} });
          mod[tn + 115 - t0].push_back({ 5, 1 }); mod[tn + 115 - t0].push_back({ 5, 0 });
          for (int g = 2; g <= 5; ++g) {
            TickVec cw = compressSlice(mod, std::clamp(tn - t0 + 95, 12, L0 - 20), g);
            cw.resize(winLen);
            pushSpSeed((g <= 3) ? 1 : 2, cw, std::clamp(5720 - t0, 20, L0 - 15));
          }
        }
        // Species 2 & 3: Lap-2 Sec 10 Donor [t0+5575 .. 11277] + [5706 .. tTarget] (5706 = exact Lap-1 3771.54m finish line!)
        int l2Off = 10812 - 5237; // 5575 ticks exact alignment at 3450.1m!
        for (int resT = 5704; resT <= 5712; resT += 2) {
          for (int g = 3; g <= 7; g += 2) {
            TickVec hyb;
            int donStart = t0 + l2Off;
            for (int dt = donStart; dt < (int)champ.size(); ++dt) {
              std::vector<EdgeEvent> tk = (dt == donStart && donStart < (int)ckpts.size())
                ? reconcileStates(ckpts[t0], ckpts[donStart]) : std::vector<EdgeEvent>{};
              tk.insert(tk.end(), champ[dt].begin(), champ[dt].end());
              hyb.push_back(std::move(tk));
            }
            for (int t = resT; t < tTarget && t < (int)champ.size(); ++t) {
              std::vector<EdgeEvent> tk = (t == resT) ? reconcileStates(ckpts.back(), ckpts[resT]) : std::vector<EdgeEvent>{};
              tk.insert(tk.end(), champ[t].begin(), champ[t].end());
              hyb.push_back(std::move(tk));
            }
            int cAmt = std::max(1, (int)hyb.size() - (L0 - g));
            TickVec cw = compressSlice(hyb, std::clamp(5650 - t0, 15, (int)hyb.size() - cAmt - 5), cAmt);
            cw.resize(winLen);
            pushSpSeed((g <= 4) ? 2 : 3, cw, std::clamp(5710 - t0, 20, L0 - 15));
          }
        }
      } else if ((t0 >= 3980 && t0 <= 4180 && tTarget >= 4980 && tTarget <= 5260) ||
                 (t0 >= 9560 && t0 <= 9740 && tTarget >= 10540 && tTarget <= 10840)) {
        // Community Player #3 Big-C Wide-Entry -> Deep-Apex (True Multi-Tick PWM Arc-Bend!) + Preserve Graze & 2.58x EX!
        for (int wOff = 35; wOff <= 95; wOff += 20) {
          for (int aOff = 185; aOff <= 305; aOff += 40) {
            if (aOff + 30 >= L0) continue;
            TickVec mod = baseBr;
            for (int tt = wOff; tt <= wOff + 16 && tt < L0; tt += 2) {
              std::vector<EdgeEvent> cl;
              for (auto e : mod[tt]) if (e.action != 0 && e.action != 1) cl.push_back(e);
              cl.push_back({ 1, 0 }); cl.push_back({ 0, 1 }); // true 50%-duty left setup
              mod[tt] = std::move(cl);
            }
            for (int tt = aOff; tt <= aOff + 24 && tt < L0; tt += 2) {
              std::vector<EdgeEvent> cl;
              for (auto e : mod[tt]) if (e.action != 0 && e.action != 1) cl.push_back(e);
              cl.push_back({ 0, 0 }); cl.push_back({ 1, 1 }); // true 50%-duty deeper right apex
              mod[tt] = std::move(cl);
            }
            for (int g = 2; g <= 4; ++g) {
              TickVec cw = compressSlice(mod, std::clamp(aOff + 60, 15, L0 - 20), g);
              cw.resize(winLen);
              pushSpSeed((g == 2) ? 1 : 2, cw, std::clamp(L0 - 220, 20, L0 - 15));
            }
          }
        }
      } else if (t0 >= 1100 && t0 <= 1460 && tTarget >= 2050 && tTarget <= 3020 && champ.size() >= 8600) {
        // v46 Decoupled {0,1,4} Lap-2 -> Lap-1 Uphill Transplant ([6960..7635] -> [1384..2059], -37.61ms asymmetry, retains Lap-1 {2,5,8} boosts & EX #1!)
        for (int sft = -4; sft <= 4; sft += 2) {
          int rel0 = std::max(4, 1380 - t0);
          int subL = std::min(L0 - rel0 - 16, 680);
          int don0 = (t0 + rel0) + 5576 + sft;
          if (subL > 120 && don0 >= 6800 && don0 + subL < (int)champ.size()) {
            TickVec sdHyb = transplantSteerDriftSegment(baseBr, t0, rel0, subL, champ, ckpts, ckpts, don0);
            for (int g = 1; g <= 4; ++g) {
              TickVec cw = compressSlice(sdHyb, std::clamp(rel0 + subL / 2, 16, L0 - 20), g);
              cw.resize(winLen);
              pushSpSeed((g == 1) ? 1 : ((g <= 3) ? 2 : 3), cw, 0);
            }
          }
        }
        // Discovery B: Lap-1 Uphill Anchor-to-Anchor Donor [6904..8254] -> [1326..2677] + 1954 SB Delete + Charger #1 Graze!
        int l2Off = 6904 - 1326; // 5578 ticks
        for (int sft = -4; sft <= 4; sft += 2) {
          TickVec hyb;
          int don0 = t0 + l2Off + sft;
          for (int k = 0; k < L0 && don0 + k < (int)champ.size(); ++k) {
            std::vector<EdgeEvent> tk = (k == 0 && don0 >= 0) ? reconcileStates(ckpts[t0], ckpts[don0]) : std::vector<EdgeEvent>{};
            tk.insert(tk.end(), champ[don0 + k].begin(), champ[don0 + k].end());
            hyb.push_back(std::move(tk));
          }
          hyb.resize(winLen);
          pushSpSeed(2, hyb, std::clamp(350, 20, L0 - 15));
        }
        // 1954 Overlap SB Delete (Species 1)
        if (1954 - t0 > 15 && 1954 - t0 < L0 - 20) {
          TickVec mod = baseBr;
          for (int dt = -3; dt <= 3; ++dt) {
            std::vector<EdgeEvent> cl;
            for (auto e : mod[1954 - t0 + dt]) if (e.action != 2) cl.push_back(e);
            mod[1954 - t0 + dt] = cl;
          }
          for (int g = 1; g <= 3; ++g) {
            TickVec cw = compressSlice(mod, 1954 - t0, g);
            cw.resize(winLen);
            pushSpSeed(1, cw, 0);
          }
        }
        // Charger #1 Outer-Wall Graze (+249.6 EX @ t=1490..1570 -> Species 3)
        for (int gt = 1490; gt <= 1570; gt += 10) {
          if (gt - t0 > 20 && gt - t0 + 30 < L0) {
            TickVec mod = baseBr;
            mod[gt - t0 - 12].push_back({ 0, 1 });
            mod[gt - t0 + 8].push_back({ 0, 0 });
            TickVec cw = compressSlice(mod, std::clamp(1810 - t0, 15, L0 - 20), 4);
            cw.resize(winLen);
            pushSpSeed(3, cw, gt - t0 + 40);
          }
        }
      } else if (t0 >= 7950 && t0 <= 8160 && tTarget >= 8600 && tTarget <= 9300 && champ.size() >= 10500) {
        // NEW v34 Bridge: Lap-1 -> Lap-2 ASYM-3 Bridge-Entry + Graze #4 Donor ([t0-5573 .. tTarget-5574], -8.24ms!)
        int l1Off = 5573;
        for (int sft = -4; sft <= 4; sft += 2) {
          int don0 = t0 - l1Off + sft;
          if (don0 < 2350) continue;
          for (int g = 1; g <= 3; ++g) {
            TickVec hyb;
            for (int k = 0; k < L0 - g && don0 + k < (int)champ.size(); ++k) {
              std::vector<EdgeEvent> tk = (k == 0) ? reconcileStates(ckpts[t0], ckpts[don0]) : std::vector<EdgeEvent>{};
              tk.insert(tk.end(), champ[don0 + k].begin(), champ[don0 + k].end());
              hyb.push_back(std::move(tk));
            }
            hyb.resize(winLen);
            pushSpSeed(g, hyb, std::clamp(L0 - 180, 20, L0 - 15));
          }
        }
      } else if (t0 >= 9800 && t0 <= 9960 && tTarget >= 10250 && tTarget <= 10420 && champ.size() >= 10500) {
        // v46 Decoupled {0,1,4} + Coupled Lap-1 -> Lap-2 ASYM-4 Hairpin-to-BigC Donor ([t0-5573 .. tTarget-5574], -8.54ms!)
        int l1Off = 5573;
        for (int sft = -3; sft <= 3; sft += 3) {
          int don0 = t0 - l1Off + sft;
          int subL = std::min(L0 - 18, 250);
          if (don0 >= 4200 && subL > 80) {
            TickVec sdHyb = transplantSteerDriftSegment(baseBr, t0, 4, subL, champ, ckpts, ckpts, don0 + 4);
            for (int g = 1; g <= 3; ++g) {
              TickVec cw = compressSlice(sdHyb, std::clamp(subL - 10, 15, L0 - 18), g);
              cw.resize(winLen);
              pushSpSeed(g, cw, 0);
            }
          }
        }
        for (int sft = -4; sft <= 4; sft += 2) {
          int don0 = t0 - l1Off + sft;
          if (don0 < 4200) continue;
          for (int g = 1; g <= 3; ++g) {
            TickVec hyb;
            for (int k = 0; k < L0 - g && don0 + k < (int)champ.size(); ++k) {
              std::vector<EdgeEvent> tk = (k == 0) ? reconcileStates(ckpts[t0], ckpts[don0]) : std::vector<EdgeEvent>{};
              tk.insert(tk.end(), champ[don0 + k].begin(), champ[don0 + k].end());
              hyb.push_back(std::move(tk));
            }
            hyb.resize(winLen);
            pushSpSeed(g, hyb, std::clamp(160, 20, L0 - 15));
          }
        }
      }

      // ONLY populate empty species (no dedicated topological hypothesis on this bridge) with multi-tick compressed seeds!
      for (int sp = 1; sp < N_SP; ++sp) {
        if (spCnt[sp] > 0) continue; // Keep topological hypotheses 100% pure!
        int gTarget = sp + 1;
        for (int c = 0; spCnt[sp] < 14 && c < 18; ++c) {
          int cut = 14 + (((c * 5 + sp * 3) % 14) * std::max(1, L0 - 120)) / 14;
          TickVec cw = compressSlice(baseBr, cut, gTarget);
          cw.resize(winLen);
          pushSpSeed(sp, cw, std::clamp(cut + 70, 15, L0 - 15));
        }
      }

      auto tStage0 = std::chrono::steady_clock::now();
      std::printf("\n--- [GPU %d | BRIDGE %s | t0=%5d -> tTarget=%5d (L0=%d ticks) | curBest=%.4fms] ---\n",
        gpuId, jobs[ji].tag, t0, tTarget, L0, bestExact);
      std::fflush(stdout);

      int spQ = B / N_SP;
      float spBestLock[N_SP] = { 1e9f, 1e9f, 1e9f, 1e9f };
      float spTestedLock[N_SP] = { 1e9f, 1e9f, 1e9f, 1e9f };
      bool bridgeUpdatedChamp = false;

      sim1636_cuda::KartState ks0Init{}, ksTgtInit{};
      std::memcpy(&ks0Init,   &ckpts[t0],      sizeof(ks0Init));
      std::memcpy(&ksTgtInit, &ckpts[tTarget], sizeof(ksTgtInit));
      CUDA_CHECK(cudaMemcpy(dKs0Buf,   &ks0Init,   sizeof(ks0Init),   cudaMemcpyHostToDevice));
      CUDA_CHECK(cudaMemcpy(dKsTgtBuf, &ksTgtInit, sizeof(ksTgtInit), cudaMemcpyHostToDevice));

      for (int gen = 0; gen < gensPerBridge; ++gen) {
        for (int sp = 0; sp < N_SP; ++sp) {
          int i0 = sp * spQ;
          int i1 = (sp == N_SP - 1) ? B : (i0 + spQ);
          int cnt = std::max(1, spCnt[sp]);
          int baseSlot = sp * SP_CAP;
          uint32_t gBits = (spGMin[sp] << 8) | (spGMax[sp] << 16);
          for (int i = i0; i < i1; ++i) {
            int local = i - i0;
            if (local < cnt && local < 4) {
              hMeta[i] = { baseSlot + local, baseSlot + local, 0, gBits }; // preserve top 4 elites verbatim!
            } else {
              int pRelA = local % cnt;
              int pRelB = (int)(hostNext() % (uint64_t)cnt);
              int foc = spFocus[sp][pRelA];
              uint32_t flags = gBits;
              if (foc > 0) {
                if ((local & 1) == 0) flags |= 16u; // 50% pure state-restoring steering!
                else if ((local & 3) == 1) flags |= 1u;
                else flags |= 1u | 2u;
                hMeta[i] = { baseSlot + pRelA, baseSlot + pRelB, foc, flags };
              } else {
                if (local % 2 == 0) flags |= 1u; // allowBoost 50%
                if (local % 3 == 0) flags |= 2u; // allowComp 33%
                if (local % 12 == 0) flags |= 4u; // allowEx
                if (cnt > 2 && (local % 6 == 0)) flags |= 8u; // crossover
                if ((flags & 0xffu) == 0u) flags |= 16u; // ensure non-zero mutation bits!
                hMeta[i] = { baseSlot + pRelA, baseSlot + pRelB, 0, flags };
              }
            }
          }
        }

        // Re-upload ks0Init/ksTgtInit in case an earlier END-HEAL/MPC call reused dKs0Buf/dKsTgtBuf
        CUDA_CHECK(cudaMemcpy(dKs0Buf,   &ks0Init,   sizeof(ks0Init),   cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMemcpy(dKsTgtBuf, &ksTgtInit, sizeof(ksTgtInit), cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMemcpy(dMeta, hMeta.data(), (size_t)B * sizeof(CandMeta), cudaMemcpyHostToDevice));
        kernel_mutate_bridge<<<B, 128>>>(B, winLen, hostNext(), dKs0Buf, dMeta, dElites, dCands);
        int blk = 128;
        int grd = (B + blk - 1) / blk;
        kernel_sim_bridge<<<grd, blk>>>(B, t0, L0, allowedWallHits, (int)grazeDists.size(), dGrazeBuf, dMeta, th, dTunBuf, dTris, dCO, dCC, dFT, dRt, dKs0Buf, dKsTgtBuf, dCands, dScores);
        CUDA_CHECK(cudaDeviceSynchronize());
        CUDA_CHECK(cudaMemcpy(hScores.data(), dScores, (size_t)B * sizeof(BridgeScore), cudaMemcpyDeviceToHost));

        struct LItem { float loss; int idx; int endK; float pe; float sd; };
        struct CItem { float prog; int idx; int relT; };
        std::vector<int32_t> srcIdx, dstSlot;
        std::string spSummary;
        int testCand[N_SP] = { -1, -1, -1, -1 };
        int testEndK[N_SP] = { 0, 0, 0, 0 };
        float testPosErr[N_SP] = { 999.f, 999.f, 999.f, 999.f };

        for (int sp = 0; sp < N_SP; ++sp) {
          int i0 = sp * spQ;
          int i1 = (sp == N_SP - 1) ? B : (i0 + spQ);
          std::vector<LItem> fins;
          std::vector<CItem> crs;
          for (int i = i0; i < i1; ++i) {
            if (hScores[i].crashRelTick == 999999 && hScores[i].lockLoss < 1e8f) {
              fins.push_back({ hScores[i].lockLoss, i, hScores[i].bestEndK, hScores[i].posErrM, hScores[i].spdDiffKmh });
            } else {
              crs.push_back({ hScores[i].crashProgress, i, hScores[i].crashRelTick });
            }
          }
          std::sort(fins.begin(), fins.end(), [](const LItem& a, const LItem& b) { return a.loss < b.loss; });
          std::sort(crs.begin(), crs.end(), [](const CItem& a, const CItem& b) { return a.prog > b.prog; });

          if (!fins.empty()) {
            if (fins[0].loss < spBestLock[sp]) spBestLock[sp] = fins[0].loss;
            testPosErr[sp] = fins[0].pe;
            if ((fins[0].loss < spTestedLock[sp] - 0.02f && fins[0].pe < 1.8f) || (gen == gensPerBridge - 1 && fins[0].pe < 3.2f)) {
              testCand[sp] = fins[0].idx;
              testEndK[sp] = fins[0].endK;
              spTestedLock[sp] = std::min(spTestedLock[sp], fins[0].loss);
            }
          }

          int baseSlot = sp * SP_CAP;
          int nSel = 0;
          int maxCleanKeep = (crs.empty() || (!fins.empty() && fins[0].pe < 4.0f)) ? 22 : 14;
          float lastBrLoss = -1e18f;
          for (size_t k = 0; k < fins.size() && nSel < maxCleanKeep; ++k) {
            float minLossStep = (nSel == 0) ? 0.f : ((nSel < 14) ? 2e-3f : 0.35f);
            if (nSel > 0 && std::fabs(fins[k].loss - lastBrLoss) < minLossStep) continue;
            lastBrLoss = fins[k].loss;
            srcIdx.push_back(fins[k].idx);
            dstSlot.push_back(baseSlot + nSel);
            spFocus[sp][nSel] = 0;
            nSel++;
          }
          float lastBrCrProg = -1e9f;
          for (size_t k = 0; k < crs.size() && nSel < SP_CAP; ++k) {
            if (nSel > 2 && std::fabs(crs[k].prog - lastBrCrProg) < 0.03f) continue;
            lastBrCrProg = crs[k].prog;
            srcIdx.push_back(crs[k].idx);
            dstSlot.push_back(baseSlot + nSel);
            spFocus[sp][nSel] = std::clamp(crs[k].relT, 8, L0 - 8);
            nSel++;
          }
          if (nSel > 0) spCnt[sp] = nSel;

          char buf[120];
          if (!fins.empty()) {
            int g = L0 - (fins[0].endK + 1);
            std::snprintf(buf, sizeof(buf), "sp%d(g=%+d):L=%.1f[%.2fm,%+.1fk]", sp, g, fins[0].loss, fins[0].pe, fins[0].sd);
          } else {
            std::snprintf(buf, sizeof(buf), "sp%d:cr@%.0fm", sp, crs.empty() ? 0.f : crs[0].prog);
          }
          if (sp > 0) spSummary += " | ";
          spSummary += buf;
        }

        // Pre-copy all candidate slots to host BEFORE any END-HEAL GPU kernel overwrites dCands!
        std::vector<TickSlot> savedSlots[N_SP];
        for (int sp = 0; sp < N_SP; ++sp) {
          if (testCand[sp] >= 0) {
            int nCopy = testEndK[sp] + 1;
            savedSlots[sp].resize(nCopy);
            CUDA_CHECK(cudaMemcpy(savedSlots[sp].data(), dCands + (size_t)testCand[sp] * MAX_BRIDGE_TICKS,
                                  nCopy * sizeof(TickSlot), cudaMemcpyDeviceToHost));
          }
        }

        struct HealJob {
          int sp;
          int gTicks;
          int joinT;
          int minFreeze;
          float joinErrM;
          float trueJoinGainMs;
          float crashProg;
          KartState midS;
          TickVec prefixBaked;
          TickVec splicedFull;
        };
        std::vector<HealJob> healQueue;

        for (int sp = N_SP - 1; sp >= 0; --sp) {
          if (testCand[sp] < 0 || savedSlots[sp].empty()) continue;
          int endK = testEndK[sp];

          TickVec prefixBaked;
          prefixBaked.reserve(t0 + endK + 1);
          for (int t = 0; t < t0; ++t) prefixBaked.push_back(champ[t]);
          KartState midS = ckpts[t0];
          int pn0 = 0, pd0 = 0;
          bool prefOk = true;
          for (int k = 0; k <= endK; ++k) {
            uint8_t eAct[28], eDn[28];
            int nE = transduceTick(
              t0 + k, midS.forwardSource, midS.dualActiveSpeedLocked, midS.activeDrift, midS.driftDecay,
              midS.physicsState, midS.stateRemainingMs, midS.dualBoosterState,
              midS.speedSlots[0], midS.speedSlots[1], midS.driftLifecycleB50, midS.committedGauge, midS.pendingGauge, midS.cachedDisplaySpeedKmh,
              midS.instantGauge, midS.instantAccelerationActive,
              sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
              savedSlots[sp][k], pn0, pd0, eAct, eDn);
            std::vector<EdgeEvent> tk(nE);
            for (int j = 0; j < nE; ++j) tk[j] = { eAct[j], eDn[j] };
            sim.stepTick(midS, tk.data(), (int)tk.size());
            prefixBaked.push_back(std::move(tk));
            if (midS.hardCrashes > 0) { prefOk = false; break; }
          }
          if (!prefOk) continue;

          float bestJoinErr = 1e9f;
          float bestTrueGain = -999.f;
          float bestCrashProg = -1.f;
          int bestJoinT = tTarget;
          TickVec bestFailedSplice;

          for (int dt = -5; dt <= 5; ++dt) {
            int joinT = std::clamp(tTarget + dt, t0 + 10, (int)champ.size() - 5);
            const KartState& jCk = ckpts[joinT];
            float dx = midS.pos.x - jCk.pos.x, dy = midS.pos.y - jCk.pos.y, dz = midS.pos.z - jCk.pos.z;
            float jErr = std::sqrt(dx * dx + dy * dy + dz * dz);
            if (jErr > 1.85f) continue; // enforce true 3D physical phase alignment (no duplicated/skipped tape)!
            float dLong = dx * jCk.forward.x + dy * jCk.forward.y + dz * jCk.forward.z;
            float vFwd = std::max(18.f, jCk.vel.x * jCk.forward.x + jCk.vel.y * jCk.forward.y + jCk.vel.z * jCk.forward.z);
            float trueGainMs = (float)((joinT - t0) - (endK + 1)) * 8.f + (dLong / vFwd) * 1000.f;
            if (trueGainMs < 0.25f) continue; // skip zero/negative true physical time gain!

            TickVec candFull = prefixBaked;
            candFull.reserve(prefixBaked.size() + (champ.size() - joinT) + 32);
            KartState ts = midS;
            int pn = 0, pd = 0;
            for (size_t t = (size_t)joinT; t < champ.size() + 24; ++t) {
              std::vector<EdgeEvent> rawVec;
              if (t == (size_t)joinT) rawVec = reconcileStates(midS, ckpts[joinT]);
              if (t < champ.size()) rawVec.insert(rawVec.end(), champ[t].begin(), champ[t].end());
              TickSlot sl{};
              sl.cnt = (uint8_t)std::min((int)rawVec.size(), MAX_EV_PER_TICK);
              for (int j = 0; j < sl.cnt; ++j) sl.ev[j] = { rawVec[j].action, rawVec[j].down };

              uint8_t eAct[28], eDn[28];
              int nE = transduceTick(
                (int)candFull.size(), ts.forwardSource, ts.dualActiveSpeedLocked, ts.activeDrift, ts.driftDecay,
                ts.physicsState, ts.stateRemainingMs, ts.dualBoosterState,
                ts.speedSlots[0], ts.speedSlots[1], ts.driftLifecycleB50, ts.committedGauge, ts.pendingGauge, ts.cachedDisplaySpeedKmh,
                ts.instantGauge, ts.instantAccelerationActive,
                sim.tun.normalBoosterTime, sim.tun.dualBoosterTickMin, sim.tun.dualBoosterTickMax, sim.tun.dualTransLowSpeed, sim.tun.instAccelGaugeMinUsable,
                sl, pn, pd, eAct, eDn);
              std::vector<EdgeEvent> tk(nE);
              for (int j = 0; j < nE; ++j) tk[j] = { eAct[j], eDn[j] };
              sim.stepTick(ts, tk.data(), (int)tk.size());
              candFull.push_back(std::move(tk));
              if (ts.hardCrashes > 0) {
                for (size_t r = t + 1; r < champ.size(); ++r) candFull.push_back(champ[r]);
                break;
              }
              if (ts.finished) break;
            }
            if (!ts.finished || ts.hardCrashes > 0) {
              // Pick the 3D-closest checkpoint join with genuine >= 0.9ms true time gain!
              if (trueGainMs >= 0.9f && jErr < bestJoinErr) {
                bestJoinErr = jErr;
                bestTrueGain = trueGainMs;
                bestCrashProg = ts.progress;
                bestJoinT = joinT;
                bestFailedSplice = std::move(candFull);
              }
              continue;
            }

            // Pass 2: 100% unmodified open-loop KartSim replay from t=0!
            KartState vs = initS;
            const double sfZHost = (double)sim.track.route[0].z;
            float prevZ = vs.pos.z;
            bool ok2 = true;
            for (size_t t = 0; t < candFull.size(); ++t) {
              sim.stepTick(vs, candFull[t].data(), (int)candFull[t].size());
              if (vs.hardCrashes > 0) { ok2 = false; break; }
              if (vs.finished) {
                candFull.resize(t + 1);
                double dz = std::max(1e-4, (double)prevZ - (double)vs.pos.z);
                double overZ = std::max(0.0, sfZHost - (double)vs.pos.z);
                double cpuEx = (double)vs.finishMs - (overZ / dz) * 8.0;
                if (ok2 && cpuEx < bestExact - 1e-4) {
                  double gainMs = bestExact - cpuEx;
                  bestExact = cpuEx;
                  champ = std::move(candFull);
                  rebuildTrace();
                  saveJson(outPath, champ, bestExact, vs.finishMs);
                  publishGlobalBest();
                  std::printf("  🏆 [GPU %d %s GEN %d SP %d dt=%+d] NEW 0-ULP RECORD (-%.3fms)! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u ticks=%zu -> %s\n",
                    gpuId, jobs[ji].tag, gen, sp, dt, gainMs, vs.finishMs, vs.lap1Ms, vs.finishMs - vs.lap1Ms, bestExact, vs.resultCrashCount, champ.size(), outPath.c_str());
                  std::fflush(stdout);
                  if (gainMs >= 2.0) bridgeUpdatedChamp = true;
                }
                break;
              }
              prevZ = vs.pos.z;
            }
            if (bridgeUpdatedChamp) break;
          }
          if (bridgeUpdatedChamp) break;

          if (gen == gensPerBridge - 1 && !bestFailedSplice.empty() && bestJoinErr < 2.2f) {
            // Unfreeze the exit 45% of the bridge so CHAIN-HOP / END-HEAL has 300+ ticks before downstream corner/graze!
            int exitFreeze = std::max(20, t0 + std::max(35, (endK * 55) / 100));
            healQueue.push_back({
              sp, L0 - (endK + 1), bestJoinT, exitFreeze,
              bestJoinErr, bestTrueGain, bestCrashProg, midS, std::move(prefixBaked), std::move(bestFailedSplice)
            });
          }
        }

        // At end of bridge: rank saved species winners (tight join <0.55m first, then highest trueJoinGainMs)
        // and run Multi-Hop Charger-Graze-Aware CHAIN-RELOCK + Endgame HBM3 Tail-Healer!
        if (!bridgeUpdatedChamp && gen == gensPerBridge - 1 && !healQueue.empty()) {
          std::sort(healQueue.begin(), healQueue.end(), [](const HealJob& a, const HealJob& b) {
            bool aTight = a.joinErrM < 0.55f, bTight = b.joinErrM < 0.55f;
            if (aTight != bTight) return aTight;
            return a.trueJoinGainMs > b.trueJoinGainMs;
          });
          int nTry = std::min((int)healQueue.size(), 3);
          for (int hi = 0; hi < nTry && !bridgeUpdatedChamp; ++hi) {
            auto& hj = healQueue[hi];
            // Only trim exit when the trimmed anchor is 100% drift-free & cooldown-free on BOTH candidate and reference (prevents cutting into active drift like 6285..6372)!
            int bridgeTicks = (int)hj.prefixBaked.size() - t0;
            int maxTrim = (hj.joinErrM <= 0.05f) ? 0 : std::clamp(bridgeTicks / 4, 0, 85);
            int chosenTrim = 0;
            KartState chosenTrimS{};
            if (maxTrim >= 12) {
              for (int tr = maxTrim; tr >= 12; tr -= 6) {
                int tLen = (int)hj.prefixBaked.size() - tr;
                int rIdx = hj.joinT - tr;
                if (tLen <= t0 + 30 || rIdx <= 40 || rIdx >= (int)ckpts.size()) continue;
                if (ckpts[rIdx].activeDrift || ckpts[rIdx].driftDecay > 0.001f) continue;
                KartState tsCand = ckpts[t0];
                for (int u = t0; u < tLen; ++u) sim.stepTick(tsCand, hj.prefixBaked[u].data(), (int)hj.prefixBaked[u].size());
                if (tsCand.hardCrashes == 0 && !tsCand.activeDrift && tsCand.driftDecay <= 0.001f) {
                  chosenTrim = tr;
                  chosenTrimS = tsCand;
                  break;
                }
              }
            }
            if (chosenTrim >= 12) {
              int trimLen = (int)hj.prefixBaked.size() - chosenTrim;
              TickVec trimPref(hj.prefixBaked.begin(), hj.prefixBaked.begin() + trimLen);
              TickVec trimCarry(hj.prefixBaked.begin() + trimLen, hj.prefixBaked.end());
              if (runMpcRelay(trimPref, chosenTrimS, hj.joinT - chosenTrim, hj.trueJoinGainMs, jobs[ji].tag, hj.sp, std::move(trimCarry), hj.joinT)) {
                bridgeUpdatedChamp = true;
              }
            } else if (runMpcRelay(hj.prefixBaked, hj.midS, hj.joinT, hj.trueJoinGainMs, jobs[ji].tag, hj.sp)) {
              bridgeUpdatedChamp = true;
            }
          }
        }

        if (bridgeUpdatedChamp) {
          // Huge multi-tick breakthrough shifted ckpts[tTarget] indices -> re-anchor immediately!
          std::printf("  ⚡ [GPU %d] Major multi-tick splice landed! Re-anchoring next bridge on updated champ...\n", gpuId);
          std::fflush(stdout);
          break;
        }

        if (!srcIdx.empty()) {
          int totG = (int)srcIdx.size();
          CUDA_CHECK(cudaMemcpy(dSrcIdx, srcIdx.data(), totG * 4, cudaMemcpyHostToDevice));
          CUDA_CHECK(cudaMemcpy(dDstSlot, dstSlot.data(), totG * 4, cudaMemcpyHostToDevice));
          kernel_gather_bridge<<<totG, 128>>>(totG, winLen, dSrcIdx, dDstSlot, dCands, dElites);
          CUDA_CHECK(cudaDeviceSynchronize());
        }

        if (gen % 50 == 0 || gen == gensPerBridge - 1) {
          double elS = std::chrono::duration<double>(std::chrono::steady_clock::now() - tStage0).count();
          double gps = (gen + 1) / std::max(1e-3, elS);
          std::printf("  [G%d %s g=%3d %.1f/s] %s\n", gpuId, jobs[ji].tag, gen, gps, spSummary.c_str());
          std::fflush(stdout);
        }
      }
    }
  }
  return 0;
}
