/**
 * cuda_asymmetry1636.cu — Multi-GPU 0-ULP Lap-1/Lap-2 Asymmetry Eliminator,
 * Self-Teleporter & Progressive-Horizon Direct-Finish Optimizer for stock-1636 (Light Knight Xun).
 *
 * Attacks the proven deterministic asymmetries on CUDA v61 (1:30.224, exact=90,223.156ms):
 *   1. --sec10-migrate: Transplants Lap 2's -63.18ms faster Sec 10 (t=10698..11258, early Tank #A
 *      NITRO @ 3651.7m + DUAL @ 3738.7m) onto Lap 1 (t=5123), bridging Turn 1-2 onto t=6811
 *      with gain=1..6 ticks (-8..-48ms) + Dual-Pool Direct-Finish evolution!
 *   2. --uphill-migrate: Transplants Lap 2's 44d1 non-overlapping short-boost uphill topology
 *      (t=6996..8130) onto Lap 1 (t=1418..2552), locking onto t=2887 (gain=1..3 ticks) + closure!
 *   3. --wallex-attack: Searches outer-wall 0.2-3.0 km/h charger wall-grazes on Charger #1/#4
 *      (sMod=945..1025m) to trigger +249.6 free delayed wall-EX before uphill Dual+EX climb!
 *   4. --horizon-sweep: Progressive-Horizon Multi-Window Direct-Finish GA across [10300..0 -> END]
 *      with sub-millisecond exactFinishMs elitism and Crash-Guided Targeted Repair!
 *
 * Build on RunPod (Blackwell sm_120 / Ada sm_89):
 *   nvcc -std=c++20 -O3 --fmad=false -ftz=false -prec-div=true -prec-sqrt=true \
 *     -I. experiments/highway/native/cuda/cuda_asymmetry1636.cu -o cuda_asymmetry1636 -lpthread
 */
#include "experiments/highway/native/loader.hpp"
#include "experiments/highway/native/cuda/sim1636_cuda.cuh"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <numeric>
#include <string>
#include <thread>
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

using TrackHeader = sim1636_cuda::TrackHeader;
using AccSnapGPU  = sim1636_cuda::AccSnapGPU;
using EvoParams   = sim1636_cuda::EvoParams;
using EvoCandDesc = sim1636_cuda::EvoCandDesc;
using EvoOut      = sim1636_cuda::EvoOut;

struct Rng {
  uint64_t x = 0x9e3779b97f4a7c15ULL;
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline int ri(int a, int b) { return a <= b ? (a + (int)(next() % (uint64_t)(b - a + 1))) : a; }
};

