/**
 * cuda_horizon1636.cu — Multi-GPU 4xRTX4090 Progressive-Horizon Crash-Guided Direct-Finish Optimizer
 *
 * Instead of forcing a rigid 12D exit lock at the end of a short sector, optimizes [t0 .. FINISH]
 * DIRECTLY on all 4 RTX 4090 GPUs with a Dual-Pool (Clean Finishers + Crash-Guided Explorers):
 *   1. Seeds aggressive -1/-2/-3/-4 tick compressions, nitro/dual-W shifts, tap@12 (when t0==0),
 *      and WR01..WR10 donor splices in the attack region [t0 .. t0 + attackLen].
 *   2. Any aggressive candidate that initially crashes downstream at `crashTick` is KEPT in the
 *      explorer pool and receives Crash-Guided Targeted Mutation inside [crashTick-140 .. crashTick+4],
 *      walking crashProgress straight to the finish line (7543.081m) in ~10-20 generations!
 *   3. Clean finishers receive both macro time-shaving attacks and micro-polish across [t0 .. FINISH].
 *   4. Sweeps t0 progressively backward from near-finish (9750) all the way to t0=0 (full 2 laps),
 *      immediately 0-ULP CPU-verifying and saving every new world record!
 *
 * Build on RunPod:
 *   nvcc -std=c++20 -O3 -arch=sm_89 --fmad=false -ftz=false -prec-div=true -prec-sqrt=true \
 *     -diag-suppress 1650 -I. experiments/highway/native/cuda/cuda_horizon1636.cu -o cuda_horizon1636 -lpthread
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
#include <sstream>
#include <string>
#include <thread>
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

#define CUDA_CHECK(call) do { \
  cudaError_t err = (call); \
  if (err != cudaSuccess) { \
    fprintf(stderr, "CUDA error at %s:%d: %s\n", __FILE__, __LINE__, cudaGetErrorString(err)); \
    exit(1); \
  } \
} while (0)

using TrackHeader = sim1636_cuda::TrackHeader;
using AccSnapGPU  = sim1636_cuda::AccSnapGPU;
using EvoParams   = sim1636_cuda::EvoParams;
using EvoCandDesc = sim1636_cuda::EvoCandDesc;
using EvoOut      = sim1636_cuda::EvoOut;

struct Rng {
  uint64_t x = 0x71d67fffeda60000ULL;
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline int ri(int a, int b) { return a + (int)(next() % (uint64_t)(b - a + 1)); }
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
  if (!ts.load(bp.c_str())) { fprintf(stderr, "Failed to load %s\n", bp.c_str()); exit(1); }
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
    "\"totalTicks\":%zu,\"finishMs\":%d,\"exactFinishMs\":%.3f,\"ticks\":[",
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

// Losslessly compress `src` by removing `gain` ticks at `cut`, keeping total length (padding tail empty)
static TickVec compressAt(const TickVec& src, int cut, int gain) {
  int L = (int)src.size();
  if (gain <= 0 || L < cut + gain + 4) return src;
  TickVec out(L);
  cut = std::clamp(cut, 2, L - gain - 3);
  for (int t = 0; t < L; ++t) {
    int nt = t;
    if (t >= cut + gain) nt = t - gain;
    else if (t >= cut) nt = cut;
    nt = std::clamp(nt, 0, L - 1);
    out[nt].insert(out[nt].end(), src[t].begin(), src[t].end());
  }
  return out;
}

// Safe localized mutation in [lo .. hi] inside window `w`
static void mutateRegion(TickVec& w, Rng& rng, int lo, int hi, int nMut, int maxShift, bool allowBoost, bool allowCompress) {
  int L = (int)w.size();
  lo = std::clamp(lo, 1, std::max(1, L - 4));
  hi = std::clamp(hi, lo + 2, L - 2);
  int span = hi - lo;
  if (span < 3) return;

  for (int m = 0; m < nMut; ++m) {
    int op = rng.ri(0, allowCompress ? 12 : 11);
    if (op < 5) {
      int t = rng.ri(lo, hi);
      if (w[t].empty()) continue;
      int j = rng.ri(0, (int)w[t].size() - 1);
      auto ev = w[t][j];
      if (!allowBoost && (ev.action == 5 || ev.action == 8 || ev.action == 2)) continue;
      int nt = std::clamp(t + rng.ri(-maxShift, maxShift), 1, L - 2);
      if (nt != t) {
        w[t].erase(w[t].begin() + j);
        w[nt].push_back(ev);
      }
    } else if (op < 8) {
      int bL = rng.ri(6, std::min(55, span));
      int s0 = rng.ri(lo, std::max(lo, hi - bL));
      int sh = (rng.ri(0, 1) == 0) ? -rng.ri(1, std::min(4, maxShift)) : rng.ri(1, std::min(4, maxShift));
      if (s0 + sh < 1 || s0 + bL + sh >= L - 1) continue;
      if (sh < 0) {
        for (int k = s0; k < s0 + bL; ++k) {
          std::vector<EdgeEvent> stay;
          for (auto e : w[k]) {
            if (!allowBoost && (e.action == 5 || e.action == 8 || e.action == 2)) stay.push_back(e);
            else w[k + sh].push_back(e);
          }
          w[k] = std::move(stay);
        }
      } else {
        for (int k = s0 + bL - 1; k >= s0; --k) {
          std::vector<EdgeEvent> stay;
          for (auto e : w[k]) {
            if (!allowBoost && (e.action == 5 || e.action == 8 || e.action == 2)) stay.push_back(e);
            else w[k + sh].push_back(e);
          }
          w[k] = std::move(stay);
        }
      }
    } else if (op < 10) {
      int t = rng.ri(lo, std::max(lo, hi - 3));
      uint8_t act = (uint8_t)rng.ri(0, 1);
      int dur = rng.ri(1, std::min(6, L - t - 2));
      w[t].push_back({act, 1});
      w[t + dur].push_back({act, 0});
    } else if (op == 10) {
      int t = rng.ri(lo, std::max(lo, hi - 3));
      int dur = rng.ri(1, std::min(4, L - t - 2));
      w[t].push_back({4, 1});
      w[t + dur].push_back({4, 0});
    } else if (op == 11 && allowBoost) {
      int t = rng.ri(lo, hi);
      w[t].push_back({2, 0});
      w[t].push_back({2, 1});
    } else if (op == 12 && allowCompress) {
      // Locally compress 1 or 2 ticks inside [lo..hi], shifting all downstream events earlier!
      int cut = rng.ri(lo, std::max(lo, hi - 4));
      int g = rng.ri(1, 2);
      w = compressAt(w, cut, g);
    }
  }
}

struct GpuDev {
  int id = 0;
  sim1636_cuda::Triangle* dTris = nullptr;
  int32_t *dCO = nullptr, *dCC = nullptr, *dFT = nullptr;
  sim1636_cuda::RoutePt* dRt = nullptr;
  int32_t *dSOff = nullptr, *dSCnt = nullptr;
  sim1636_cuda::EdgeEvent* dSEv = nullptr;
  AccSnapGPU* dSAcc = nullptr;
  int32_t sN = 0;
};

struct Cand {
  TickVec w;
  float exactFinishMs = 1e9f;
  float crashProgress = 0.f;
  int32_t crashTick = 999999;
  int32_t endPhysState = 0;
  bool clean = false;
  bool aggressive = false; // came from a compression/tap12/donor attack!
};

int main(int argc, char** argv) {
  std::string seedPath = "experiments/highway/native/wr00_ticks.bin";
  std::string outPath = "out_horizon_best.trajectory.json";
  std::string horizonsArg = "9750,8600,7600,6600,6050,4800,3600,2400,1200,0";
  int B = 8192, gensPerStage = 120, maxSecs = 600, passes = 2;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--horizons" && i + 1 < argc) horizonsArg = argv[++i];
    else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
    else if (a == "--gens" && i + 1 < argc) gensPerStage = std::atoi(argv[++i]);
    else if (a == "--secs" && i + 1 < argc) maxSecs = std::atoi(argv[++i]);
    else if (a == "--passes" && i + 1 < argc) passes = std::atoi(argv[++i]);
  }

  std::vector<int> horizons;
  {
    std::stringstream ss(horizonsArg);
    std::string tok;
    while (std::getline(ss, tok, ',')) if (!tok.empty()) horizons.push_back(std::atoi(tok.c_str()));
  }

  int nGpus = 0;
  CUDA_CHECK(cudaGetDeviceCount(&nGpus));

  Sim1636 sim;
  KartState initS{};
  std::vector<RefCheck> ch;
  sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin");
  loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, ch);
  const float L2 = sim.track.trackLength * 2.f;

  // Load donors
  const char* donorFiles[] = {
    "experiments/highway/native/wr01_ticks.bin",
    "experiments/highway/native/wr02_ticks.bin",
    "experiments/highway/native/wr03_ticks.bin",
    "experiments/highway/native/wr05_ticks.bin",
    "experiments/highway/native/wr10_ticks.bin"
  };
  struct Donor { TickVec ticks; std::vector<float> prog; };
  std::vector<Donor> donors;
  for (auto* df : donorFiles) {
    TickStream ts;
    if (!ts.load(df)) continue;
    Donor d; d.ticks.resize(ts.nTicks); d.prog.resize(ts.nTicks);
    KartState ds = initS;
    for (int t = 0; t < ts.nTicks; ++t) {
      d.ticks[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
      d.prog[t] = ds.progress;
      sim.stepTick(ds, d.ticks[t].data(), (int)d.ticks[t].size());
    }
    donors.push_back(std::move(d));
  }

  TickVec best = loadBin(seedPath);
  std::vector<KartState> bestCk;
  std::vector<AccSnapGPU> bestAcc;
  double bestEx = 1e9;
  int bestFinMs = 0, bestLap1Ms = 0;

  auto traceBest = [&]() {
    bestCk.resize(best.size());
    bestAcc.resize(best.size());
    KartState s = initS;
    bestEx = 1e9; bestFinMs = 0; bestLap1Ms = 0;
    for (size_t t = 0; t < best.size(); ++t) {
      bestCk[t] = s;
      bestAcc[t] = { (uint8_t)s.leftHeld, (uint8_t)s.rightHeld, (uint8_t)s.rawDriftHeld,
                     s.rawSteer, s.forwardSource, 0, 0, 0 };
      float pp = s.progress;
      sim.stepTick(s, best[t].data(), (int)best[t].size());
      if (s.finished && bestEx > 1e8) {
        bestFinMs = s.finishMs;
        bestLap1Ms = s.lap1Ms;
        bestEx = s.finishMs - (std::max(0.f, s.progress - L2) / std::max(0.01f, s.progress - pp)) * 8.0;
        best.resize(t + 1);
        bestCk.resize(t + 1);
        bestAcc.resize(t + 1);
        break;
      }
    }
  };
  traceBest();

  printf("CUDA Multi-GPU Progressive-Horizon Crash-Guided Optimizer (%d GPUs, B=%d, gens=%d, donors=%zu)\n",
         nGpus, B, gensPerStage, donors.size());
  printf("  Seed: %s | fin=%dms L1=%dms exact=%.3fms (ticks=%zu)\n",
         seedPath.c_str(), bestFinMs, bestLap1Ms, bestEx, best.size());
  fflush(stdout);

  TrackHeader th{ (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY,
                  sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(), sim.track.trackLength, 0.f };
  sim1636_cuda::Tuning1636 tun{};
  std::memcpy(&tun, &sim.tun, sizeof(tun));

  std::vector<GpuDev> gpus(nGpus);
  for (int g = 0; g < nGpus; ++g) {
    gpus[g].id = g;
    CUDA_CHECK(cudaSetDevice(g));
    auto up = [&](const void* src, size_t bytes) {
      void* p = nullptr;
      CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(bytes, 16)));
      if (bytes > 0) CUDA_CHECK(cudaMemcpy(p, src, bytes, cudaMemcpyHostToDevice));
      return p;
    };
    gpus[g].dTris = (sim1636_cuda::Triangle*)up(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
    gpus[g].dCO   = (int32_t*)up(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * 4);
    gpus[g].dCC   = (int32_t*)up(sim.track.cellCounts.data(), sim.track.cellCounts.size() * 4);
    gpus[g].dFT   = (int32_t*)up(sim.track.flatTris.data(), sim.track.flatTris.size() * 4);
    gpus[g].dRt   = (sim1636_cuda::RoutePt*)up(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));
    // Dummy seed arrays (tailT = -1 for full-horizon direct eval)
    int32_t z = 0; EdgeEvent ze{0,0}; AccSnapGPU za{};
    gpus[g].dSOff = (int32_t*)up(&z, 4);
    gpus[g].dSCnt = (int32_t*)up(&z, 4);
    gpus[g].dSEv  = (sim1636_cuda::EdgeEvent*)up(&ze, 2);
    gpus[g].dSAcc = (AccSnapGPU*)up(&za, sizeof(za));
    gpus[g].sN = 1;
  }

  auto runMultiGPU = [&](const KartState& startS, int tStart, const std::vector<TickVec>& batch, int maxTicks) {
    int nAll = (int)batch.size();
    std::vector<EvoOut> res(nAll);
    sim1636_cuda::KartState kStart{};
    std::memcpy(&kStart, &startS, sizeof(kStart));

    std::vector<std::thread> workers;
    workers.reserve(nGpus);
    for (int g = 0; g < nGpus; ++g) {
      int i0 = (nAll * g) / nGpus;
      int i1 = (nAll * (g + 1)) / nGpus;
      int cnt = i1 - i0;
      if (cnt <= 0) continue;
      workers.emplace_back([&, g, i0, cnt]() {
        CUDA_CHECK(cudaSetDevice(g));
        auto& ctx = gpus[g];
        std::vector<EvoCandDesc> descs(cnt);
        std::vector<int32_t> cOff, cCnt;
        std::vector<EdgeEvent> cEv;
        size_t estLen = batch[i0].size();
        cOff.reserve((size_t)cnt * estLen);
        cCnt.reserve((size_t)cnt * estLen);
        cEv.reserve((size_t)cnt * (estLen / 4 + 32));
        for (int i = 0; i < cnt; ++i) {
          const auto& w = batch[i0 + i];
          int mL = (int)w.size();
          descs[i] = { (int32_t)cOff.size(), mL, (int32_t)cEv.size(), -1 };
          int32_t lo = 0;
          for (int t = 0; t < mL; ++t) {
            cOff.push_back(lo); cCnt.push_back((int32_t)w[t].size());
            lo += (int32_t)w[t].size();
            cEv.insert(cEv.end(), w[t].begin(), w[t].end());
          }
        }
        auto up = [&](const void* src, size_t bytes) {
          void* p = nullptr;
          CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(bytes, 16)));
          if (bytes > 0) CUDA_CHECK(cudaMemcpy(p, src, bytes, cudaMemcpyHostToDevice));
          return p;
        };
        auto* dD   = (EvoCandDesc*)up(descs.data(), descs.size() * sizeof(EvoCandDesc));
        auto* dCO2 = (int32_t*)up(cOff.data(), cOff.size() * 4);
        auto* dCC2 = (int32_t*)up(cCnt.data(), cCnt.size() * 4);
        auto* dCE  = (sim1636_cuda::EdgeEvent*)up(cEv.data(), cEv.size() * 2);
        EvoOut* dOut = nullptr;
        CUDA_CHECK(cudaMalloc(&dOut, (size_t)cnt * sizeof(EvoOut)));

        EvoParams ep{ cnt, tStart, maxTicks, L2, 0, 0, 0, 0 };
        int blk = 128;
        int grd = (cnt + blk - 1) / blk;
        sim1636_cuda::eval_window_batch<<<grd, blk>>>(
          th, tun, ctx.dTris, ctx.dCO, ctx.dCC, ctx.dFT, ctx.dRt,
          kStart, dD, dCO2, dCC2, dCE,
          ctx.dSOff, ctx.dSCnt, ctx.dSEv, ctx.dSAcc, ctx.sN, ep, dOut);
        CUDA_CHECK(cudaMemcpy(res.data() + i0, dOut, (size_t)cnt * sizeof(EvoOut), cudaMemcpyDeviceToHost));
        cudaFree(dD); cudaFree(dCO2); cudaFree(dCC2); cudaFree(dCE); cudaFree(dOut);
      });
    }
    for (auto& w : workers) w.join();
    return res;
  };

  auto verifyAndCommit = [&](int tStart, const TickVec& win, const char* tag) -> bool {
    TickVec cand(best.begin(), best.begin() + tStart);
    cand.insert(cand.end(), win.begin(), win.end());
    KartState sx = initS;
    float pp = 0.f;
    size_t finTick = 0;
    for (size_t t = 0; t < cand.size(); ++t) {
      pp = sx.progress;
      sim.stepTick(sx, cand[t].data(), (int)cand[t].size());
      if (sx.hardCrashes > 0) return false;
      if (sx.finished) { finTick = t + 1; break; }
    }
    if (!sx.finished || sx.hardCrashes > 0) return false;
    cand.resize(finTick);
    double vEx = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
    if (vEx < bestEx - 0.005) {
      double prevEx = bestEx;
      best = std::move(cand);
      traceBest();
      printf("  🏆🏆 [%s] NEW CHAMPION!! fin=%dms L1=%dms exact=%.3fms (step %+.3fms | ΔWR00=%+.3fms)\n",
             tag, bestFinMs, bestLap1Ms, bestEx, bestEx - prevEx, bestEx - 90983.611);
      fflush(stdout);
      saveJson(outPath, best, bestEx, bestFinMs);
      return true;
    }
    return false;
  };

  Rng rng{ 0x8a5cd789635d2dffULL };
  auto t0Global = std::chrono::steady_clock::now();
  auto elapsed = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0Global).count(); };

  for (int pass = 0; pass < passes && elapsed() < maxSecs; ++pass) {
    printf("\n================ HORIZON PASS %d/%d (best=%.3fms, elapsed=%.1fs) ================\n",
           pass + 1, passes, bestEx, elapsed());
    fflush(stdout);

    for (size_t hi = 0; hi < horizons.size() && elapsed() < maxSecs; ++hi) {
      int bN = (int)best.size();
      int tStart = std::clamp(horizons[hi], 0, std::max(0, bN - 300));
      int remLen = bN - tStart + 12;
      int attackLen = std::min(remLen - 16, 850);
      // Scale batch size slightly on ultra-long horizons (>5000 ticks) to keep ~0.5s/gen!
      int curB = (remLen > 6000) ? std::min(B, 4096) : B;

      TickVec baseW(remLen);
      for (int k = 0; k < bN - tStart; ++k) baseW[k] = best[tStart + k];

      printf("\n  --- [P%d H%zu/%zu] tStart=%d..%d (s=%.1fm -> FINISH, len=%d, B=%d, gens=%d) ---\n",
             pass + 1, hi + 1, horizons.size(), tStart, bN, bestCk[tStart].progress, remLen, curB, gensPerStage);
      fflush(stdout);

      // Dual pool: 32 Clean Finishers + 32 Aggressive Crash-Guided Explorers!
      const int N_CLEAN = 32, N_EXP = 32;
      std::vector<Cand> cleanPool, expPool;

      // Seed Clean Pool with base
      {
        Cand c; c.w = baseW; c.exactFinishMs = (float)bestEx; c.crashProgress = L2; c.clean = true;
        cleanPool.push_back(std::move(c));
      }
      // Seed Explorer Pool with aggressive -1/-2/-3 tick compressions + tap@12 + donors!
      if (tStart == 0) {
        for (int g = 1; g <= 3; ++g) {
          TickVec tw = compressAt(baseW, 394, g);
          tw[12].push_back({2, 0}); tw[12].push_back({2, 1});
          std::vector<EdgeEvent> keep;
          for (auto e : tw[186]) if (e.action != 2) keep.push_back(e);
          tw[186] = keep; tw[187].push_back({2, 0}); tw[187].push_back({2, 1});
          Cand c; c.w = std::move(tw); c.aggressive = true;
          expPool.push_back(std::move(c));
        }
      }
      for (int k = 0; k < 24; ++k) {
        int cut = 20 + (k * std::max(10, attackLen - 40)) / 24;
        int g = 1 + (k % 3);
        Cand c; c.w = compressAt(baseW, cut, g); c.aggressive = true;
        expPool.push_back(std::move(c));
      }

      // Initial evaluation of seeded explorer pool to know their exact crashTick!
      {
        std::vector<TickVec> initB;
        for (const auto& c : expPool) initB.push_back(c.w);
        auto io = runMultiGPU(bestCk[tStart], tStart, initB, remLen + 20);
        for (size_t i = 0; i < expPool.size(); ++i) {
          expPool[i].exactFinishMs = io[i].exactFinishMs;
          expPool[i].crashProgress = io[i].crashProgress;
          expPool[i].crashTick = io[i].crashTick;
          expPool[i].clean = (io[i].exactFinishMs < 1e8f);
        }
      }

      float bestExpProg = 0.f;
      for (int gen = 1; gen <= gensPerStage && elapsed() < maxSecs; ++gen) {
        std::vector<TickVec> batch; batch.reserve(curB);
        std::vector<uint8_t> isAgg; isAgg.reserve(curB);

        // Keep elites verbatim
        for (const auto& c : cleanPool) { batch.push_back(c.w); isAgg.push_back(0); }
        for (const auto& c : expPool)   { batch.push_back(c.w); isAgg.push_back(1); }

        int maxS = (gen < gensPerStage / 3) ? 8 : (gen < (2 * gensPerStage) / 3 ? 4 : 2);
        while ((int)batch.size() < curB) {
          bool doExp = !expPool.empty() && (rng.ri(0, 99) < 55);
          if (doExp) {
            const Cand& p = expPool[rng.ri(0, (int)expPool.size() - 1)];
            TickVec w = p.w;
            if (!p.clean && p.crashTick < 999000) {
              // CRASH-GUIDED TARGETED MUTATION right before the crash!
              int relCrash = std::clamp(p.crashTick - tStart, 8, remLen - 4);
              int lo = std::max(1, relCrash - rng.ri(70, 220));
              int hi = std::min(remLen - 3, relCrash + 6);
              mutateRegion(w, rng, lo, hi, rng.ri(1, 6), maxS, true, false);
              // 25% chance to also tweak earlier attack region
              if (rng.ri(0, 3) == 0) {
                mutateRegion(w, rng, 1, std::min(remLen - 3, attackLen), rng.ri(1, 3), maxS, true, false);
              }
            } else {
              // Already clean aggressive finisher -> polish around attack & full horizon!
              int lo = rng.ri(1, std::max(1, remLen - 300));
              int hi = std::min(remLen - 3, lo + rng.ri(150, 600));
              mutateRegion(w, rng, lo, hi, rng.ri(1, 5), maxS, true, (rng.ri(0, 4) == 0));
            }
            batch.push_back(std::move(w));
            isAgg.push_back(1);
          } else {
            const Cand& p = cleanPool[rng.ri(0, (int)cleanPool.size() - 1)];
            TickVec w = p.w;
            int mode = rng.ri(0, 9);
            if (mode < 4) {
              // Attack region + local compression + recovery!
              mutateRegion(w, rng, 1, std::min(remLen - 3, attackLen), rng.ri(1, 6), maxS, true, (mode == 0));
              if (mode == 0) {
                int recLo = std::min(remLen - 20, attackLen / 2);
                int recHi = std::min(remLen - 3, attackLen + 350);
                mutateRegion(w, rng, recLo, recHi, rng.ri(1, 4), maxS, true, false);
              }
            } else if (mode < 8) {
              // Sliding local window anywhere in [tStart .. FINISH]
              int lo = rng.ri(1, std::max(1, remLen - 180));
              int hi = std::min(remLen - 3, lo + rng.ri(120, 480));
              mutateRegion(w, rng, lo, hi, rng.ri(1, 5), maxS, true, false);
            } else {
              // Fine polish anywhere
              mutateRegion(w, rng, 1, remLen - 3, rng.ri(1, 3), 2, true, false);
            }
            batch.push_back(std::move(w));
            isAgg.push_back(mode == 0 ? 1 : 0);
          }
        }

        auto out = runMultiGPU(bestCk[tStart], tStart, batch, remLen + 20);

        // Separate clean finishers vs crashed explorers
        std::vector<int> cleanIdx, expIdx;
        cleanIdx.reserve(curB); expIdx.reserve(curB);
        for (int i = 0; i < curB; ++i) {
          if (out[i].exactFinishMs < 1e8f) cleanIdx.push_back(i);
          else if (isAgg[i] || out[i].crashProgress > bestCk[tStart].progress + 100.f) expIdx.push_back(i);
        }

        std::sort(cleanIdx.begin(), cleanIdx.end(), [&](int a, int b) {
          return out[a].exactFinishMs < out[b].exactFinishMs;
        });
        std::sort(expIdx.begin(), expIdx.end(), [&](int a, int b) {
          return out[a].crashProgress > out[b].crashProgress;
        });

        // Update cleanPool (deduplicate identical exactFinishMs within 0.0005ms to preserve diversity!)
        if (!cleanIdx.empty()) {
          std::vector<Cand> nextClean;
          nextClean.reserve(N_CLEAN);
          float lastMs = -1.f;
          for (int idx : cleanIdx) {
            if ((int)nextClean.size() >= N_CLEAN) break;
            if (lastMs > 0.f && std::fabs(out[idx].exactFinishMs - lastMs) < 0.0005f && nextClean.size() >= 4) continue;
            Cand c; c.w = batch[idx]; c.exactFinishMs = out[idx].exactFinishMs;
            c.crashProgress = L2; c.crashTick = 999999; c.clean = true;
            nextClean.push_back(std::move(c));
            lastMs = out[idx].exactFinishMs;
          }
          if (!nextClean.empty()) cleanPool = std::move(nextClean);

          if (out[cleanIdx[0]].exactFinishMs < bestEx - 0.005) {
            char tag[64];
            std::snprintf(tag, sizeof(tag), "P%d H%d G%d", pass + 1, tStart, gen);
            verifyAndCommit(tStart, batch[cleanIdx[0]], tag);
          }
        }

        // Update expPool (top crashed aggressive explorers by crashProgress — walking toward FINISH!)
        if (!expIdx.empty()) {
          std::vector<Cand> nextExp;
          nextExp.reserve(N_EXP);
          float lastP = -1.f;
          for (int idx : expIdx) {
            if ((int)nextExp.size() >= N_EXP) break;
            if (lastP > 0.f && std::fabs(out[idx].crashProgress - lastP) < 0.05f && nextExp.size() >= 6) continue;
            Cand c; c.w = batch[idx]; c.exactFinishMs = 1e9f;
            c.crashProgress = out[idx].crashProgress; c.crashTick = out[idx].crashTick;
            c.clean = false; c.aggressive = true;
            nextExp.push_back(std::move(c));
            lastP = out[idx].crashProgress;
          }
          if (!nextExp.empty()) {
            bestExpProg = nextExp[0].crashProgress;
            expPool = std::move(nextExp);
          }
        }

        if (gen == 1 || gen % 25 == 0 || gen == gensPerStage) {
          printf("    [Gen %3d/%d] clean=%zu/%d best=%.3fms (ΔWR00=%+.3fms) | expMaxP=%.1fm | %.1fs\n",
                 gen, gensPerStage, cleanIdx.size(), curB, bestEx, bestEx - 90983.611, bestExpProg, elapsed());
          fflush(stdout);
        }
      }
    }
  }

  printf("\nFINISHED Horizon Optimizer in %.1fs | BEST: fin=%dms L1=%dms exact=%.3fms (ΔWR00=%+.3fms)\n",
         elapsed(), bestFinMs, bestLap1Ms, bestEx, bestEx - 90983.611);
  return 0;
}
