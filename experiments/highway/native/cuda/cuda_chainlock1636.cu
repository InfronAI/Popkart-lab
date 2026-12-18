/**
 * cuda_chainlock1636.cu — Multi-GPU CUDA 12D Chained State-Lock + Full-Race LNS Solver
 *
 * Evaluates B=16,384..32,768 mutated trajectories per generation across ALL CUDA GPUs
 * with 0-ULP bit-exact physics (--fmad=false).
 *
 * Modes:
 *   1. Chain-lock tap@12 (-gain*8 ms: -8ms, -16ms, -24ms, -32ms) with --allow-w-link1
 *   2. Direct full-race multi-window LNS (--lns --seed <in.bin> --secs 120)
 *
 * Build on RunPod:
 *   nvcc -std=c++20 -O3 --fmad=false -ftz=false -prec-div=true -prec-sqrt=true \
 *     -I. experiments/highway/native/cuda/cuda_chainlock1636.cu -o cuda_chainlock1636 -lpthread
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
  uint64_t x = 0x123456789abcdef1ULL;
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline int ri(int a, int b) { return a + (int)(next() % (uint64_t)(b - a + 1)); }
};

static void saveBin(const std::string& bp, const TickVec& ticks) {
  int32_t n = (int32_t)ticks.size(), tot = 0;
  std::vector<int32_t> off(n), cnt(n);
  std::vector<EdgeEvent> ev;
  for (int i = 0; i < n; ++i) { off[i] = tot; cnt[i] = (int32_t)ticks[i].size(); tot += cnt[i]; ev.insert(ev.end(), ticks[i].begin(), ticks[i].end()); }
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
  for (int t = 0; t < ts.nTicks; ++t) out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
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

int main(int argc, char** argv) {
  int gain = 1, startLink = 0, endLink = 9999, B = 16384, maxGpus = 0, lnsSecs = 0;
  int lnsMinT = 12, lnsMaxT = 999999;
  int cutStart = -1, cutEnd = -1, gensOverride = 0, linkStep = 270;
  int slOffsetUntil = -1, skipDoubleT = -1, remFreeUntil = -1;
  int shiftEdgeFrom = -1, shiftEdgeTo = -1;
  bool allowWLink1 = false, allowWAll = false, lnsMode = false, exGe = false;
  std::string ckptPath = "chainlock_ckpt.bin";
  std::string resumeBin = "";
  std::string outPath = "out_cuda_wr.trajectory.json";
  std::string seedPath = "experiments/highway/native/wr00_ticks.bin";
  double recordThreshold = 90983.525;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--gain" && i + 1 < argc) gain = std::atoi(argv[++i]);
    else if (a == "--start-link" && i + 1 < argc) startLink = std::atoi(argv[++i]);
    else if (a == "--end-link" && i + 1 < argc) endLink = std::atoi(argv[++i]);
    else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
    else if (a == "--gens" && i + 1 < argc) gensOverride = std::atoi(argv[++i]);
    else if (a == "--step" && i + 1 < argc) linkStep = std::atoi(argv[++i]);
    else if (a == "--gpus" && i + 1 < argc) maxGpus = std::atoi(argv[++i]);
    else if (a == "--resume" && i + 1 < argc) resumeBin = argv[++i];
    else if (a == "--ckpt" && i + 1 < argc) ckptPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
    else if (a == "--threshold" && i + 1 < argc) recordThreshold = std::atof(argv[++i]);
    else if (a == "--allow-w-link1") allowWLink1 = true;
    else if (a == "--allow-w-all") allowWAll = true;
    else if (a == "--cut-at" && i + 2 < argc) { cutStart = std::atoi(argv[++i]); cutEnd = std::atoi(argv[++i]); }
    else if (a == "--lns") lnsMode = true;
    else if (a == "--secs" && i + 1 < argc) lnsSecs = std::atoi(argv[++i]);
    else if (a == "--lns-range" && i + 2 < argc) { lnsMinT = std::atoi(argv[++i]); lnsMaxT = std::atoi(argv[++i]); }
    else if (a == "--sl-offset-until" && i + 1 < argc) slOffsetUntil = std::atoi(argv[++i]);
    else if (a == "--skip-double" && i + 1 < argc) skipDoubleT = std::atoi(argv[++i]);
    else if (a == "--rem-free-until" && i + 1 < argc) remFreeUntil = std::atoi(argv[++i]);
    else if (a == "--ex-ge") exGe = true;
    else if (a == "--shift-edge" && i + 2 < argc) { shiftEdgeFrom = std::atoi(argv[++i]); shiftEdgeTo = std::atoi(argv[++i]); }
  }

  int nGpus = 0;
  CUDA_CHECK(cudaGetDeviceCount(&nGpus));
  if (maxGpus > 0 && maxGpus < nGpus) nGpus = maxGpus;

  Sim1636 sim;
  KartState initS{};
  std::vector<RefCheck> ch;
  sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin");
  loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, ch);
  const float L2 = sim.track.trackLength * 2.f;

  TickVec seed = loadBin(seedPath);
  std::vector<AccSnapGPU> seedAccs(seed.size());
  std::vector<KartState> seedCk(seed.size());
  double seedExact = 1e9;
  {
    KartState s = initS;
    for (size_t t = 0; t < seed.size(); ++t) {
      seedCk[t] = s;
      seedAccs[t] = { (uint8_t)s.leftHeld, (uint8_t)s.rightHeld, (uint8_t)s.rawDriftHeld,
                      s.rawSteer, s.forwardSource, 0, 0, 0 };
      float pp = s.progress;
      sim.stepTick(s, seed[t].data(), (int)seed[t].size());
      if (s.finished && seedExact > 1e8) {
        seedExact = s.finishMs - (std::max(0.f, s.progress - L2) / std::max(0.01f, s.progress - pp)) * 8.0;
      }
    }
  }
  printf("CUDA Multi-GPU ChainLock/LNS (%d GPUs, B=%d) | seed=%s (exact=%.3fms)\n",
         nGpus, B, seedPath.c_str(), seedExact);

  TickVec tailSeed = seed;
  if (skipDoubleT > 0 && skipDoubleT + 1 < (int)tailSeed.size()) {
    std::vector<EdgeEvent> k0, k1;
    for (auto e : tailSeed[skipDoubleT]) if (e.action != 2 && e.action != 5) k0.push_back(e);
    for (auto e : tailSeed[skipDoubleT + 1]) if (e.action != 5) k1.push_back(e);
    tailSeed[skipDoubleT] = std::move(k0);
    tailSeed[skipDoubleT + 1] = std::move(k1);
  }
  if (shiftEdgeFrom > 0 && shiftEdgeTo > 0 && shiftEdgeFrom + 1 < (int)tailSeed.size() && shiftEdgeTo + 1 < (int)tailSeed.size()) {
    std::vector<EdgeEvent> moved0, moved1, keep0, keep1;
    for (auto e : tailSeed[shiftEdgeFrom]) { if (e.action == 2 || e.action == 5) moved0.push_back(e); else keep0.push_back(e); }
    for (auto e : tailSeed[shiftEdgeFrom + 1]) { if (e.action == 5) moved1.push_back(e); else keep1.push_back(e); }
    tailSeed[shiftEdgeFrom] = std::move(keep0);
    tailSeed[shiftEdgeFrom + 1] = std::move(keep1);
    tailSeed[shiftEdgeTo].insert(tailSeed[shiftEdgeTo].end(), moved0.begin(), moved0.end());
    tailSeed[shiftEdgeTo + 1].insert(tailSeed[shiftEdgeTo + 1].end(), moved1.begin(), moved1.end());
    printf("Applied tailSeed --shift-edge %d -> %d (%zu + %zu edges)\n", shiftEdgeFrom, shiftEdgeTo, moved0.size(), moved1.size());
  }

  int32_t sN = (int32_t)tailSeed.size();
  std::vector<int32_t> sOff(sN), sCnt(sN);
  std::vector<EdgeEvent> sEv;
  int32_t totS = 0;
  for (int i = 0; i < sN; ++i) { sOff[i] = totS; sCnt[i] = (int32_t)tailSeed[i].size(); totS += sCnt[i]; sEv.insert(sEv.end(), tailSeed[i].begin(), tailSeed[i].end()); }

  TrackHeader th{ (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY, sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(), sim.track.trackLength, 0.f };
  sim1636_cuda::Tuning1636 tun{};
  std::memcpy(&tun, &sim.tun, sizeof(tun));

  std::vector<GpuDev> gpus(nGpus);
  for (int g = 0; g < nGpus; ++g) {
    gpus[g].id = g; gpus[g].sN = sN;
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
    gpus[g].dSOff = (int32_t*)up(sOff.data(), sN * 4);
    gpus[g].dSCnt = (int32_t*)up(sCnt.data(), sN * 4);
    gpus[g].dSEv  = (sim1636_cuda::EdgeEvent*)up(sEv.data(), sEv.size() * 2);
    gpus[g].dSAcc = (AccSnapGPU*)up(seedAccs.data(), sN * sizeof(AccSnapGPU));
  }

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

  if (lnsMode) {
    // MODE B: Massive Multi-GPU Full-Race Windowed LNS (B=16,384 full races per wave!)
    if (lnsSecs <= 0) lnsSecs = 120;
    TickVec best = seed;
    double bestEx = seedExact;
    Rng rng{ 0xabcdef1234567893ULL };
    auto t0 = std::chrono::steady_clock::now();
    int round = 0;
    while (std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count() < lnsSecs) {
      round++;
      // Re-trace checkpoints of current best
      std::vector<KartState> ck(best.size());
      std::vector<AccSnapGPU> acc(best.size());
      {
        KartState s = initS;
        for (size_t t = 0; t < best.size(); ++t) {
          ck[t] = s;
          acc[t] = { (uint8_t)s.leftHeld, (uint8_t)s.rightHeld, (uint8_t)s.rawDriftHeld, s.rawSteer, s.forwardSource, 0,0,0 };
          sim.stepTick(s, best[t].data(), (int)best[t].size());
        }
      }
      // Update GPU seed tail to match current `best`!
      int32_t bN = (int32_t)best.size();
      std::vector<int32_t> bOff(bN), bCnt(bN); std::vector<EdgeEvent> bEv; int32_t bt = 0;
      for (int i = 0; i < bN; ++i) { bOff[i] = bt; bCnt[i] = (int32_t)best[i].size(); bt += bCnt[i]; bEv.insert(bEv.end(), best[i].begin(), best[i].end()); }
      for (int g = 0; g < nGpus; ++g) {
        CUDA_CHECK(cudaSetDevice(g));
        cudaFree(gpus[g].dSOff); cudaFree(gpus[g].dSCnt); cudaFree(gpus[g].dSEv); cudaFree(gpus[g].dSAcc);
        gpus[g].sN = bN;
        CUDA_CHECK(cudaMalloc(&gpus[g].dSOff, bN * 4)); CUDA_CHECK(cudaMemcpy(gpus[g].dSOff, bOff.data(), bN * 4, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMalloc(&gpus[g].dSCnt, bN * 4)); CUDA_CHECK(cudaMemcpy(gpus[g].dSCnt, bCnt.data(), bN * 4, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMalloc(&gpus[g].dSEv, std::max<size_t>(16, bEv.size() * 2))); CUDA_CHECK(cudaMemcpy(gpus[g].dSEv, bEv.data(), bEv.size() * 2, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMalloc(&gpus[g].dSAcc, bN * sizeof(AccSnapGPU))); CUDA_CHECK(cudaMemcpy(gpus[g].dSAcc, acc.data(), bN * sizeof(AccSnapGPU), cudaMemcpyHostToDevice));
      }

      // Pick a macro window [wStart .. wEnd] (length 60..450 ticks!)
      int loBound = std::max(12, lnsMinT);
      int hiBound = std::min(bN - 10, lnsMaxT);
      int wLen = rng.ri(60, std::min(450, std::max(60, hiBound - loBound)));
      int wStart = rng.ri(loBound, std::max(loBound, hiBound - wLen));
      int wEnd = std::min(bN - 1, wStart + wLen);
      wLen = wEnd - wStart;

      TickVec baseW(best.begin() + wStart, best.begin() + wEnd);
      std::vector<TickVec> batch(B);
      std::vector<int> tails(B, wEnd);
      {
        int nThr = 16;
        uint64_t rSeed = rng.next();
        std::vector<std::thread> ths;
        for (int ti = 0; ti < nThr; ++ti) {
          int i0 = (B * ti) / nThr, i1 = (B * (ti + 1)) / nThr;
          ths.emplace_back([&, ti, i0, i1]() {
            Rng lr{ rSeed ^ (0x9e3779b97f4a7c15ULL * (uint64_t)(ti + 1)) };
            for (int i = i0; i < i1; ++i) {
              TickVec w = baseW;
              int nM = lr.ri(1, 6);
              int mS = lr.ri(1, 5);
              int dtTail = (lr.ri(0, 4) == 0) ? lr.ri(-2, 1) : 0;
              tails[i] = std::clamp(wEnd + dtTail, wEnd - 2, bN - 1);
              for (int m = 0; m < nM; ++m) {
                int t = lr.ri(1, wLen - 2);
                int op = lr.ri(0, 10);
                if (op < 5 && !w[t].empty()) {
                  int j = lr.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
                  int nt = std::clamp(t + lr.ri(-mS, mS), 0, wLen - 1);
                  if (nt != t) {
                    if (ev.action == 2 || ev.action == 8) {
                      std::vector<EdgeEvent> moved, stay;
                      for (auto e : w[t]) { if (e.action == ev.action) moved.push_back(e); else stay.push_back(e); }
                      bool hd = false, hu = false;
                      for (auto e : moved) { if (e.down) hd = true; else hu = true; }
                      if (hd && hu) { w[t] = std::move(stay); w[nt].insert(w[nt].end(), moved.begin(), moved.end()); }
                    } else {
                      w[t].erase(w[t].begin() + j); w[nt].push_back(ev);
                    }
                  }
                } else if (op < 7) {
                  uint8_t act = (uint8_t)lr.ri(0, 1);
                  int dur = lr.ri(1, 3);
                  w[t].push_back({act, 1}); w[std::min(wLen - 1, t + dur)].push_back({act, 0});
                } else if (op == 7) {
                  int bL = lr.ri(8, std::min(50, std::max(8, wLen / 2)));
                  int s0 = lr.ri(2, std::max(2, wLen - bL - 3));
                  int sh = (lr.ri(0, 1) == 0) ? -1 : 1;
                  if (sh < 0) {
                    for (int k = s0; k < s0 + bL; ++k) { w[k - 1].insert(w[k - 1].end(), w[k].begin(), w[k].end()); w[k].clear(); }
                  } else {
                    for (int k = s0 + bL - 1; k >= s0; --k) { w[k + 1].insert(w[k + 1].end(), w[k].begin(), w[k].end()); w[k].clear(); }
                  }
                } else if (op == 8) {
                  w[t].push_back({4, 1}); w[std::min(wLen - 1, t + lr.ri(1, 3))].push_back({4, 0});
                } else if (op == 9) {
                  // Paired W tap (2:0 2:1) injection for short-boost / dual-boost discovery!
                  w[t].push_back({2, 0}); w[t].push_back({2, 1});
                } else {
                  if (!w[t].empty()) { int j = lr.ri(0, (int)w[t].size() - 1); if (w[t][j].action != 5 && w[t][j].action != 8 && w[t][j].action != 2) w[t].erase(w[t].begin() + j); }
                }
              }
              batch[i] = std::move(w);
            }
          });
        }
        for (auto& th : ths) th.join();
      }

      auto out = runMultiGPU(ck[wStart], wStart, batch, tails, 12000);
      int nClean = 0, bi = -1;
      for (int i = 0; i < B; ++i) {
        if (out[i].exactFinishMs < 1e8f) {
          nClean++;
          if (bi < 0 || out[i].exactFinishMs < out[bi].exactFinishMs) bi = i;
        }
      }
      if (bi >= 0 && out[bi].exactFinishMs < bestEx - 0.002) {
        // CPU verify!
        TickVec cand(best.begin(), best.begin() + wStart);
        cand.insert(cand.end(), batch[bi].begin(), batch[bi].end());
        KartState sx = initS;
        for (const auto& tk : cand) sim.stepTick(sx, tk.data(), (int)tk.size());
        auto rec = reconcileEdges(sx, acc[tails[bi]]);
        float pp = sx.progress;
        for (int k = tails[bi]; k < bN + 60; ++k) {
          std::vector<EdgeEvent> ev; if (k == tails[bi]) ev = rec;
          if (k < bN) ev.insert(ev.end(), best[k].begin(), best[k].end());
          pp = sx.progress; sim.stepTick(sx, ev.data(), (int)ev.size()); cand.push_back(std::move(ev));
          if (sx.finished) break;
        }
        if (sx.finished && sx.hardCrashes == 0) {
          double vEx = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
          if (vEx < bestEx - 0.002) {
            bestEx = vEx; best = std::move(cand);
            printf("  🏆 [LNS R%3d | %.1fs | win=%d..%d] NEW BEST!! fin=%dms L1=%dms exact=%.3fms (ΔWR00=%+.3fms) clean=%d/%d\n",
                   round, std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(),
                   wStart, wEnd, sx.finishMs, sx.lap1Ms, bestEx, bestEx - 90983.611, nClean, B);
            fflush(stdout);
            saveJson(outPath, best, bestEx, sx.finishMs);
          }
        }
      } else if (round % 10 == 0) {
        printf("  [LNS R%3d | %.1fs | win=%d..%d] clean=%d/%d | bestExact=%.3fms\n",
               round, std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(),
               wStart, wEnd, nClean, B, bestEx);
        fflush(stdout);
      }
    }
    return 0;
  }

  // MODE A: Massive Multi-GPU 12D Chained State-Lock (B=16,384/gen!)
  TickVec cur;
  if (!resumeBin.empty()) {
    cur = loadBin(resumeBin);
  } else if (cutStart >= 0 && cutEnd > cutStart + 50) {
    // Generalized sector -gain shave at [cutStart .. cutEnd]!
    int mid = (cutStart + cutEnd) / 2;
    cur.assign(seed.begin(), seed.begin() + cutEnd - gain);
    // Merge events from cut [mid .. mid+gain) into mid without dropping any edges
    cur.clear();
    cur.reserve(seed.size());
    for (int t = 0; t < cutEnd; ++t) {
      if (t >= mid && t < mid + gain) {
        for (auto e : seed[t]) cur.back().push_back(e);
      } else {
        cur.push_back(seed[t]);
      }
    }
    KartState s = initS;
    for (const auto& tk : cur) sim.stepTick(s, tk.data(), (int)tk.size());
    auto rec = reconcileEdges(s, seedAccs[cutEnd]);
    for (int k = cutEnd; k < (int)seed.size(); ++k) {
      std::vector<EdgeEvent> ev; if (k == cutEnd) ev = rec;
      ev.insert(ev.end(), seed[k].begin(), seed[k].end());
      cur.push_back(std::move(ev));
    }
    printf("  [SECTOR CUT MODE] Shaving -%d ticks inside [%d..%d] (cut@%d), chaining to finish!\n", gain, cutStart, cutEnd, mid);
  } else {
    cur.assign(seed.begin(), seed.begin() + 13);
    cur[12].push_back({2, 0}); cur[12].push_back({2, 1});
    for (int t = 13; t < 430 - gain; ++t) cur.push_back(seed[t]);
    std::vector<EdgeEvent> keep;
    for (auto e : cur[186]) if (e.action != 2) keep.push_back(e);
    cur[186] = keep; cur[187].push_back({2, 0}); cur[187].push_back({2, 1});
    keep.clear();
    for (auto e : cur[394]) if (e.action != 2) keep.push_back(e);
    cur[394] = keep;
    int nf = 394 - gain;
    cur[nf].push_back({5, 0}); cur[nf].push_back({2, 0}); cur[nf].push_back({2, 1}); cur[nf].push_back({5, 1});
    KartState s = initS;
    for (const auto& tk : cur) sim.stepTick(s, tk.data(), (int)tk.size());
    auto rec = reconcileEdges(s, seedAccs[430]);
    for (int k = 430; k < (int)seed.size(); ++k) {
      std::vector<EdgeEvent> ev; if (k == 430) ev = rec;
      ev.insert(ev.end(), seed[k].begin(), seed[k].end());
      cur.push_back(std::move(ev));
    }
  }

  // Tight grounded ~220-320 tick links across the entire 2-lap race!
  struct Link { int tStart; int targetT; int gens; bool allowShift5; };
  std::vector<Link> links = {
    {   13,   430, 140, false },
    {  340,   580, 140, false },
    {  460,   740, 140, false },
    {  600,   950, 140, true  },
    {  800,  1250, 140, true  },
    { 1120,  1440, 140, true  },
    { 1320,  1620, 140, true  },
    { 1500,  1760, 160, true  },
    { 1640,  1980, 160, true  },
    { 1840,  2260, 160, true  },
    { 2120,  2600, 160, true  },
    { 2440,  2880, 160, true  },
    { 2740,  3120, 160, true  },
    { 2980,  3400, 160, true  },
    { 3240,  3720, 160, true  },
    { 3560,  4050, 160, true  },
    { 3880,  4400, 160, true  },
    { 4220,  4750, 160, true  },
    { 4600,  5050, 180, true  }, // right BEFORE Lap 1 ramp (grounded!)
    { 4920,  5250, 180, true  }, // right AFTER Jump #1 (grounded!)
    { 5180,  5500, 180, true  },
    { 5380,  5800, 180, true  },
    { 5680,  6100, 160, true  },
    { 5960,  6400, 160, true  },
    { 6260,  6720, 180, true  },
    { 6580,  6940, 180, true  },
    { 6800,  7120, 180, true  },
    { 6980,  7290, 180, true  }, // right BEFORE L2 Jump (grounded!)
    { 7200,  7480, 180, true  },
    { 7380,  7720, 160, true  },
    { 7600,  8000, 160, true  },
    { 7860,  8350, 160, true  },
    { 8200,  8700, 180, true  },
    { 8560,  9050, 180, true  },
    { 8900,  9450, 160, true  },
    { 9300,  9850, 160, true  },
    { 9700, 10250, 160, true  },
    {10100, 10660, 180, true  },
    {10540, 10860, 180, true  },
    {10740, 11100, 180, true  },
  };
  // Override with auto-selected clean grounded non-activeDrift targets (eliminates hidden activeDrift=1 mismatch!)
  links.clear();
  {
    int firstT0 = (cutStart >= 0) ? cutStart : 13;
    int firstT1 = (cutStart >= 0) ? cutEnd : 430;
    links.push_back({ firstT0, firstT1, (cutStart >= 0 ? 180 : 140), cutStart >= 0 });
    int prevTarget = firstT1;
    while (prevTarget < (int)seed.size() - 200) {
      int want = prevTarget + linkStep;
      if (want >= (int)seed.size() - 150) want = (int)seed.size() - 150;
      int bestT = want, bestPen = 1000000000;
      int loT = std::max(prevTarget + std::min(160, linkStep - 40), want - 55);
      int hiT = std::min((int)seed.size() - 120, want + 55);
      for (int t = loT; t <= hiT; ++t) {
        const auto& cs = seedCk[t];
        int pen = std::abs(t - want);
        if (!cs.grounded) pen += 5000;
        if (cs.activeDrift) pen += 2500;
        if (cs.drifting) pen += 400;
        if (cs.driftLifecycleB50 > 0.f) pen += 300;
        if (cs.instantAccelerationActive) pen += 800;
        if (pen < bestPen) { bestPen = pen; bestT = t; }
      }
      int wSt = std::max(prevTarget - 110, firstT0);
      links.push_back({ wSt, bestT, (bestT > 4500 ? 170 : 150), bestT >= 800 });
      prevTarget = bestT;
    }
    printf("Auto-generated %zu clean grounded links (avoiding activeDrift=1 / airborne / EX-active)!\n", links.size());
  }

  Rng rng{ 0x123456789abcdef1ULL ^ ((uint64_t)gain << 16) ^ (uint64_t)startLink };
  for (size_t li = (size_t)startLink; li < links.size() && (int)li < endLink; ++li) {
    auto lk = links[li];
    if (gensOverride > 0) lk.gens = gensOverride;
    int wStart = lk.tStart;
    int wEnd = lk.targetT - gain;
    int wLen = wEnd - wStart;
    const KartState& tgt = seedCk[lk.targetT];
    int tgtSl = (tgt.speedSlots[0] == 6) + (tgt.speedSlots[1] == 6);
    if (slOffsetUntil > 0 && lk.targetT <= slOffsetUntil && tgtSl > 0) tgtSl -= 1;
    bool relaxRem = (remFreeUntil > 0 && lk.targetT <= remFreeUntil);

    KartState sStart = initS;
    for (int t = 0; t < wStart; ++t) sim.stepTick(sStart, cur[t].data(), (int)cur[t].size());
    auto tL0 = std::chrono::steady_clock::now();
    printf("\n=== LINK %2zu/%zu: [%5d..%5d] -> WR00[%5d] (p=%6.1fm dr=%d actDr=%d grd=%d st=%2d rem=%4d sl=%d g=%4.0f) ===\n",
           li + 1, links.size(), wStart, wEnd, lk.targetT, tgt.progress, (int)tgt.drifting, (int)tgt.activeDrift,
           (int)tgt.grounded, tgt.physicsState, tgt.stateRemainingMs, tgtSl, tgt.committedGauge);

    TickVec baseW(cur.begin() + wStart, cur.begin() + wEnd);
    std::vector<TickVec> elites = { baseW };
    std::vector<int> noTail(B, -1);
    bool allowW = allowWAll || (li == 0 && allowWLink1);
    int lockNitroAbs = (cutStart >= 0) ? -99999 : (394 - gain);

    for (int gen = 1; gen <= lk.gens; ++gen) {
      std::vector<TickVec> batch(B);
      {
        int nThr = 16;
        uint64_t rSeed = rng.next();
        std::vector<std::thread> ths;
        for (int ti = 0; ti < nThr; ++ti) {
          int i0 = (B * ti) / nThr, i1 = (B * (ti + 1)) / nThr;
          ths.emplace_back([&, ti, i0, i1]() {
            Rng lr{ rSeed ^ (0x9e3779b97f4a7c15ULL * (uint64_t)(ti + 1)) };
            for (int i = i0; i < i1; ++i) {
              TickVec w = elites[i % elites.size()];
              if (i >= (int)elites.size()) {
                int nM = lr.ri(1, gen < lk.gens / 3 ? 5 : (gen < 2 * lk.gens / 3 ? 2 : 1));
                int mS = gen < lk.gens / 3 ? 4 : (gen < 2 * lk.gens / 3 ? 2 : 1);
                for (int m = 0; m < nM; ++m) {
                  int t = lr.ri(2, wLen - 3);
                  if (wStart + t == lockNitroAbs) continue;
                  if (!w[t].empty() && lr.ri(0, 2) > 0) {
                    int j = lr.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
                    if (ev.action == 5 && !lk.allowShift5) continue;
                    int nt = std::clamp(t + lr.ri(-mS, mS), 1, wLen - 2);
                    if (nt == t || wStart + nt == lockNitroAbs) continue;
                    if (ev.action == 2 || ev.action == 8) {
                      std::vector<EdgeEvent> moved, stay;
                      for (auto e : w[t]) { if (e.action == ev.action) moved.push_back(e); else stay.push_back(e); }
                      bool hasDown = false, hasUp = false;
                      for (auto e : moved) { if (e.down) hasDown = true; else hasUp = true; }
                      if (hasDown && hasUp) {
                        w[t] = std::move(stay);
                        w[nt].insert(w[nt].end(), moved.begin(), moved.end());
                      }
                    } else {
                      w[t].erase(w[t].begin() + j); w[nt].push_back(ev);
                    }
                  } else {
                    int r = lr.ri(0, allowW ? 8 : 7);
                    if (r == 8 && allowW) {
                      w[t].push_back({2, 0}); w[t].push_back({2, 1});
                    } else {
                      uint8_t act = (r < 3) ? 0 : (r < 6 ? 1 : 4);
                      int dur = lr.ri(1, gen < lk.gens / 2 ? 3 : 1);
                      w[t].push_back({act, 1}); w[std::min(wLen - 2, t + dur)].push_back({act, 0});
                    }
                  }
                }
              }
              batch[i] = std::move(w);
            }
          });
        }
        for (auto& th : ths) th.join();
      }
      auto out = runMultiGPU(sStart, wStart, batch, noTail, wLen);
      std::vector<float> sc(B);
      for (int i = 0; i < B; ++i) {
        const auto& o = out[i];
        if (o.crashTick < 999000) { sc[i] = 1e6f - o.crashProgress; continue; }
        float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
        float dp = std::sqrt(dx*dx + dyP*dyP + dz*dz);
        float fdot = o.endFwd.x*tgt.forward.x + o.endFwd.y*tgt.forward.y + o.endFwd.z*tgt.forward.z;
        float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
        float dvx = o.endVel.x - tgt.vel.x, dvy = o.endVel.y - tgt.vel.y, dvz = o.endVel.z - tgt.vel.z;
        float dv = std::sqrt(dvx*dvx + dvy*dvy + dvz*dvz) * 3.6f;
        float daw = std::fabs(o.endAngVy - tgt.angVel.y);
        float dg = std::fabs(o.endGauge - tgt.committedGauge) / 50.f;
        float dsl = (float)std::abs(o.endSl - tgtSl) * 150.f;
        float dst = (o.endPhysState != tgt.physicsState) ? 150.f : 0.f;
        float ddr = (o.endDr != (int)tgt.drifting) ? 40.f : 0.f;
        float drem = relaxRem ? 0.f : std::fabs((float)(o.endStateRem - tgt.stateRemainingMs)) * 25.f;
        float db44 = std::fabs(o.endB44 - tgt.driftLifecycleB44) * 30.f;
        float dex  = exGe ? std::max(0.f, tgt.instantGauge - o.endEx) * 1.5f
                          : std::fabs(o.endEx - tgt.instantGauge) * 1.5f;
        sc[i] = dp * 150.f + dy * 60.f + dv * 30.f + daw * 220.f + dg + dsl + dst + ddr + drem + db44 + dex;
      }
      std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
      std::nth_element(ord.begin(), ord.begin() + 32, ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
      std::sort(ord.begin(), ord.begin() + 32, [&](int a, int b) { return sc[a] < sc[b]; });
      elites.clear(); for (int i = 0; i < 32; ++i) elites.push_back(batch[ord[i]]);
      if (gen == 1 || gen == lk.gens) {
        const auto& o = out[ord[0]];
        float dx = o.endPos.x - tgt.pos.x, dyP = o.endPos.y - tgt.pos.y, dz = o.endPos.z - tgt.pos.z;
        float dp = std::sqrt(dx*dx + dyP*dyP + dz*dz);
        float al = dx*tgt.forward.x + dyP*tgt.forward.y + dz*tgt.forward.z;
        float lt = dx*tgt.right.x + dyP*tgt.right.y + dz*tgt.right.z;
        float fdot = o.endFwd.x*tgt.forward.x + o.endFwd.y*tgt.forward.y + o.endFwd.z*tgt.forward.z;
        float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
        float dvx = o.endVel.x - tgt.vel.x, dvy = o.endVel.y - tgt.vel.y, dvz = o.endVel.z - tgt.vel.z;
        float dv = std::sqrt(dvx*dvx + dvy*dvy + dvz*dvz) * 3.6f;
        printf("  [Gen %3d] sc=%7.2f | dPos=%.4fm (al=%+.3f lt=%+.3f) dYaw=%.3fdeg dVel=%.3fkm/h dAw=%.4f dG=%.0f sl=%d(%d) st=%d(%d) rem=%d(%d) ex=%.0f(%.0f) | %.1fs\n",
               gen, sc[ord[0]], dp, al, lt, dy, dv, std::fabs(o.endAngVy - tgt.angVel.y),
               std::fabs(o.endGauge - tgt.committedGauge), o.endSl, tgtSl, o.endPhysState, tgt.physicsState,
               o.endStateRem, tgt.stateRemainingMs, o.endEx, tgt.instantGauge, std::chrono::duration<double>(std::chrono::steady_clock::now() - tL0).count());
        fflush(stdout);
      }
      if (sc[ord[0]] < 3.5f && gen >= 35) break; // Already < 15mm lock!!
    }

    TickVec nextCur(cur.begin(), cur.begin() + wStart);
    nextCur.insert(nextCur.end(), elites[0].begin(), elites[0].end());
    {
      KartState sx = sStart;
      for (const auto& tk : elites[0]) sim.stepTick(sx, tk.data(), (int)tk.size());
      auto rec = reconcileEdges(sx, seedAccs[lk.targetT]);
      for (int k = lk.targetT; k < (int)tailSeed.size(); ++k) {
        std::vector<EdgeEvent> ev; if (k == lk.targetT) ev = rec;
        ev.insert(ev.end(), tailSeed[k].begin(), tailSeed[k].end());
        nextCur.push_back(std::move(ev));
      }
    }
    {
      KartState sxCheck = sStart;
      for (const auto& tk : elites[0]) sim.stepTick(sxCheck, tk.data(), (int)tk.size());
      float errM = std::hypot(sxCheck.pos.x - tgt.pos.x, sxCheck.pos.z - tgt.pos.z);
      if (errM > 3.5f) {
        printf("  [STOP] Link %zu lock error %.3fm > 3.5m — keeping previous good ckpt!\n", li + 1, errM);
        return 1;
      }
    }
    cur = std::move(nextCur);
    saveBin(ckptPath, cur);

    // Massive Multi-GPU Full-Race Closure Check (8,192 full races in ~0.08s!!)
    const int BF = std::min(B, 8192);
    std::vector<TickVec> fBatch; fBatch.reserve(BF);
    std::vector<int> fTails(BF, lk.targetT);
    for (int i = 0; i < BF; ++i) {
      TickVec w = elites[i % elites.size()];
      if (i >= (int)elites.size()) {
        int t = rng.ri(std::max(2, wLen - 100), wLen - 3);
        if (!w[t].empty() && rng.ri(0, 1)) {
          int j = rng.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
          if (ev.action != 2 && ev.action != 5 && ev.action != 8) {
            int nt = std::clamp(t + rng.ri(-1, 1), 1, wLen - 2);
            if (nt != t) { w[t].erase(w[t].begin() + j); w[nt].push_back(ev); }
          }
        } else {
          uint8_t act = (uint8_t)rng.ri(0, 1);
          w[t].push_back({act, 1}); w[std::min(wLen - 2, t + 1)].push_back({act, 0});
        }
      }
      fBatch.push_back(std::move(w));
    }
    auto fOut = runMultiGPU(sStart, wStart, fBatch, fTails, 12000);
    int nClean = 0, bi = -1; float bestP = 0.f;
    for (int i = 0; i < BF; ++i) {
      if (fOut[i].crashProgress > bestP) bestP = fOut[i].crashProgress;
      if (fOut[i].exactFinishMs < 1e8f) {
        nClean++;
        if (bi < 0 || fOut[i].exactFinishMs < fOut[bi].exactFinishMs) bi = i;
      }
    }
    printf("  [Full-Race Closure Check %d GPUs] clean=%d/%d | maxProg=%.1fm | bestExact=%.3fms\n",
           nGpus, nClean, BF, bestP, bi >= 0 ? fOut[bi].exactFinishMs : 0.0);
    fflush(stdout);
    if (bi >= 0 && fOut[bi].exactFinishMs < (float)recordThreshold) {
      TickVec win(cur.begin(), cur.begin() + wStart);
      win.insert(win.end(), fBatch[bi].begin(), fBatch[bi].end());
      KartState sx = initS;
      for (const auto& tk : win) sim.stepTick(sx, tk.data(), (int)tk.size());
      auto rec = reconcileEdges(sx, seedAccs[lk.targetT]);
      float pp = sx.progress;
      for (int k = lk.targetT; k < (int)tailSeed.size() + 60; ++k) {
        std::vector<EdgeEvent> ev; if (k == lk.targetT) ev = rec;
        if (k < (int)tailSeed.size()) ev.insert(ev.end(), tailSeed[k].begin(), tailSeed[k].end());
        pp = sx.progress; sim.stepTick(sx, ev.data(), (int)ev.size()); win.push_back(std::move(ev));
        if (sx.finished) {
          double ex = sx.finishMs - (std::max(0.f, sx.progress - L2) / std::max(0.01f, sx.progress - pp)) * 8.0;
          printf("  🏆🏆🏆 NEW WORLD RECORD!! fin=%dms L1=%dms hc=%d cr=%u exact=%.3fms (ΔWR00=%+.3fms)!!\n",
                 sx.finishMs, sx.lap1Ms, sx.hardCrashes, sx.resultCrashCount, ex, ex - 90983.611);
          if (sx.hardCrashes == 0) saveJson(outPath, win, ex, sx.finishMs);
          return 0;
        }
      }
    }
  }
  return 0;
}