static void saveBin(const std::string& bp, const TickVec& ticks) {
  int32_t n = (int32_t)ticks.size(), tot = 0;
  std::vector<int32_t> off(n), cnt(n);
  std::vector<EdgeEvent> ev;
  for (int i = 0; i < n; ++i) {
    off[i] = tot; cnt[i] = (int32_t)ticks[i].size(); tot += cnt[i];
    ev.insert(ev.end(), ticks[i].begin(), ticks[i].end());
  }
  FILE* bf = std::fopen(bp.c_str(), "wb");
  if (!bf) return;
  int32_t h[2] = { n, tot };
  std::fwrite(h, 4, 2, bf); std::fwrite(off.data(), 4, n, bf); std::fwrite(cnt.data(), 4, n, bf);
  if (tot > 0) std::fwrite(ev.data(), 2, tot, bf);
  std::fclose(bf);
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
  FILE* fp = std::fopen(p.c_str(), "w");
  if (!fp) return;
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

static std::vector<EdgeEvent> reconcileEdges(const KartState& s, const AccSnapGPU& tAcc) {
  std::vector<EdgeEvent> rec;
  if (s.rawDriftHeld && !tAcc.rawDriftHeld) rec.push_back({4, 0});
  else if (!s.rawDriftHeld && tAcc.rawDriftHeld) rec.push_back({4, 1});
  if (s.forwardSource > 0 && tAcc.forwardSource == 0) rec.push_back({2, 0});
  else if (s.forwardSource == 0 && tAcc.forwardSource > 0) rec.push_back({2, 1});
  if (s.leftHeld && !tAcc.leftHeld) rec.push_back({0, 0});
  if (s.rightHeld && !tAcc.rightHeld) rec.push_back({1, 0});
  if (tAcc.leftHeld && tAcc.rightHeld) {
    if (tAcc.rawSteer > 0) { if (!s.rightHeld) rec.push_back({1, 1}); rec.push_back({0, 1}); }
    else { if (!s.leftHeld) rec.push_back({0, 1}); rec.push_back({1, 1}); }
  } else {
    if (!s.leftHeld && tAcc.leftHeld) rec.push_back({0, 1});
    if (!s.rightHeld && tAcc.rightHeld) rec.push_back({1, 1});
  }
  return rec;
}

static TickVec compressSlice(const TickVec& src, int cut, int gain) {
  int L = (int)src.size();
  if (gain <= 0 || L <= gain + 6) return src;
  int newL = L - gain;
  TickVec out(newL);
  cut = std::clamp(cut, 2, L - gain - 2);
  for (int t = 0; t < L; ++t) {
    int nt = t;
    if (t >= cut + gain) nt = t - gain;
    else if (t >= cut) nt = cut;
    nt = std::clamp(nt, 0, newL - 1);
    out[nt].insert(out[nt].end(), src[t].begin(), src[t].end());
  }
  return out;
}

// Rich localized & macro-aware mutator (steer pulses, overlap countersteer, drift chord shifts,
// coordinated SB/Nitro/Dual group shifts, W-tap add/remove, and local 1-tick compress/expand!)
static void mutateWindow(TickVec& w, Rng& rng, int lo, int hi, int nMut, int maxShift, bool allowBoost, bool allowCompress, bool allowEx = false) {
  int L = (int)w.size();
  lo = std::clamp(lo, 1, std::max(1, L - 3));
  hi = std::clamp(hi, lo + 1, std::max(lo + 1, L - 2));
  if (hi <= lo) return;

  for (int m = 0; m < nMut; ++m) {
    int op = rng.ri(0, 15);
    if (op <= 5) {
      // Shift an existing edge (or coordinated intra-tick tap pair!)
      int t = rng.ri(lo, hi);
      if (w[t].empty()) continue;
      bool hasTap2 = (w[t].size() >= 2 && w[t][0].action == 2 && !w[t][0].down && w[t][1].action == 2 && w[t][1].down);
      if (hasTap2 && allowBoost && rng.ri(0, 1) == 0) {
        // Move entire tick's boost/cancel macro together!
        int nt = std::clamp(t + rng.ri(-maxShift, maxShift), lo, hi);
        if (nt != t) {
          std::vector<EdgeEvent> keep, mov;
          for (auto e : w[t]) {
            if ((e.action == 2 || e.action == 5) || (allowEx && e.action == 8)) mov.push_back(e);
            else keep.push_back(e);
          }
          w[t] = keep;
          w[nt].insert(w[nt].begin(), mov.begin(), mov.end());
        }
        continue;
      }
      int j = rng.ri(0, (int)w[t].size() - 1);
      auto ev = w[t][j];
      if (!allowBoost && (ev.action == 2 || ev.action == 5 || ev.action == 8)) continue;
      if (!allowEx && ev.action == 8) continue;
      int nt = std::clamp(t + rng.ri(-maxShift, maxShift), lo, hi);
      if (nt != t) {
        w[t].erase(w[t].begin() + j);
        w[nt].push_back(ev);
      }
    } else if (op <= 8) {
      // Paired steer pulse (L or R)
      uint8_t act = (uint8_t)rng.ri(0, 1);
      int t0 = rng.ri(lo, std::max(lo, hi - 3));
      int dur = rng.ri(1, std::min(28, std::max(1, hi - t0)));
      bool inv = rng.ri(0, 2) == 0;
      w[t0].push_back({ act, (uint8_t)(inv ? 0 : 1) });
      w[t0 + dur].push_back({ act, (uint8_t)(inv ? 1 : 0) });
    } else if (op == 9) {
      // Drift micro-tap / release-repress chord!
      int t0 = rng.ri(lo, std::max(lo, hi - 2));
      int dur = rng.ri(1, std::min(14, std::max(1, hi - t0)));
      bool relFirst = rng.ri(0, 1) == 0;
      w[t0].push_back({ 4, (uint8_t)(relFirst ? 0 : 1) });
      w[t0 + dur].push_back({ 4, (uint8_t)(relFirst ? 1 : 0) });
    } else if (op == 10 && allowBoost) {
      // Insert or delete a short-boost W-tap {2,0},{2,1}
      if (rng.ri(0, 1) == 0) {
        int t0 = rng.ri(lo, hi);
        w[t0].insert(w[t0].begin(), { {2, 0}, {2, 1} });
      } else {
        // Try deleting an overlapping pure W-tap in [lo..hi]
        int t0 = rng.ri(lo, hi);
        for (int dt = 0; dt < 40 && t0 + dt <= hi; ++dt) {
          int tt = t0 + dt;
          bool has5 = false, has2 = false;
          for (auto e : w[tt]) { if (e.action == 5) has5 = true; if (e.action == 2) has2 = true; }
          if (has2 && !has5) {
            std::vector<EdgeEvent> clean;
            for (auto e : w[tt]) if (e.action != 2) clean.push_back(e);
            w[tt] = clean;
            break;
          }
        }
      }
    } else if (op == 11 && allowBoost) {
      // Coordinated group shift of all boost/nitro/EX events in a sub-interval [a..b] by +-1..3 ticks!
      int a = rng.ri(lo, std::max(lo, hi - 20));
      int b = std::min(hi, a + rng.ri(30, 320));
      int delta = rng.ri(0, 1) ? rng.ri(1, 3) : -rng.ri(1, 3);
      if (delta < 0) {
        for (int t = std::max(lo + (-delta), a); t <= b; ++t) {
          std::vector<EdgeEvent> keep, mov;
          for (auto e : w[t]) {
            if ((e.action == 2 || e.action == 5) || (allowEx && e.action == 8)) mov.push_back(e);
            else keep.push_back(e);
          }
          if (!mov.empty()) {
            w[t] = keep;
            w[t + delta].insert(w[t + delta].begin(), mov.begin(), mov.end());
          }
        }
      } else {
        for (int t = std::min(hi - delta, b); t >= a; --t) {
          std::vector<EdgeEvent> keep, mov;
          for (auto e : w[t]) {
            if ((e.action == 2 || e.action == 5) || (allowEx && e.action == 8)) mov.push_back(e);
            else keep.push_back(e);
          }
          if (!mov.empty()) {
            w[t] = keep;
            w[t + delta].insert(w[t + delta].begin(), mov.begin(), mov.end());
          }
        }
      }
    } else if (op == 12 && allowBoost) {
      // Insert Nitro + Dual arm (+116 ticks) or EX trigger!
      int t0 = rng.ri(lo, hi);
      int kind = rng.ri(0, 2);
      if (kind == 0) {
        w[t0].insert(w[t0].begin(), { {2, 0}, {2, 1}, {5, 1}, {5, 0} });
        if (t0 + 95 <= hi) { w[t0 + 95].push_back({5, 1}); w[t0 + 95].push_back({5, 0}); }
      } else if (kind == 1 || !allowEx) {
        w[t0].push_back({5, 1}); w[t0].push_back({5, 0});
      } else {
        w[t0].push_back({8, 1}); w[t0].push_back({8, 0});
      }
    } else if (op >= 13 && allowCompress && hi - lo > 16) {
      // Local 1-tick time compression (cut 1 tick, pad 1 empty tick at hi so window length stays L
      // when in direct-finish mode, or shift sub-segment earlier!)
      int c0 = rng.ri(lo + 2, hi - 6);
      int c1 = std::min(hi, c0 + rng.ri(20, 400));
      w[c0].insert(w[c0].end(), w[c0 + 1].begin(), w[c0 + 1].end());
      for (int t = c0 + 1; t < c1; ++t) w[t] = std::move(w[t + 1]);
      w[c1].clear();
    }
  }
}

struct MultiGpuEval {
  int nGpus = 0;
  TrackHeader th{};
  sim1636_cuda::Tuning1636 tun{};
  struct Dev {
    int id = 0;
    sim1636_cuda::Triangle* dTris = nullptr;
    int32_t *dCO = nullptr, *dCC = nullptr, *dFT = nullptr;
    sim1636_cuda::RoutePt* dRt = nullptr;
    int32_t *dSOff = nullptr, *dSCnt = nullptr;
    sim1636_cuda::EdgeEvent* dSEv = nullptr;
    AccSnapGPU* dSAcc = nullptr;
    int32_t sN = 0;
    // Reusable scratch buffers
    EvoCandDesc* dDesc = nullptr;
    int32_t *dCOff = nullptr, *dCCnt = nullptr;
    sim1636_cuda::EdgeEvent* dCEv = nullptr;
    EvoOut* dOut = nullptr;
    size_t capDesc = 0, capTicks = 0, capEv = 0;
  };
  std::vector<Dev> devs;

  void init(const Sim1636& sim, int maxGpus = 0) {
    CUDA_CHECK(cudaGetDeviceCount(&nGpus));
    if (maxGpus > 0 && maxGpus < nGpus) nGpus = maxGpus;
    th = { (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY,
           sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(),
           sim.track.trackLength, 0.f };
    std::memcpy(&tun, &sim.tun, sizeof(tun));
    devs.resize(nGpus);
    for (int g = 0; g < nGpus; ++g) {
      CUDA_CHECK(cudaSetDevice(g));
      devs[g].id = g;
      auto up = [&](const void* src, size_t b) {
        void* p = nullptr;
        CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(16, b)));
        CUDA_CHECK(cudaMemcpy(p, src, b, cudaMemcpyHostToDevice));
        return p;
      };
      devs[g].dTris = (sim1636_cuda::Triangle*)up(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
      devs[g].dCO   = (int32_t*)up(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * 4);
      devs[g].dCC   = (int32_t*)up(sim.track.cellCounts.data(), sim.track.cellCounts.size() * 4);
      devs[g].dFT   = (int32_t*)up(sim.track.flatTris.data(), sim.track.flatTris.size() * 4);
      devs[g].dRt   = (sim1636_cuda::RoutePt*)up(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));
    }
  }

  void uploadSeed(const Sim1636& sim, const KartState& initS, const TickVec& seed) {
    int32_t N = (int32_t)seed.size();
    std::vector<int32_t> off(N), cnt(N);
    std::vector<EdgeEvent> ev;
    std::vector<AccSnapGPU> acc(N);
    KartState s = initS;
    int32_t tot = 0;
    for (int t = 0; t < N; ++t) {
      acc[t] = { (uint8_t)(s.leftHeld ? 1 : 0), (uint8_t)(s.rightHeld ? 1 : 0),
                 (uint8_t)(s.rawDriftHeld ? 1 : 0), s.rawSteer, s.forwardSource, 0 };
      off[t] = tot; cnt[t] = (int32_t)seed[t].size(); tot += cnt[t];
      ev.insert(ev.end(), seed[t].begin(), seed[t].end());
      sim.stepTick(s, seed[t].data(), (int)seed[t].size());
    }
    for (int g = 0; g < nGpus; ++g) {
      CUDA_CHECK(cudaSetDevice(g));
      if (devs[g].dSOff) { cudaFree(devs[g].dSOff); cudaFree(devs[g].dSCnt); cudaFree(devs[g].dSEv); cudaFree(devs[g].dSAcc); }
      auto up = [&](const void* src, size_t b) {
        void* p = nullptr;
        CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(16, b)));
        if (b > 0) CUDA_CHECK(cudaMemcpy(p, src, b, cudaMemcpyHostToDevice));
        return p;
      };
      devs[g].dSOff = (int32_t*)up(off.data(), N * 4);
      devs[g].dSCnt = (int32_t*)up(cnt.data(), N * 4);
      devs[g].dSEv  = (sim1636_cuda::EdgeEvent*)up(ev.data(), ev.size() * sizeof(EdgeEvent));
      devs[g].dSAcc = (AccSnapGPU*)up(acc.data(), N * sizeof(AccSnapGPU));
      devs[g].sN    = N;
    }
  }

  void evalBatch(const KartState& startState, int tStart, int maxTicks, int refStopTick,
                 const std::vector<TickVec>& cands, const std::vector<int>& tailStarts,
                 std::vector<EvoOut>& results) {
    int B = (int)cands.size();
    results.resize(B);
    if (B == 0) return;
    int perG = (B + nGpus - 1) / nGpus;
    std::vector<std::thread> ths;
    for (int g = 0; g < nGpus; ++g) {
      int i0 = g * perG;
      int i1 = std::min(B, i0 + perG);
      if (i0 >= i1) continue;
      ths.emplace_back([&, g, i0, i1]() {
        CUDA_CHECK(cudaSetDevice(g));
        auto& d = devs[g];
        int nC = i1 - i0;
        std::vector<EvoCandDesc> hDesc(nC);
        std::vector<int32_t> hOff, hCnt;
        std::vector<EdgeEvent> hEv;
        hOff.reserve((size_t)nC * 512);
        hCnt.reserve((size_t)nC * 512);
        hEv.reserve((size_t)nC * 512);

        for (int i = 0; i < nC; ++i) {
          const TickVec& w = cands[i0 + i];
          int32_t tBase = (int32_t)hOff.size();
          int32_t eBase = (int32_t)hEv.size();
          int32_t localOff = 0;
          for (size_t k = 0; k < w.size(); ++k) {
            hOff.push_back(localOff);
            hCnt.push_back((int32_t)w[k].size());
            localOff += (int32_t)w[k].size();
            hEv.insert(hEv.end(), w[k].begin(), w[k].end());
          }
          hDesc[i] = { tBase, (int32_t)w.size(), eBase, tailStarts[i0 + i] };
        }

        if ((size_t)nC > d.capDesc) {
          if (d.dDesc) { cudaFree(d.dDesc); cudaFree(d.dOut); }
          d.capDesc = (size_t)nC * 2;
          CUDA_CHECK(cudaMalloc(&d.dDesc, d.capDesc * sizeof(EvoCandDesc)));
          CUDA_CHECK(cudaMalloc(&d.dOut, d.capDesc * sizeof(EvoOut)));
        }
        if (hOff.size() > d.capTicks) {
          if (d.dCOff) { cudaFree(d.dCOff); cudaFree(d.dCCnt); }
          d.capTicks = std::max<size_t>(hOff.size() * 2, 65536);
          CUDA_CHECK(cudaMalloc(&d.dCOff, d.capTicks * 4));
          CUDA_CHECK(cudaMalloc(&d.dCCnt, d.capTicks * 4));
        }
        if (hEv.size() > d.capEv) {
          if (d.dCEv) cudaFree(d.dCEv);
          d.capEv = std::max<size_t>(hEv.size() * 2, 65536);
          CUDA_CHECK(cudaMalloc(&d.dCEv, d.capEv * sizeof(EdgeEvent)));
        }

        CUDA_CHECK(cudaMemcpy(d.dDesc, hDesc.data(), nC * sizeof(EvoCandDesc), cudaMemcpyHostToDevice));
        if (!hOff.empty()) {
          CUDA_CHECK(cudaMemcpy(d.dCOff, hOff.data(), hOff.size() * 4, cudaMemcpyHostToDevice));
          CUDA_CHECK(cudaMemcpy(d.dCCnt, hCnt.data(), hCnt.size() * 4, cudaMemcpyHostToDevice));
        }
        if (!hEv.empty()) {
          CUDA_CHECK(cudaMemcpy(d.dCEv, hEv.data(), hEv.size() * sizeof(EdgeEvent), cudaMemcpyHostToDevice));
        }

        sim1636_cuda::KartState ks{};
        std::memcpy(&ks, &startState, sizeof(ks));
        EvoParams ep{ nC, tStart, maxTicks, th.trackLength * 2.f, refStopTick, 0, 0, 0 };
        int blk = 128;
        int grd = (nC + blk - 1) / blk;
        sim1636_cuda::eval_window_batch<<<grd, blk>>>(
          th, tun, d.dTris, d.dCO, d.dCC, d.dFT, d.dRt, ks,
          d.dDesc, d.dCOff, d.dCCnt, d.dCEv,
          d.dSOff, d.dSCnt, d.dSEv, d.dSAcc, d.sN, ep, d.dOut);
        CUDA_CHECK(cudaDeviceSynchronize());
        CUDA_CHECK(cudaMemcpy(&results[i0], d.dOut, nC * sizeof(EvoOut), cudaMemcpyDeviceToHost));
      });
    }
    for (auto& thrd : ths) thrd.join();
  }
};

