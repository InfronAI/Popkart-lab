/**
 * cuda_shaver1636.cu — Multi-GPU 4xRTX4090 Sector Time-Shaver + 12D State-Lock Closure
 *
 * Sweeps overlapping sectors across the entire 2-lap race (both backward and forward),
 * shaving gain = 1, 2, 3, 4 ticks (-8ms..-32ms per sector!) while locking the 12D exit state
 * (pos, yaw, vel, angVel, drift, slots, gauge, boostState, boostRem) to champion[t1],
 * then immediately testing 2,048 full-race closures on all 4 GPUs (8ms!).
 *
 * If verbatim tail closure drifts off 300m+ later, automatically runs 1-2 micro-absorber
 * links to close the remaining millimeter offset to a 0-crash full 2-lap world record!
 *
 * Also supports direct endgame optimization (last 1,400 ticks, direct exactFinishMs).
 *
 * Build on RunPod:
 *   nvcc -std=c++20 -O3 -arch=sm_89 --fmad=false -ftz=false -prec-div=true -prec-sqrt=true \
 *     -I. experiments/highway/native/cuda/cuda_shaver1636.cu -o cuda_shaver1636 -lpthread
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
  uint64_t x = 0x9e3779b97f4a7c15ULL;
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

// Losslessly compress a window of length L into length L - gain by collapsing `gain` ticks at `cut`
static TickVec compressWindow(const TickVec& src, int gain, int cut, bool shiftNitro) {
  int L = (int)src.size();
  int newL = std::max(4, L - gain);
  TickVec out(newL);
  if (gain <= 0) return src;
  cut = std::clamp(cut, 2, L - gain - 2);
  for (int t = 0; t < L; ++t) {
    int nt = t;
    if (t >= cut + gain) nt = t - gain;
    else if (t >= cut) nt = cut;
    nt = std::clamp(nt, 0, newL - 1);
    for (auto e : src[t]) {
      if (shiftNitro && (e.action == 5 || e.action == 2) && t >= cut && nt >= 1) {
        out[nt].push_back(e);
      } else {
        out[nt].push_back(e);
      }
    }
  }
  return out;
}

// Safe mutation that preserves key pairing and supports macro shifts + steer/drift/boost timing
static void mutateWindow(TickVec& w, Rng& rng, int nMut, int maxShift, bool allowBoostShift, bool allowTap12, int wStart) {
  int L = (int)w.size();
  if (L < 8) return;
  for (int m = 0; m < nMut; ++m) {
    int op = rng.ri(0, 11);
    if (op < 5) {
      // Shift an existing event
      int t = rng.ri(1, L - 2);
      if (w[t].empty()) continue;
      int j = rng.ri(0, (int)w[t].size() - 1);
      auto ev = w[t][j];
      if (!allowBoostShift && (ev.action == 5 || ev.action == 8)) continue;
      if (ev.action == 2 && !allowBoostShift) continue;
      int nt = std::clamp(t + rng.ri(-maxShift, maxShift), 1, L - 2);
      if (nt != t) {
        w[t].erase(w[t].begin() + j);
        w[nt].push_back(ev);
      }
    } else if (op < 8) {
      // Block shift a 6..45 tick slice by +-1..3 ticks (shifts entire turn/drift together!)
      int bL = rng.ri(6, std::min(45, L / 2));
      int s0 = rng.ri(3, std::max(3, L - bL - 4));
      int sh = (rng.ri(0, 1) == 0) ? -rng.ri(1, std::min(3, maxShift)) : rng.ri(1, std::min(3, maxShift));
      if (s0 + sh < 1 || s0 + bL + sh >= L - 1) continue;
      if (sh < 0) {
        for (int k = s0; k < s0 + bL; ++k) {
          std::vector<EdgeEvent> stay;
          for (auto e : w[k]) {
            if (!allowBoostShift && (e.action == 5 || e.action == 8 || e.action == 2)) stay.push_back(e);
            else w[k + sh].push_back(e);
          }
          w[k] = std::move(stay);
        }
      } else {
        for (int k = s0 + bL - 1; k >= s0; --k) {
          std::vector<EdgeEvent> stay;
          for (auto e : w[k]) {
            if (!allowBoostShift && (e.action == 5 || e.action == 8 || e.action == 2)) stay.push_back(e);
            else w[k + sh].push_back(e);
          }
          w[k] = std::move(stay);
        }
      }
    } else if (op < 10) {
      // Insert matched steer pulse (L or R)
      int t = rng.ri(2, L - 4);
      uint8_t act = (uint8_t)rng.ri(0, 1);
      int dur = rng.ri(1, std::min(6, L - t - 2));
      w[t].push_back({act, 1});
      w[t + dur].push_back({act, 0});
    } else if (op == 10) {
      // Insert matched drift pulse (short boost / slip tweak)
      int t = rng.ri(2, L - 4);
      int dur = rng.ri(1, std::min(4, L - t - 2));
      w[t].push_back({4, 1});
      w[t + dur].push_back({4, 0});
    } else if (allowBoostShift) {
      // Insert dual-boost W-tap ({2,0},{2,1}) or shift a nitro+W pair
      int t = rng.ri(2, L - 3);
      if (rng.ri(0, 1) == 0) {
        w[t].push_back({2, 0});
        w[t].push_back({2, 1});
      } else if (allowTap12 && wStart == 0 && t < 15) {
        w[12].push_back({2, 0});
        w[12].push_back({2, 1});
      }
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

static int countNitroSlots(const KartState& s) {
  return (s.speedSlots[0] == 6) + (s.speedSlots[1] == 6);
}

static double scoreLock(const EvoOut& o, const KartState& tgt, int tgtSl) {
  if (o.crashTick < 999000) return 1e9 - (double)o.crashProgress;
  float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
  float dPos = std::sqrt(dx * dx + dyP * dyP + dz * dz);
  float al = dx * tgt.forward.x + dyP * tgt.forward.y + dz * tgt.forward.z;
  float lt = dx * tgt.right.x + dyP * tgt.right.y + dz * tgt.right.z;
  float fdot = std::clamp(o.endFwd.x * tgt.forward.x + o.endFwd.y * tgt.forward.y + o.endFwd.z * tgt.forward.z, -1.f, 1.f);
  float dYaw = std::acos(fdot) * 57.2957795f;
  float dvx = o.endVel.x - tgt.vel.x, dvy = o.endVel.y - tgt.vel.y, dvz = o.endVel.z - tgt.vel.z;
  float dVel = std::sqrt(dvx * dvx + dvy * dvy + dvz * dvz) * 3.6f;
  float dAw = std::fabs(o.endAngVy - tgt.angVel.y);
  float dG = std::fabs(o.endGauge - tgt.committedGauge) / 50.f;
  float dSl = (float)std::abs(o.endSl - tgtSl) * 180.f;
  float dSt = (o.endPhysState != tgt.physicsState) ? 180.f : 0.f;
  float dDr = (o.endDr != (int)tgt.drifting) ? 50.f : 0.f;
  float dRem = std::fabs((float)(o.endStateRem - tgt.stateRemainingMs)) * 20.f;
  float dB44 = std::fabs(o.endB44 - tgt.driftLifecycleB44) * 30.f;
  return dPos * 120.0 + std::fabs(lt) * 160.0 + std::fabs(al) * 120.0 +
         dYaw * 65.0 + dVel * 32.0 + dAw * 80.0 + dG + dSl + dSt + dDr + dRem + dB44;
}

int main(int argc, char** argv) {
  std::string seedPath = "experiments/highway/native/wr00_ticks.bin";
  std::string outPath = "out_shaver_best.trajectory.json";
  int B = 8192, gens = 70, passes = 3, maxGain = 3, stride = 260, winLen = 420, endgameGens = 120;
  bool backwards = true, doEndgame = true, doTap12 = true;
  int startSector = 0, maxSecs = 600;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
    else if (a == "--gens" && i + 1 < argc) gens = std::atoi(argv[++i]);
    else if (a == "--passes" && i + 1 < argc) passes = std::atoi(argv[++i]);
    else if (a == "--max-gain" && i + 1 < argc) maxGain = std::atoi(argv[++i]);
    else if (a == "--stride" && i + 1 < argc) stride = std::atoi(argv[++i]);
    else if (a == "--win" && i + 1 < argc) winLen = std::atoi(argv[++i]);
    else if (a == "--secs" && i + 1 < argc) maxSecs = std::atoi(argv[++i]);
    else if (a == "--forward") backwards = false;
    else if (a == "--no-endgame") doEndgame = false;
    else if (a == "--no-tap12") doTap12 = false;
    else if (a == "--endgame-gens" && i + 1 < argc) endgameGens = std::atoi(argv[++i]);
    else if (a == "--start-sector" && i + 1 < argc) startSector = std::atoi(argv[++i]);
  }

  int nGpus = 0;
  CUDA_CHECK(cudaGetDeviceCount(&nGpus));

  Sim1636 sim;
  KartState initS{};
  std::vector<RefCheck> ch;
  sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin");
  loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, ch);
  const float L2 = sim.track.trackLength * 2.f;

  // Load donor streams for macro splicing!
  const char* donorFiles[] = {
    "experiments/highway/native/wr01_ticks.bin",
    "experiments/highway/native/wr02_ticks.bin",
    "experiments/highway/native/wr03_ticks.bin",
    "experiments/highway/native/wr05_ticks.bin",
    "experiments/highway/native/wr10_ticks.bin"
  };
  struct Donor {
    TickVec ticks;
    std::vector<float> prog;
  };
  std::vector<Donor> donors;
  for (auto* df : donorFiles) {
    TickStream ts;
    if (!ts.load(df)) continue;
    Donor d;
    d.ticks.resize(ts.nTicks);
    d.prog.resize(ts.nTicks);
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

  printf("CUDA Multi-GPU Sector Time-Shaver (%d GPUs, B=%d, gens=%d, donors=%zu)\n",
         nGpus, B, gens, donors.size());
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
  }

  auto uploadBestSeed = [&]() {
    int32_t bN = (int32_t)best.size();
    std::vector<int32_t> bOff(bN), bCnt(bN);
    std::vector<EdgeEvent> bEv;
    int32_t bt = 0;
    for (int i = 0; i < bN; ++i) {
      bOff[i] = bt; bCnt[i] = (int32_t)best[i].size(); bt += bCnt[i];
      bEv.insert(bEv.end(), best[i].begin(), best[i].end());
    }
    for (int g = 0; g < nGpus; ++g) {
      CUDA_CHECK(cudaSetDevice(g));
      if (gpus[g].dSOff) cudaFree(gpus[g].dSOff);
      if (gpus[g].dSCnt) cudaFree(gpus[g].dSCnt);
      if (gpus[g].dSEv)  cudaFree(gpus[g].dSEv);
      if (gpus[g].dSAcc) cudaFree(gpus[g].dSAcc);
      gpus[g].sN = bN;
      CUDA_CHECK(cudaMalloc(&gpus[g].dSOff, bN * 4));
      CUDA_CHECK(cudaMemcpy(gpus[g].dSOff, bOff.data(), bN * 4, cudaMemcpyHostToDevice));
      CUDA_CHECK(cudaMalloc(&gpus[g].dSCnt, bN * 4));
      CUDA_CHECK(cudaMemcpy(gpus[g].dSCnt, bCnt.data(), bN * 4, cudaMemcpyHostToDevice));
      CUDA_CHECK(cudaMalloc(&gpus[g].dSEv, std::max<size_t>(16, bEv.size() * 2)));
      if (!bEv.empty()) CUDA_CHECK(cudaMemcpy(gpus[g].dSEv, bEv.data(), bEv.size() * 2, cudaMemcpyHostToDevice));
      CUDA_CHECK(cudaMalloc(&gpus[g].dSAcc, bN * sizeof(AccSnapGPU)));
      CUDA_CHECK(cudaMemcpy(gpus[g].dSAcc, bestAcc.data(), bN * sizeof(AccSnapGPU), cudaMemcpyHostToDevice));
    }
  };
  uploadBestSeed();

  auto runMultiGPU = [&](const KartState& startS, int tStart, const std::vector<TickVec>& batch,
                         const std::vector<int>& tails, int maxTicks) {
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
        cOff.reserve((size_t)cnt * 420);
        cCnt.reserve((size_t)cnt * 420);
        cEv.reserve((size_t)cnt * 128);
        for (int i = 0; i < cnt; ++i) {
          const auto& w = batch[i0 + i];
          int mL = (int)w.size();
          descs[i] = { (int32_t)cOff.size(), mL, (int32_t)cEv.size(), tails[i0 + i] };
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

  auto verifyAndCommit = [&](int tStart, const TickVec& win, int tailT, const char* tag) -> bool {
    TickVec cand(best.begin(), best.begin() + tStart);
    cand.insert(cand.end(), win.begin(), win.end());
    KartState sx = initS;
    for (const auto& tk : cand) sim.stepTick(sx, tk.data(), (int)tk.size());
    if (sx.hardCrashes > 0) return false;
    float pp = sx.progress;
    if (!sx.finished && tailT >= 0 && tailT < (int)best.size()) {
      auto rec = reconcileEdges(sx, bestAcc[tailT]);
      for (int k = tailT; k < (int)best.size() + 80; ++k) {
        std::vector<EdgeEvent> ev;
        if (k == tailT) ev = rec;
        if (k < (int)best.size()) ev.insert(ev.end(), best[k].begin(), best[k].end());
        pp = sx.progress;
        sim.stepTick(sx, ev.data(), (int)ev.size());
        cand.push_back(std::move(ev));
        if (sx.finished || sx.hardCrashes > 0) break;
      }
    }
    if (!sx.finished || sx.hardCrashes > 0) return false;
    double vEx = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
    if (vEx < bestEx - 0.01) {
      double delta = vEx - bestEx;
      best = std::move(cand);
      traceBest();
      uploadBestSeed();
      printf("  🏆🏆 [%s] NEW CHAMPION!! fin=%dms L1=%dms exact=%.3fms (step %+.3fms | ΔWR00=%+.3fms)\n",
             tag, bestFinMs, bestLap1Ms, bestEx, delta, bestEx - 90983.611);
      fflush(stdout);
      saveJson(outPath, best, bestEx, bestFinMs);
      return true;
    }
    return false;
  };

  Rng rng{ 0x51a7e123456789abULL };
  auto tGlobal0 = std::chrono::steady_clock::now();
  auto elapsedSec = [&]() {
    return std::chrono::duration<double>(std::chrono::steady_clock::now() - tGlobal0).count();
  };

  for (int pass = 0; pass < passes && elapsedSec() < maxSecs; ++pass) {
    printf("\n================ PASS %d/%d (current best=%.3fms, elapsed=%.1fs) ================\n",
           pass + 1, passes, bestEx, elapsedSec());
    fflush(stdout);

    // STAGE 1: Direct Endgame Optimization (last 1,100 ticks -> optimize exactFinishMs directly!)
    if (doEndgame && elapsedSec() < maxSecs) {
      int bN = (int)best.size();
      int wStart = std::max(100, bN - 1150);
      int wLenE = bN - wStart + 20;
      TickVec baseW(wLenE);
      for (int k = 0; k < bN - wStart; ++k) baseW[k] = best[wStart + k];

      printf("  [ENDGAME %d..%d (s=%.1fm -> FINISH)] Direct exactFinishMs opt (%d gens x %d)...\n",
             wStart, bN, bestCk[wStart].progress, endgameGens, B);
      fflush(stdout);

      const int EL = 64;
      std::vector<TickVec> elites(EL, baseW);
      double bestEnd = bestEx;
      for (int gen = 1; gen <= endgameGens && elapsedSec() < maxSecs; ++gen) {
        std::vector<TickVec> batch; batch.reserve(B);
        std::vector<int> tails(B, -1);
        for (int i = 0; i < EL && i < B; ++i) batch.push_back(elites[i]);
        int maxS = (gen < 40) ? 10 : (gen < 80 ? 5 : 2);
        while ((int)batch.size() < B) {
          TickVec w = elites[rng.ri(0, EL - 1)];
          mutateWindow(w, rng, rng.ri(1, 7), maxS, true, false, wStart);
          batch.push_back(std::move(w));
        }
        auto out = runMultiGPU(bestCk[wStart], wStart, batch, tails, wLenE + 30);
        std::vector<int> ord(B);
        std::iota(ord.begin(), ord.end(), 0);
        std::partial_sort(ord.begin(), ord.begin() + EL, ord.end(), [&](int a, int b) {
          return out[a].exactFinishMs < out[b].exactFinishMs;
        });
        for (int i = 0; i < EL; ++i) elites[i] = batch[ord[i]];
        if (out[ord[0]].exactFinishMs < bestEnd - 0.01) {
          bestEnd = out[ord[0]].exactFinishMs;
          if (verifyAndCommit(wStart, batch[ord[0]], -1, "ENDGAME")) {
            bN = (int)best.size();
          }
        }
        if (gen == 1 || gen % 30 == 0 || gen == endgameGens) {
          printf("    [EG Gen %3d] best=%.3fms (ΔWR00=%+.3fms) | %.1fs\n",
                 gen, bestEx, bestEx - 90983.611, elapsedSec());
          fflush(stdout);
        }
      }
    }

    // STAGE 2: Overlapping Sector Time-Shaver across the entire race!
    int bN = (int)best.size();
    std::vector<std::pair<int, int>> sectors;
    // Include explicit Launch+Turn1 sector [0..430] with tap@12!
    if (doTap12) sectors.push_back({0, 430});
    for (int t0 = 200; t0 + winLen + 120 < bN; t0 += stride) {
      sectors.push_back({t0, t0 + winLen});
    }
    if (backwards) {
      // Sweep from end to start, keeping [0..430] right after the last sector or at front
      std::reverse(sectors.begin() + (doTap12 ? 1 : 0), sectors.end());
    }

    for (size_t si = startSector; si < sectors.size() && elapsedSec() < maxSecs; ++si) {
      int bNow = (int)best.size();
      int t0 = sectors[si].first;
      int t1 = std::min(sectors[si].second, bNow - 60);
      if (t1 - t0 < 180) continue;
      float s0 = bestCk[t0].progress, s1 = bestCk[t1].progress;

      for (int gain = 1; gain <= maxGain && elapsedSec() < maxSecs; ++gain) {
        bNow = (int)best.size();
        t1 = std::min(t1, bNow - 60);
        if (t1 - t0 < 180) break;
        const KartState& tgt = bestCk[t1];
        int tgtSl = countNitroSlots(tgt);

        TickVec origW(best.begin() + t0, best.begin() + t1);
        int targetLen = (t1 - t0) - gain;

        // Build diverse initial elites for shaving `gain` ticks!
        const int EL = 48;
        std::vector<TickVec> elites;
        elites.reserve(EL);

        // Special tap@12 + Turn-1 st=0 fix seed when t0 == 0!
        if (t0 == 0 && doTap12 && t1 >= 420) {
          TickVec tw(origW.begin(), origW.begin() + targetLen);
          tw[12].push_back({2, 0}); tw[12].push_back({2, 1});
          std::vector<EdgeEvent> keep;
          for (auto e : tw[186]) if (e.action != 2) keep.push_back(e);
          tw[186] = keep; tw[187].push_back({2, 0}); tw[187].push_back({2, 1});
          keep.clear();
          for (auto e : tw[394]) if (e.action != 2) keep.push_back(e);
          tw[394] = keep;
          int nf = std::clamp(394 - gain, 300, targetLen - 2);
          tw[nf].push_back({5, 0}); tw[nf].push_back({2, 0}); tw[nf].push_back({2, 1}); tw[nf].push_back({5, 1});
          elites.push_back(tw);
          elites.push_back(tw);
        }

        // Diverse compression cut points across the window
        for (int c = 0; c < 24 && (int)elites.size() < EL; ++c) {
          int cut = 10 + (c * (t1 - t0 - 20 - gain)) / 24;
          elites.push_back(compressWindow(origW, gain, cut, (c % 2 == 0)));
        }
        // Donor splices mapped to [s0..s1]!
        for (const auto& d : donors) {
          if ((int)elites.size() >= EL) break;
          auto it0 = std::lower_bound(d.prog.begin(), d.prog.end(), s0);
          auto it1 = std::lower_bound(d.prog.begin(), d.prog.end(), s1);
          int dt0 = (int)(it0 - d.prog.begin());
          int dt1 = (int)(it1 - d.prog.begin());
          if (dt1 - dt0 >= 80 && dt1 < (int)d.ticks.size()) {
            TickVec dw(targetLen);
            int dL = dt1 - dt0;
            for (int k = 0; k < dL; ++k) {
              int mapped = std::clamp((k * targetLen) / std::max(1, dL), 0, targetLen - 1);
              dw[mapped].insert(dw[mapped].end(), d.ticks[dt0 + k].begin(), d.ticks[dt0 + k].end());
            }
            elites.push_back(std::move(dw));
          }
        }
        while ((int)elites.size() < EL) elites.push_back(compressWindow(origW, gain, rng.ri(10, t1 - t0 - 10 - gain), true));

        double bestSc = 1e18;
        EvoOut bestO{};
        std::vector<TickVec> topCands;
        bool earlyLocked = false;

        for (int gen = 1; gen <= gens; ++gen) {
          std::vector<TickVec> batch; batch.reserve(B);
          std::vector<int> tails(B, -1);
          for (int i = 0; i < EL && i < B; ++i) batch.push_back(elites[i]);
          int maxS = (gen < gens / 3) ? 10 : (gen < (2 * gens) / 3 ? 5 : 2);
          int nMMax = (gen < gens / 2) ? 6 : 3;
          while ((int)batch.size() < B) {
            TickVec w = elites[rng.ri(0, EL - 1)];
            mutateWindow(w, rng, rng.ri(1, nMMax), maxS, true, (t0 == 0 && doTap12), t0);
            batch.push_back(std::move(w));
          }

          auto out = runMultiGPU(bestCk[t0], t0, batch, tails, targetLen);
          std::vector<double> sc(B);
          for (int i = 0; i < B; ++i) {
            sc[i] = scoreLock(out[i], tgt, tgtSl);
          }
          std::vector<int> ord(B);
          std::iota(ord.begin(), ord.end(), 0);
          std::partial_sort(ord.begin(), ord.begin() + std::min(B, 2048), ord.end(),
                            [&](int a, int b) { return sc[a] < sc[b]; });
          for (int i = 0; i < EL; ++i) elites[i] = batch[ord[i]];

          if (sc[ord[0]] < bestSc) {
            bestSc = sc[ord[0]];
            bestO = out[ord[0]];
          }
          if (gen == gens || (gen >= 20 && bestSc < 12.0)) {
            int nKeep = std::min(B, 2048);
            topCands.clear(); topCands.reserve(nKeep);
            for (int i = 0; i < nKeep; ++i) topCands.push_back(std::move(batch[ord[i]]));
            if (bestSc < 12.0) { earlyLocked = true; break; }
          }
        }

        float dx = bestO.endPos.x - tgt.pos.x, dyP = bestO.endPos.y - tgt.pos.y, dz = bestO.endPos.z - tgt.pos.z;
        float dPos = std::sqrt(dx * dx + dyP * dyP + dz * dz);
        float dDot = std::clamp(bestO.endFwd.x * tgt.forward.x + bestO.endFwd.y * tgt.forward.y + bestO.endFwd.z * tgt.forward.z, -1.f, 1.f);
        float dYaw = std::acos(dDot) * 57.2957795f;
        float dvx = bestO.endVel.x - tgt.vel.x, dvy = bestO.endVel.y - tgt.vel.y, dvz = bestO.endVel.z - tgt.vel.z;
        float dVel = std::sqrt(dvx * dvx + dvy * dvy + dvz * dvz) * 3.6f;

        bool shaved = false;
        // Full-race closure test on top 2,048 locked candidates!
        if (!topCands.empty() && dPos < 0.80f && bestO.crashTick >= 999000) {
          std::vector<int> fullTails(topCands.size(), t1);
          auto fout = runMultiGPU(bestCk[t0], t0, topCands, fullTails, 12000);
          int bi = -1, nClean = 0;
          float maxP = 0.f;
          for (size_t i = 0; i < fout.size(); ++i) {
            if (fout[i].crashProgress > maxP) maxP = fout[i].crashProgress;
            if (fout[i].exactFinishMs < 1e8f) {
              nClean++;
              if (bi < 0 || fout[i].exactFinishMs < fout[bi].exactFinishMs) bi = (int)i;
            }
          }
          if (bi >= 0 && fout[bi].exactFinishMs < bestEx - 0.01) {
            char tag[96];
            std::snprintf(tag, sizeof(tag), "P%d S%zu[%d..%d] -%dtk", pass + 1, si, t0, t1, gain);
            shaved = verifyAndCommit(t0, topCands[bi], t1, tag);
          } else {
            // Stage 2B: Micro-absorber! If verbatim tail reached > s1 + 200m, extend lock by +420 ticks!
            int t2 = std::min(t1 + 420, bNow - 30);
            if (!shaved && maxP > s1 + 180.f && dPos < 0.25f && t2 > t1 + 120) {
              int extT0 = std::max(t0, t1 - 160);
              int leadLen = extT0 - t0;
              const TickVec& baseC = topCands[0];
              KartState sLead = bestCk[t0];
              for (int k = 0; k < leadLen; ++k) sim.stepTick(sLead, baseC[k].data(), (int)baseC[k].size());
              if (sLead.hardCrashes == 0) {
                TickVec absBase;
                absBase.insert(absBase.end(), baseC.begin() + leadLen, baseC.end());
                KartState sx = sLead;
                for (const auto& tk : absBase) sim.stepTick(sx, tk.data(), (int)tk.size());
                auto rec = reconcileEdges(sx, bestAcc[t1]);
                for (int k = t1; k < t2; ++k) {
                  std::vector<EdgeEvent> ev;
                  if (k == t1) ev = rec;
                  ev.insert(ev.end(), best[k].begin(), best[k].end());
                  absBase.push_back(std::move(ev));
                }
                const KartState& tgt2 = bestCk[t2];
                int tgt2Sl = countNitroSlots(tgt2);

                std::vector<TickVec> aEl(EL, absBase);
                int aLen = (int)absBase.size();
                std::vector<TickVec> aTop;
                for (int ag = 1; ag <= 35; ++ag) {
                  std::vector<TickVec> ab; ab.reserve(B);
                  std::vector<int> at(B, -1);
                  for (int i = 0; i < EL; ++i) ab.push_back(aEl[i]);
                  while ((int)ab.size() < B) {
                    TickVec w = aEl[rng.ri(0, EL - 1)];
                    mutateWindow(w, rng, rng.ri(1, 5), (ag < 18 ? 6 : 2), true, false, extT0);
                    ab.push_back(std::move(w));
                  }
                  auto ao = runMultiGPU(sLead, extT0, ab, at, aLen);
                  std::vector<double> asc(B);
                  for (int i = 0; i < B; ++i) asc[i] = scoreLock(ao[i], tgt2, tgt2Sl);
                  std::vector<int> aord(B); std::iota(aord.begin(), aord.end(), 0);
                  std::partial_sort(aord.begin(), aord.begin() + 1024, aord.end(), [&](int a, int b) { return asc[a] < asc[b]; });
                  for (int i = 0; i < EL; ++i) aEl[i] = ab[aord[i]];
                  if (ag == 35 || asc[aord[0]] < 10.0) {
                    aTop.clear(); aTop.reserve(1024);
                    for (int i = 0; i < 1024; ++i) aTop.push_back(std::move(ab[aord[i]]));
                    if (asc[aord[0]] < 10.0) break;
                  }
                }
                if (!aTop.empty()) {
                  std::vector<int> ft2(aTop.size(), t2);
                  auto fo2 = runMultiGPU(sLead, extT0, aTop, ft2, 12000);
                  int bi2 = -1;
                  for (size_t i = 0; i < fo2.size(); ++i) {
                    if (fo2[i].exactFinishMs < 1e8f && (bi2 < 0 || fo2[i].exactFinishMs < fo2[bi2].exactFinishMs)) bi2 = (int)i;
                  }
                  if (bi2 >= 0 && fo2[bi2].exactFinishMs < bestEx - 0.01) {
                    TickVec fullWin(baseC.begin(), baseC.begin() + leadLen);
                    fullWin.insert(fullWin.end(), aTop[bi2].begin(), aTop[bi2].end());
                    char tag[96];
                    std::snprintf(tag, sizeof(tag), "P%d S%zu[%d..%d]+ABS -%dtk", pass + 1, si, t0, t2, gain);
                    shaved = verifyAndCommit(t0, fullWin, t2, tag);
                  }
                }
              }
            }
          }
          if (!shaved) {
            printf("  [P%d S%2zu/%zu %5d..%5d (%.0f..%.0fm) g=-%d] sc=%6.1f dPos=%.3fm dYaw=%.3fd dVel=%.2f st=%d(%d) clean=%d maxP=%.0fm | %.1fs\n",
                   pass + 1, si + 1, sectors.size(), t0, t1, s0, s1, gain, bestSc, dPos, dYaw, dVel,
                   bestO.endPhysState, tgt.physicsState, nClean, maxP, elapsedSec());
            fflush(stdout);
          }
        } else {
          printf("  [P%d S%2zu/%zu %5d..%5d (%.0f..%.0fm) g=-%d] sc=%6.1f dPos=%.3fm dYaw=%.3fd dVel=%.2f (no lock) | %.1fs\n",
                 pass + 1, si + 1, sectors.size(), t0, t1, s0, s1, gain, bestSc, dPos, dYaw, dVel, elapsedSec());
          fflush(stdout);
        }

        if (!shaved) break; // don't try gain+1 on this sector if gain didn't shave
      }
    }
  }

  printf("\nFINISHED Sector Shaver in %.1fs | BEST: fin=%dms L1=%dms exact=%.3fms (ΔWR00=%+.3fms)\n",
         elapsedSec(), bestFinMs, bestLap1Ms, bestEx, bestEx - 90983.611);
  return 0;
}