// CPU 0-ULP verifier & publisher! Returns verified exactFinishMs (or 1e9 if invalid).
static double verifyAndMaybeSaveCPU(
    const Sim1636& sim, const KartState& initS, const TickVec& prefix, int tStart,
    const TickVec& win, int tailStartT, const TickVec& seed, const std::vector<AccSnapGPU>& seedAcc,
    double& bestExact, TickVec& bestChamp, const std::string& outPath, const char* tag) {
  TickVec full;
  full.reserve(tStart + win.size() + (tailStartT >= 0 ? (seed.size() - tailStartT) : 0) + 16);
  for (int t = 0; t < tStart; ++t) full.push_back(prefix[t]);
  for (const auto& tk : win) full.push_back(tk);

  KartState s = initS;
  float prevP = s.progress;
  const float L2 = sim.track.trackLength * 2.f;

  for (size_t t = 0; t < full.size(); ++t) {
    sim.stepTick(s, full[t].data(), (int)full[t].size());
    if (s.hardCrashes > 0) return 1e9;
    if (s.finished) {
      double dp = std::max(0.01f, s.progress - prevP);
      double ex = (double)s.finishMs - (std::max(0.f, s.progress - L2) / dp) * 8.0;
      full.resize(t + 1);
      if (ex < bestExact - 1e-4) {
        bestExact = ex;
        bestChamp = full;
        saveJson(outPath, bestChamp, bestExact, s.finishMs);
        std::printf("  🏆 [%s] NEW 0-ULP VERIFIED RECORD! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u ticks=%zu -> %s\n",
          tag, s.finishMs, s.lap1Ms, s.finishMs - s.lap1Ms, bestExact, s.resultCrashCount, bestChamp.size(), outPath.c_str());
        std::fflush(stdout);
      }
      return ex;
    }
    prevP = s.progress;
  }

  if (tailStartT >= 0 && tailStartT < (int)seed.size()) {
    for (int dt = tailStartT; dt < (int)seed.size() + 60; ++dt) {
      std::vector<EdgeEvent> tk;
      if (dt == tailStartT) tk = reconcileEdges(s, seedAcc[dt]);
      if (dt < (int)seed.size()) tk.insert(tk.end(), seed[dt].begin(), seed[dt].end());
      else if (s.forwardSource == 0) tk.push_back({2, 1});
      full.push_back(tk);
      sim.stepTick(s, tk.data(), (int)tk.size());
      if (s.hardCrashes > 0) return 1e9;
      if (s.finished) {
        double dp = std::max(0.01f, s.progress - prevP);
        double ex = (double)s.finishMs - (std::max(0.f, s.progress - L2) / dp) * 8.0;
        if (ex < bestExact - 1e-4) {
          bestExact = ex;
          bestChamp = full;
          saveJson(outPath, bestChamp, bestExact, s.finishMs);
          std::printf("  🏆 [%s] NEW 0-ULP VERIFIED RECORD! finishMs=%d (L1=%d/L2=%d) exact=%.4fms cr=%u ticks=%zu -> %s\n",
            tag, s.finishMs, s.lap1Ms, s.finishMs - s.lap1Ms, bestExact, s.resultCrashCount, bestChamp.size(), outPath.c_str());
          std::fflush(stdout);
        }
        return ex;
      }
      prevP = s.progress;
    }
  }
  return 1e9;
}

static float stateLockLoss(const EvoOut& o, const KartState& tgt, bool bonusEx) {
  float dx = o.endPos.x - tgt.pos.x, dy = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
  float posE = std::sqrt(dx * dx + dz * dz) + 0.5f * std::fabs(dy);
  float dvx = o.endVel.x - tgt.vel.x, dvy = o.endVel.y - tgt.vel.y, dvz = o.endVel.z - tgt.vel.z;
  float velE = std::sqrt(dvx * dvx + dvz * dvz) + 0.3f * std::fabs(dvy);
  float dfx = o.endFwd.x - tgt.forward.x, dfz = o.endFwd.z - tgt.forward.z;
  float fwdE = std::sqrt(dfx * dfx + dfz * dfz);
  float yawE = std::fabs(o.endAngVy - tgt.angVel.y);
  int tgtSl = Sim1636::nitroCount(tgt);
  float slPen = o.endSl < tgtSl ? (tgtSl - o.endSl) * 80.f : 0.f;
  float gPen = std::max(0.f, tgt.committedGauge - o.endGauge) * 0.008f;
  float exPen = bonusEx ? (-std::max(0.f, o.endEx - tgt.instantGauge) * 0.03f + std::max(0.f, tgt.instantGauge - o.endEx) * 0.05f)
                        : std::max(0.f, tgt.instantGauge - o.endEx - 15.f) * 0.02f;
  float stPen = (o.endPhysState != tgt.physicsState) ? 8.0f : (std::fabs((float)(o.endStateRem - tgt.stateRemainingMs)) * 0.015f);
  float drPen = ((o.endDr != 0) != tgt.drifting) ? 6.0f : 0.f;
  return posE * 12.f + velE * 2.5f + fwdE * 25.f + yawE * 3.0f + slPen + gPen + exPen + stPen + drPen;
}

int main(int argc, char** argv) {
  std::string seedPath = "experiments/highway/native/cuda_v61_ticks.bin";
  std::string outPath = "/workspace/best_asym1636.trajectory.json";
  int B = 32768, maxGpus = 0, gensPerStage = 240, cpuThreads = 24;
  bool doSec10 = false, doUphill = false, doWallEx = false, doHorizon = false;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
    else if (a == "--gpus" && i + 1 < argc) maxGpus = std::atoi(argv[++i]);
    else if (a == "--gens" && i + 1 < argc) gensPerStage = std::atoi(argv[++i]);
    else if (a == "--cpu-threads" && i + 1 < argc) cpuThreads = std::max(1, std::atoi(argv[++i]));
    else if (a == "--sec10-migrate") doSec10 = true;
    else if (a == "--uphill-migrate") doUphill = true;
    else if (a == "--wallex-attack") doWallEx = true;
    else if (a == "--horizon-sweep") doHorizon = true;
    else if (a == "--all") { doSec10 = doUphill = doWallEx = doHorizon = true; }
  }
  if (!doSec10 && !doUphill && !doWallEx && !doHorizon) {
    doSec10 = doUphill = doWallEx = doHorizon = true;
  }

  Sim1636 sim;
  KartState initS{};
  std::vector<RefCheck> checks;
  if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
      !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, checks)) {
    std::fprintf(stderr, "Failed to load track/scene_meta!\n");
    return 1;
  }

  TickVec champ = loadBin(seedPath);
  const float L2 = sim.track.trackLength * 2.f;

  auto buildTrace = [&](const TickVec& tr, std::vector<KartState>& ckpts, std::vector<AccSnapGPU>& acc, double& exactOut) {
    ckpts.resize(tr.size() + 1);
    acc.resize(tr.size());
    KartState s = initS;
    float prevP = s.progress;
    exactOut = 1e9;
    for (size_t t = 0; t < tr.size(); ++t) {
      ckpts[t] = s;
      acc[t] = { (uint8_t)(s.leftHeld ? 1 : 0), (uint8_t)(s.rightHeld ? 1 : 0),
                 (uint8_t)(s.rawDriftHeld ? 1 : 0), s.rawSteer, s.forwardSource, 0 };
      sim.stepTick(s, tr[t].data(), (int)tr[t].size());
      if (s.finished && exactOut > 1e8) {
        double dp = std::max(0.01f, s.progress - prevP);
        exactOut = (double)s.finishMs - (std::max(0.f, s.progress - L2) / dp) * 8.0;
      }
      prevP = s.progress;
    }
    ckpts[tr.size()] = s;
  };

  std::vector<KartState> ckpts;
  std::vector<AccSnapGPU> seedAcc;
  double bestExact = 1e9;
  buildTrace(champ, ckpts, seedAcc, bestExact);
  std::printf("=== CUDA Asymmetry & Horizon Surgical Optimizer ===\n");
  std::printf("Loaded seed %s: ticks=%zu finishMs=%d (L1=%d/L2=%d) exact=%.4fms hc=%d cr=%u\n",
    seedPath.c_str(), champ.size(), ckpts.back().finishMs, ckpts.back().lap1Ms,
    ckpts.back().finishMs - ckpts.back().lap1Ms, bestExact, ckpts.back().hardCrashes, ckpts.back().resultCrashCount);

  MultiGpuEval gpu;
  gpu.init(sim, maxGpus);
  gpu.uploadSeed(sim, initS, champ);
  std::printf("Initialized %d CUDA GPU(s), batch B=%d/gen\n\n", gpu.nGpus, B);
  std::fflush(stdout);

  uint64_t globalSalt = 0x51ed270b3a9c4d17ULL;
  auto parallelFill = [&](int total, auto&& fn) {
    int nt = std::min(cpuThreads, total);
    int chunk = (total + nt - 1) / nt;
    uint64_t salt = (globalSalt += 0x9e3779b97f4a7c15ULL);
    std::vector<std::thread> ths;
    ths.reserve(nt);
    for (int ti = 0; ti < nt; ++ti) {
      int i0 = ti * chunk;
      int i1 = std::min(total, i0 + chunk);
      if (i0 >= i1) continue;
      ths.emplace_back([&, ti, i0, i1, salt]() {
        Rng trng{ salt ^ ((uint64_t)(ti + 1) * 0xbf58476d1ce4e5b9ULL) };
        for (int idx = i0; idx < i1; ++idx) fn(idx, trng);
      });
    }
    for (auto& t : ths) t.join();
  };

  Rng rng{ 0x51ed270b3a9c4d17ULL };

  // Helper: 12D State-Lock Surgery + Full-Horizon Crash-Walking Closure!
  auto runSurgicalLock = [&](const char* label, int tStart, int tTarget, int gain,
                             const std::vector<TickVec>& initSeeds, bool bonusEx, bool allowEx, int lockGens) {
    int newLen = (tTarget - tStart) - gain;
    if (newLen < 32 || tTarget >= (int)champ.size()) return;
    std::printf("--- [%s] tStart=%d -> tTarget=%d (origLen=%d, newLen=%d, gain=%d = -%dms, allowEx=%d) ---\n",
      label, tStart, tTarget, tTarget - tStart, newLen, gain, gain * 8, (int)allowEx);
    std::fflush(stdout);

    const int K_ELITE = 64;
    std::vector<TickVec> elites = initSeeds;
    for (auto& e : elites) e.resize(newLen);
    if (elites.empty()) {
      TickVec baseSlice(champ.begin() + tStart, champ.begin() + tTarget);
      for (int c = 0; c < 16; ++c) {
        int cut = 10 + (c * std::max(1, (tTarget - tStart - 20))) / 16;
        elites.push_back(compressSlice(baseSlice, cut, gain));
      }
    }

    std::vector<TickVec> batch(B);
    std::vector<int> noTail(B, -1);
    std::vector<EvoOut> outs;
    float bestLoss = 1e9f;

    for (int gen = 0; gen < lockGens; ++gen) {
      parallelFill(B, [&](int i, Rng& trng) {
        if (i < (int)elites.size()) {
          batch[i] = elites[i];
        } else {
          batch[i] = elites[i % elites.size()];
          int nM = (i % 5 == 0) ? trng.ri(4, 12) : trng.ri(1, 4);
          int mS = (gen < lockGens / 2) ? 18 : 6;
          mutateWindow(batch[i], trng, 2, newLen - 2, nM, mS, true, false, allowEx);
        }
      });
      gpu.evalBatch(ckpts[tStart], tStart, newLen, newLen, batch, noTail, outs);

      struct Sc { float loss; int idx; };
      std::vector<Sc> scs;
      scs.reserve(B);
      for (int i = 0; i < B; ++i) {
        if (outs[i].crashTick < 999999) continue;
        float l = stateLockLoss(outs[i], ckpts[tTarget], bonusEx);
        scs.push_back({ l, i });
      }
      if (scs.empty()) continue;
      std::sort(scs.begin(), scs.end(), [](const Sc& a, const Sc& b) { return a.loss < b.loss; });
      if (scs[0].loss < bestLoss) {
        bestLoss = scs[0].loss;
        const auto& bo = outs[scs[0].idx];
        float posD = std::hypot(bo.endPos.x - ckpts[tTarget].pos.x, bo.endPos.z - ckpts[tTarget].pos.z);
        if (gen % 40 == 0 || bestLoss < 18.f) {
          std::printf("  [%s g=%d] gen %3d/%d | lockLoss=%.3f posErr=%.3fm spd=%.1f(%.1f) ex=%.0f(%.0f) sl=%d(%d)\n",
            label, gain, gen, lockGens, bestLoss, posD, bo.endSpeedKmh, ckpts[tTarget].cachedDisplaySpeedKmh,
            bo.endEx, ckpts[tTarget].instantGauge, bo.endSl, Sim1636::nitroCount(ckpts[tTarget]));
          std::fflush(stdout);
        }
      }

      std::vector<TickVec> nextE;
      int lim = std::min((int)scs.size(), K_ELITE);
      for (int k = 0; k < lim; ++k) nextE.push_back(batch[scs[k].idx]);
      elites = std::move(nextE);
    }

    // Full-Horizon Crash-Walking Closure (28 generations directly to 7543.081m, ZERO frozen tail!)
    int remChampLen = (int)champ.size() - tTarget;
    int fullWinLen = newLen + remChampLen + 20;
    struct WalkCand { TickVec w; int crashRelT; float prog; };
    std::vector<TickVec> cleanWalk;
    std::vector<WalkCand> crashWalk;

    // Build initial full-tail candidates with exact seam reconciliation at newLen!
    for (int k = 0; k < std::min((int)elites.size(), 32); ++k) {
      KartState sEnd = ckpts[tStart];
      bool ok = true;
      for (int t = 0; t < newLen; ++t) {
        sim.stepTick(sEnd, elites[k][t].data(), (int)elites[k][t].size());
        if (sEnd.hardCrashes > 0) { ok = false; break; }
      }
      if (!ok) continue;
      TickVec w = elites[k];
      w.reserve(fullWinLen);
      std::vector<EdgeEvent> seam = reconcileEdges(sEnd, seedAcc[tTarget]);
      seam.insert(seam.end(), champ[tTarget].begin(), champ[tTarget].end());
      w.push_back(std::move(seam));
      for (int t = tTarget + 1; t < (int)champ.size(); ++t) w.push_back(champ[t]);
      w.resize(fullWinLen);
      crashWalk.push_back({ std::move(w), newLen + 80, 0.f });
    }

    if (!crashWalk.empty()) {
      std::vector<TickVec> cBatch(B);
      const int WALK_GENS = 30;
      for (int wg = 0; wg < WALK_GENS; ++wg) {
        int nClean = (int)cleanWalk.size();
        int cleanShare = nClean > 0 ? (B / 2) : 0;
        parallelFill(B, [&](int i, Rng& trng) {
          if (i < nClean && i < 16) {
            cBatch[i] = cleanWalk[i];
          } else if (i < cleanShare) {
            cBatch[i] = cleanWalk[i % nClean];
            int lo = std::max(2, newLen - 80);
            int hi = std::min(fullWinLen - 2, lo + trng.ri(200, std::max(220, fullWinLen - lo)));
            mutateWindow(cBatch[i], trng, lo, hi, trng.ri(1, 4), 8, (i % 3 == 0), false, false);
          } else {
            const auto& cw = crashWalk[(i - cleanShare) % crashWalk.size()];
            cBatch[i] = cw.w;
            if (wg > 0 || i >= (int)crashWalk.size()) {
              int cLo = std::max(2, cw.crashRelT - 190);
              int cHi = std::min(fullWinLen - 2, cw.crashRelT + 18);
              mutateWindow(cBatch[i], trng, cLo, cHi, trng.ri(2, 8), 14, (i % 3 == 0), false, false);
            }
          }
        });
        gpu.evalBatch(ckpts[tStart], tStart, fullWinLen, 0, cBatch, noTail, outs);

        struct FSc { float ex; int idx; };
        std::vector<FSc> fins;
        struct CSc { float prog; int idx; int relT; };
        std::vector<CSc> crs;
        for (int i = 0; i < B; ++i) {
          if (outs[i].finishMs > 0 && outs[i].crashTick == 999999) {
            fins.push_back({ outs[i].exactFinishMs, i });
          } else if (outs[i].crashTick < 999999) {
            crs.push_back({ outs[i].crashProgress, i, std::max(4, outs[i].crashTick - tStart) });
          }
        }
        std::sort(fins.begin(), fins.end(), [](const FSc& a, const FSc& b) { return a.ex < b.ex; });
        std::sort(crs.begin(), crs.end(), [](const CSc& a, const CSc& b) { return a.prog > b.prog; });

        if (!fins.empty()) {
          if (fins[0].ex < (float)bestExact - 1e-4f) {
            double prevBest = bestExact;
            verifyAndMaybeSaveCPU(sim, initS, champ, tStart, cBatch[fins[0].idx], -1, champ, seedAcc, bestExact, champ, outPath, label);
            if (bestExact < prevBest - 1e-4) {
              buildTrace(champ, ckpts, seedAcc, bestExact);
              gpu.uploadSeed(sim, initS, champ);
              return;
            }
          }
          cleanWalk.clear();
          for (int k = 0; k < std::min((int)fins.size(), 32); ++k) cleanWalk.push_back(cBatch[fins[k].idx]);
        }
        if (!crs.empty()) {
          crashWalk.clear();
          for (int k = 0; k < std::min((int)crs.size(), 32); ++k) {
            crashWalk.push_back({ cBatch[crs[k].idx], crs[k].relT, crs[k].prog });
          }
        }
        if (wg % 6 == 0 || wg == WALK_GENS - 1) {
          std::printf("    -> [%s g=%d] walk %2d/%d | clean=%zu/%d bestGpu=%.4fms maxCrashProg=%.1fm\n",
            label, gain, wg, WALK_GENS, fins.size(), B, fins.empty() ? 999999.f : fins[0].ex, crs.empty() ? 0.f : crs[0].prog);
          std::fflush(stdout);
        }
      }
    }
  };

  // =========================================================================
  // ATTACK 1: Lap-2 Sec 10 (-63.18ms) -> Lap-1 Sec 10 + Cross-Lap Bridge!
  // =========================================================================
  if (doSec10 && champ.size() >= 11260) {
    // Locate exact Lap 1 & Lap 2 DUAL activation around sMod=3381m (~t=5125 & ~t=10700)
    int tL1 = 5120, tL2 = 10695;
    int tEndL1 = 6811; // CHG_ON Turn 2 Lap 2!
    std::vector<TickVec> seeds;
    for (int g = 6; g >= 1; --g) {
      int targetLen = (tEndL1 - tL1) - g;
      seeds.clear();
      // Construct Donor Hybrid: Lap 2 Sec 10 [10695 .. 11245] (550 ticks, early Nitro@3651m + Dual@3738m!)
      // followed by Lap 2 Turn 1-2 [5690 .. 6811], removing the now-redundant Nitro@5806 (already fired at 3651m!)
      for (int spliceOff = -15; spliceOff <= 15; spliceOff += 5) {
        int l2Len = 545 + spliceOff;
        if (tL2 + l2Len >= (int)champ.size()) continue;
        TickVec hyb;
        hyb.insert(hyb.end(), champ.begin() + tL2, champ.begin() + tL2 + l2Len);
        int resumeT = tL1 + l2Len + g; // shifted earlier by gain!
        for (int t = resumeT; t < tEndL1 && (int)hyb.size() < targetLen; ++t) {
          std::vector<EdgeEvent> tk;
          for (auto e : champ[t]) {
            // Strip old delayed Tank #A Nitro at t~5806 and its Dual arm at t~5922!
            if ((t >= 5785 && t <= 5945) && (e.action == 5 || e.action == 2)) continue;
            tk.push_back(e);
          }
          hyb.push_back(tk);
        }
        hyb.resize(targetLen);
        seeds.push_back(hyb);
      }
      // Also include compressed native Lap 1 slices!
      TickVec nat(champ.begin() + tL1, champ.begin() + tEndL1);
      for (int c = 0; c < 8; ++c) {
        seeds.push_back(compressSlice(nat, 40 + c * 180, g));
      }
      runSurgicalLock("SEC10-MIGRATE", tL1, tEndL1, g, seeds, false, false, gensPerStage);
    }
  }

  // =========================================================================
  // ATTACK 2: Lap-2 44d1 Uphill Non-Overlapping SB -> Lap-1 Uphill!
  // =========================================================================
  if (doUphill && champ.size() >= 8500) {
    // Lap 1 t=1418..2887 (1469 ticks) vs Lap 2 t=6996..8458 (1462 ticks — 7 ticks shorter!)
    int tL1 = 1418, tEndL1 = 2887;
    for (int g = 3; g >= 1; --g) {
      int targetLen = (tEndL1 - tL1) - g;
      std::vector<TickVec> seeds;
      // 1) Direct Lap-2 44d1 donor [6996 .. 6996 + targetLen]
      for (int off = -4; off <= 4; off += 2) {
        int s0 = 6996 + off;
        if (s0 > 0 && s0 + targetLen <= (int)champ.size()) {
          seeds.emplace_back(champ.begin() + s0, champ.begin() + s0 + targetLen);
        }
      }
      // 2) Lap-1 native with t=1954 overlap short-boost removed & 1983/2045/2107 shifted -1..-2 + compressed!
      TickVec nat(champ.begin() + tL1, champ.begin() + tEndL1);
      int idx1954 = 1954 - tL1;
      if (idx1954 >= 0 && idx1954 < (int)nat.size()) {
        for (int sft = -2; sft <= 1; ++sft) {
          TickVec mod = nat;
          for (int dt = -3; dt <= 3; ++dt) {
            int k = idx1954 + dt;
            if (k >= 0 && k < (int)mod.size()) {
              std::vector<EdgeEvent> cl;
              for (auto e : mod[k]) if (e.action != 2) cl.push_back(e);
              mod[k] = cl;
            }
          }
          seeds.push_back(compressSlice(mod, idx1954 + sft * 15, g));
        }
      }
      runSurgicalLock("UPHILL-44D1-L1", tL1, tEndL1, g, seeds, false, true, gensPerStage);
    }
  }

  // =========================================================================
  // ATTACK 3: Charger #1 & #4 Outer-Wall +249.6 Free Delayed Wall-EX!
  // =========================================================================
  if (doWallEx && champ.size() >= 8600) {
    // Lap 1 Charger #1 active t=1231..1606 -> uphill EX_ON @ 1757 -> lock @ 2887
    for (int g = 4; g >= 1; --g) {
      std::vector<TickVec> seeds;
      TickVec nat1(champ.begin() + 1420, champ.begin() + 2887);
      for (int c = 0; c < 12; ++c) seeds.push_back(compressSlice(nat1, 60 + c * 90, g));
      runSurgicalLock("WALLEX-CHG1-L1", 1420, 2887, g, seeds, true, true, gensPerStage);
    }
    // Lap 2 Charger #4 active t=6811..7186 -> uphill EX_ON @ 7326 -> lock @ 8458
    for (int g = 4; g >= 1; --g) {
      std::vector<TickVec> seeds;
      TickVec nat2(champ.begin() + 7000, champ.begin() + 8458);
      for (int c = 0; c < 12; ++c) seeds.push_back(compressSlice(nat2, 60 + c * 90, g));
      runSurgicalLock("WALLEX-CHG4-L2", 7000, 8458, g, seeds, true, true, gensPerStage);
    }
  }

  // =========================================================================
  // ATTACK 4: Progressive-Horizon Direct-Finish Dual-Pool Optimizer (Zero Frozen Tail!)
  // =========================================================================
  if (doHorizon) {
    std::vector<int> starts = { 10350, 9600, 8450, 6990, 5650, 5100, 3200, 1400, 0 };
    for (int t0 : starts) {
      if (t0 >= (int)champ.size() - 80) continue;
      int winLen = (int)champ.size() - t0 + 24;
      std::printf("=== [HORIZON-DIRECT] t0=%d .. FINISH (len=%d, curBest=%.4fms) ===\n", t0, winLen, bestExact);
      std::fflush(stdout);

      const int K_CLEAN = 48;
      const int K_CRASH = 32;
      TickVec seedWin(champ.begin() + t0, champ.end());
      seedWin.resize(winLen);

      std::vector<TickVec> cleanPool(1, seedWin);
      struct CrashCand { TickVec w; int crashRelT; float prog; };
      std::vector<CrashCand> crashPool;

      // Seed aggressive 1..3 tick compressions into initial explorer pool
      for (int g = 1; g <= 3; ++g) {
        for (int c = 0; c < 12; ++c) {
          int cut = 12 + (c * std::max(1, (int)seedWin.size() - 60)) / 12;
          TickVec cw = compressSlice(seedWin, cut, g);
          cw.resize(winLen);
          crashPool.push_back({ std::move(cw), std::min(winLen - 4, cut + 120), 0.f });
        }
      }

      std::vector<TickVec> batch(B);
      std::vector<int> noTail(B, -1);
      std::vector<EvoOut> outs;

      for (int gen = 0; gen < gensPerStage; ++gen) {
        int halfB = (crashPool.empty()) ? B : (B * 65 / 100);
        parallelFill(B, [&](int i, Rng& trng) {
          if (i < (int)cleanPool.size() && i < 16) {
            batch[i] = cleanPool[i];
          } else if (i < halfB) {
            batch[i] = cleanPool[i % cleanPool.size()];
            int subLo = 2, subHi = winLen - 2;
            if (winLen > 500 && (i % 3 != 0)) {
              subLo = trng.ri(2, std::max(2, winLen - 380));
              subHi = std::min(winLen - 2, subLo + trng.ri(180, 480));
            }
            mutateWindow(batch[i], trng, subLo, subHi, trng.ri(1, 5), (i % 2 == 0 ? 4 : 14), (i % 3 == 0), (i % 4 == 0), (i % 6 == 0));
          } else {
            const auto& cc = crashPool[(i - halfB) % crashPool.size()];
            batch[i] = cc.w;
            int cLo = std::max(2, cc.crashRelT - 180);
            int cHi = std::min(winLen - 2, cc.crashRelT + 18);
            mutateWindow(batch[i], trng, cLo, cHi, trng.ri(2, 8), 16, true, false, false);
          }
        });

        gpu.evalBatch(ckpts[t0], t0, winLen, 0, batch, noTail, outs);

        struct FinSc { float ex; int idx; };
        std::vector<FinSc> fins;
        std::vector<CrashCand> nextCrash;
        for (int i = 0; i < B; ++i) {
          if (outs[i].finishMs > 0 && outs[i].crashTick == 999999) {
            fins.push_back({ outs[i].exactFinishMs, i });
          } else if (outs[i].crashTick < 999999 && outs[i].crashProgress > ckpts[t0].progress + 80.f) {
            nextCrash.push_back({ {}, outs[i].crashTick - t0, outs[i].crashProgress });
            // Temporarily store index in crashRelT high bits? Cleaner: keep index struct!
          }
        }
        std::sort(fins.begin(), fins.end(), [](const FinSc& a, const FinSc& b) { return a.ex < b.ex; });

        if (!fins.empty()) {
          if (fins[0].ex < (float)bestExact - 1e-4f) {
            double prevBest = bestExact;
            verifyAndMaybeSaveCPU(sim, initS, champ, t0, batch[fins[0].idx], -1, champ, seedAcc, bestExact, champ, outPath, "HORIZON-DIRECT");
            if (bestExact < prevBest - 1e-4) {
              buildTrace(champ, ckpts, seedAcc, bestExact);
              gpu.uploadSeed(sim, initS, champ);
            }
          }
          std::vector<TickVec> nextClean;
          for (int k = 0; k < std::min((int)fins.size(), K_CLEAN); ++k) {
            // Deduplicate identical exactFinishMs slightly to keep diversity
            if (nextClean.size() >= 8 && std::fabs(fins[k].ex - fins[k - 1].ex) < 1e-6f && (k % 3 != 0)) continue;
            nextClean.push_back(batch[fins[k].idx]);
          }
          if (!nextClean.empty()) cleanPool = std::move(nextClean);
        }

        // Rebuild top K_CRASH farthest crash explorers
        struct CrIdx { float prog; int idx; int relT; };
        std::vector<CrIdx> crs;
        for (int i = halfB; i < B; ++i) {
          if (outs[i].crashTick < 999999) {
            crs.push_back({ outs[i].crashProgress, i, std::max(4, outs[i].crashTick - t0) });
          }
        }
        std::sort(crs.begin(), crs.end(), [](const CrIdx& a, const CrIdx& b) { return a.prog > b.prog; });
        crashPool.clear();
        for (int k = 0; k < std::min((int)crs.size(), K_CRASH); ++k) {
          crashPool.push_back({ batch[crs[k].idx], crs[k].relT, crs[k].prog });
        }
        // Always inject fresh compressed variants from latest best clean trajectory!
        for (int g = 1; g <= 2; ++g) {
          int cut = rng.ri(10, std::max(12, winLen - 50));
          TickVec cw = compressSlice(cleanPool[0], cut, g);
          cw.resize(winLen);
          crashPool.push_back({ std::move(cw), std::min(winLen - 4, cut + 100), 0.f });
        }

        if (gen % 15 == 0 || gen == gensPerStage - 1) {
          std::printf("  [HORIZON t0=%5d] gen %3d/%d | clean=%5zu/%d bestExact=%.4fms | topCrashProg=%.1fm\n",
            t0, gen, gensPerStage, fins.size(), B, bestExact, crs.empty() ? 0.f : crs[0].prog);
          std::fflush(stdout);
        }
      }
    }
  }

  std::printf("\n=== Surgical Campaign Finished: bestExact=%.4fms ===\n", bestExact);
  return 0;
}
