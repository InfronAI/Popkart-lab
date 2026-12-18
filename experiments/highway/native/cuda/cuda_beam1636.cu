/**
 * cuda_beam1636.cu — Multi-GPU CUDA Ultra-Wide Station-Synchronized Beam Solver
 * + Multi-Donor (WR00..WR10) + Multi-GPU Full-Race Tail Closure for stock-1636 (Light Knight Xun).
 *
 * Distributes every wave (up to W=131,072 parents x 34 prims = 4.45M children/wave!)
 * across ALL available CUDA GPUs (e.g. 4x RTX 4090 / 4x RTX 5090) with 0-ULP bit-exact
 * physics (--fmad=false -ftz=false -prec-div=true -prec-sqrt=true).
 *
 * Build on RunPod:
 *   nvcc -std=c++20 -O3 --fmad=false -ftz=false -prec-div=true -prec-sqrt=true \
 *     -I. experiments/highway/native/cuda/cuda_beam1636.cu -o cuda_beam1636 -lpthread
 */
#include "experiments/highway/native/loader.hpp"
#include "experiments/highway/native/cuda/sim1636_cuda.cuh"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include <unordered_map>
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
using BeamPrimGPU = sim1636_cuda::BeamPrimGPU;
using AccSnapGPU  = sim1636_cuda::AccSnapGPU;
using DonorMeta   = sim1636_cuda::DonorMeta;
using ExpandParams = sim1636_cuda::ExpandParams;
using ExpandOut   = sim1636_cuda::ExpandOut;
using TailParams  = sim1636_cuda::TailParams;
using TailOut     = sim1636_cuda::TailOut;

static TickVec streamToVec(const TickStream& ts) {
  TickVec out(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) {
    out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
  }
  return out;
}

static void saveTicksBin(const char* outPath, const TickVec& ticks) {
  int32_t nTicks = (int32_t)ticks.size();
  std::vector<int32_t> off(nTicks), cnt(nTicks);
  int32_t total = 0;
  for (int i = 0; i < nTicks; ++i) { off[i] = total; cnt[i] = (int32_t)ticks[i].size(); total += cnt[i]; }
  std::vector<EdgeEvent> ev;
  ev.reserve(total);
  for (const auto& tk : ticks) ev.insert(ev.end(), tk.begin(), tk.end());
  FILE* fp = std::fopen(outPath, "wb");
  if (!fp) return;
  int32_t hdr[2] = { nTicks, total };
  std::fwrite(hdr, 4, 2, fp);
  std::fwrite(off.data(), 4, nTicks, fp);
  std::fwrite(cnt.data(), 4, nTicks, fp);
  if (total > 0) std::fwrite(ev.data(), 2, total, fp);
  std::fclose(fp);
}

static void saveTicksJson(const char* outPath, const TickVec& ticks, double exactMs, int finishMs) {
  std::string binPath = std::string(outPath) + ".bin";
  saveTicksBin(binPath.c_str(), ticks);
  FILE* fp = std::fopen(outPath, "w");
  if (!fp) return;
  std::fprintf(fp,
    "{\"format\":\"kartweb-trajectory-v1\",\"vehicleId\":1636,\"trackId\":\"village_R01\","
    "\"laps\":2,\"speed\":7,\"dualBoostAuto\":false,\"startOffset\":0,\"tickMs\":8,"
    "\"totalTicks\":%zu,\"finishMs\":%d,\"exactFinishMs\":%.3f,\"ticks\":[",
    ticks.size(), finishMs, exactMs);
  for (size_t t = 0; t < ticks.size(); ++t) {
    if (t > 0) std::fputc(',', fp);
    std::fprintf(fp, "{\"tick\":%zu,\"timeMs\":%zu,\"edges\":[", t, t * 8);
    for (size_t j = 0; j < ticks[t].size(); ++j) {
      if (j > 0) std::fputc(',', fp);
      std::fprintf(fp, "{\"action\":%u,\"down\":%s}", ticks[t][j].action, ticks[t][j].down ? "true" : "false");
    }
    std::fputs("]}", fp);
  }
  std::fputs("]}\n", fp);
  std::fclose(fp);
}

static inline AccSnapGPU snapAcc(const KartState& s) {
  AccSnapGPU a{};
  a.leftHeld = s.leftHeld ? 1 : 0;
  a.rightHeld = s.rightHeld ? 1 : 0;
  a.rawDriftHeld = s.rawDriftHeld ? 1 : 0;
  a.rawSteer = s.rawSteer;
  a.forwardSource = s.forwardSource;
  return a;
}

static inline void appendReconcileCPU(const KartState& cur, const AccSnapGPU& tgt, std::vector<EdgeEvent>& out) {
  if (cur.rawDriftHeld && !tgt.rawDriftHeld) out.push_back({ 4, 0 });
  else if (!cur.rawDriftHeld && tgt.rawDriftHeld) out.push_back({ 4, 1 });
  if (cur.forwardSource > 0 && tgt.forwardSource == 0) out.push_back({ 2, 0 });
  else if (cur.forwardSource == 0 && tgt.forwardSource > 0) out.push_back({ 2, 1 });
  if (cur.leftHeld && !tgt.leftHeld) out.push_back({ 0, 0 });
  if (cur.rightHeld && !tgt.rightHeld) out.push_back({ 1, 0 });
  if (tgt.leftHeld && tgt.rightHeld) {
    if (tgt.rawSteer > 0) { if (!cur.rightHeld) out.push_back({ 1, 1 }); out.push_back({ 0, 1 }); }
    else { if (!cur.leftHeld) out.push_back({ 0, 1 }); out.push_back({ 1, 1 }); }
  } else {
    if (!cur.leftHeld && tgt.leftHeld) out.push_back({ 0, 1 });
    if (!cur.rightHeld && tgt.rightHeld) out.push_back({ 1, 1 });
  }
}

struct DonorCPU {
  std::string name;
  TickVec ticks;
  std::vector<float> stations;
  std::vector<AccSnapGPU> accs;
};

static DonorCPU traceDonor(const Sim1636& sim, const KartState& initS, const TickStream& ts, const std::string& name) {
  DonorCPU d;
  d.name = name;
  d.ticks = streamToVec(ts);
  d.stations.resize(ts.nTicks);
  d.accs.resize(ts.nTicks);
  KartState s = initS;
  for (int t = 0; t < ts.nTicks; ++t) {
    d.stations[t] = s.progress;
    d.accs[t] = snapAcc(s);
    sim.stepTick(s, ts.ev.data() + ts.off[t], ts.cnt[t]);
  }
  return d;
}

static void replayPrimCPU(
    const Sim1636& sim, KartState& s, const BeamPrimGPU& pr,
    const std::vector<DonorCPU>& donors, bool isRef, int32_t donorT, int32_t usedTicks,
    TickVec& outTicks) {
  int donorIdx = -1;
  if (pr.kind == -1 || pr.kind >= 200) donorIdx = 0;
  else if (pr.kind <= -2) donorIdx = (-pr.kind) - 1;

  for (int k = 0; k < usedTicks; ++k) {
    std::vector<EdgeEvent> ev;
    auto emit = [&](uint8_t act, bool down) {
      ev.push_back({ act, (uint8_t)(down ? 1 : 0) });
      sim.dispatchEdge(s, act, down);
    };
    auto reconcileNow = [&](const AccSnapGPU& tgt) {
      if (s.rawDriftHeld && !tgt.rawDriftHeld) emit(4, false);
      else if (!s.rawDriftHeld && tgt.rawDriftHeld) emit(4, true);
      if (s.forwardSource > 0 && tgt.forwardSource == 0) emit(2, false);
      else if (s.forwardSource == 0 && tgt.forwardSource > 0) emit(2, true);
      if (s.leftHeld && !tgt.leftHeld) emit(0, false);
      if (s.rightHeld && !tgt.rightHeld) emit(1, false);
      if (tgt.leftHeld && tgt.rightHeld) {
        if (tgt.rawSteer > 0) { if (!s.rightHeld) emit(1, true); emit(0, true); }
        else { if (!s.leftHeld) emit(0, true); emit(1, true); }
      } else {
        if (!s.leftHeld && tgt.leftHeld) emit(0, true);
        if (!s.rightHeld && tgt.rightHeld) emit(1, true);
      }
    };

    if (donorIdx >= 0) {
      const auto& d = donors[donorIdx];
      int dt = donorT + k;
      if (k == 0 && !(pr.kind == -1 && isRef) && dt < (int)d.accs.size()) reconcileNow(d.accs[dt]);
      if (dt >= 0 && dt < (int)d.ticks.size()) {
        for (const auto& e : d.ticks[dt]) emit(e.action, e.down != 0);
      }
      if (pr.kind == 202 && k == 0) { emit(1, false); emit(0, true); }
      else if (pr.kind == 203 && k == 0) { emit(0, false); emit(1, true); }
      else if (pr.kind == 204 && k == 0) { emit(0, false); emit(1, false); }
      else if (pr.kind == 205 && s.driftLifecycleB50 > 0.f) { if (s.forwardSource > 0) emit(2, false); emit(2, true); }
      else if (pr.kind == 206 && k == 0 && ((s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0)) > 0 && s.physicsState != 3 && s.physicsState != 10) {
        if (s.physicsState != 0) { emit(2, false); emit(2, true); }
        emit(5, true); emit(5, false);
      }
    } else if (pr.kind == 100 || pr.kind == 101) {
      if (s.forwardSource == 0) emit(2, true);
      float fwd = std::max(5.f, std::fabs(s.localForwardSpeed));
      float sr = (pr.kind == 100) ? (-s.localRightSpeed / fwd) : (s.localRightSpeed / fwd);
      bool wD = (sr < 0.90f);
      if (s.rawDriftHeld != wD) emit(4, wD);
      bool wL = false, wR = false;
      float tR = (s.physicsState == 2 && s.driftLifecycleB44 < 0.14f && s.driftLifecycleB50 <= 0.f) ? 1.15f : 1.24f;
      if (sr < tR) { if (pr.kind == 100) wL = true; else wR = true; }
      else if (sr > tR + 0.08f) { if (pr.kind == 100) wR = true; else wL = true; }
      if (s.leftHeld != wL) emit(0, wL);
      if (s.rightHeld != wR) emit(1, wR);
      if (s.driftLifecycleB50 > 0.f && (s.physicsState != 2 || s.driftLifecycleB44 < 0.30f)) { if (s.forwardSource > 0) emit(2, false); emit(2, true); }
    } else {
      if (s.forwardSource == 0) emit(2, true);
      bool wL = pr.L && (!pr.isHalf || k == 0), wR = pr.R && (!pr.isHalf || k == 0), wD = pr.D != 0;
      if (s.rawDriftHeld != wD) emit(4, wD);
      if (pr.ov == 1) { if (!s.rightHeld) emit(1, true); if (!s.leftHeld || s.rawSteer <= 0) emit(0, true); }
      else if (pr.ov == 2) { if (!s.leftHeld) emit(0, true); if (!s.rightHeld || s.rawSteer >= 0) emit(1, true); }
      else {
        if (s.leftHeld != wL) emit(0, wL);
        if (s.rightHeld != wR) emit(1, wR);
      }
      if (s.driftLifecycleB50 > 0.f && (pr.forceSb || s.physicsState == 0 || (s.physicsState == 2 && s.driftLifecycleB44 < 0.08f))) { if (s.forwardSource > 0) emit(2, false); emit(2, true); }
      if (s.dualBoosterMode == 1 || s.dualBoosterMode == 2) { emit(5, true); emit(5, false); }
      else if (pr.nitro && k == 0 && ((s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0)) > 0 && s.physicsState != 3 && s.physicsState != 10) {
        if (s.physicsState != 0) { emit(2, false); emit(2, true); }
        emit(5, true); emit(5, false);
      }
      if (pr.ex && k == 0 && s.instantGauge >= sim.tun.instAccelGaugeMinUsable && !s.instantAccelerationActive) {
        emit(8, true); emit(8, false);
      }
    }
    sim.stepTick(s, nullptr, 0);
    outTicks.push_back(std::move(ev));
  }
}

struct GateElite {
  KartState st;
  TickVec segTicks;
  float exactCrossMs;
  bool isRef;
  int32_t refTick;
};

struct HistRec {
  int32_t parentHistIdx;
  int16_t primIdx;
  int8_t wasRef;
  int8_t usedTicks;
  int32_t donorTickUsed;
};

static inline void computeLatHdg(const TrackData& tr, const KartState& s, float& lat, float& hdg, float& fwdAlignAhead) {
  int N = (int)tr.route.size();
  int idx = std::clamp(s.routeIdx, 0, N - 1);
  const auto& rp = tr.route[idx];
  float rx = -rp.fz, rz = rp.fx;
  float dx = s.pos.x - rp.x, dz = s.pos.z - rp.z;
  lat = dx * rx + dz * rz;
  float dotF = s.forward.x * rp.fx + s.forward.z * rp.fz;
  float dotR = s.forward.x * rx + s.forward.z * rz;
  hdg = std::atan2(dotR, dotF);
  int idxAhead = (idx + 6) % N;
  const auto& rpA = tr.route[idxAhead];
  float spd = std::hypot(s.vel.x, s.vel.z);
  float vAlign = (s.vel.x * rpA.fx + s.vel.z * rpA.fz) * 3.6f;
  float noseAlign = s.forward.x * rpA.fx + s.forward.z * rpA.fz;
  fwdAlignAhead = 0.6f * vAlign + 0.4f * (spd * 3.6f * std::max(0.f, noseAlign));
}

static inline float scoreNode(const TrackData& tr, const KartState& s, float exactMs, float gateS, float L2, bool atGate, float fwdAlignAhead) {
  float sl = (float)((s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0));
  float gFrac = s.committedGauge / 4300.f;
  float rem = std::max(0.f, L2 - (atGate ? gateS : s.progress));
  float nitroScale = std::min(1.f, std::max(0.f, (rem - 60.f) / 260.f));
  float maxUsefulTanks = std::min(3.5f, std::max(0.f, (rem - 80.f) / 210.f));
  float usefulNitro = std::min(sl + gFrac, maxUsefulTanks);
  float nitroVal = usefulNitro * 210.f;
  float bRem = (s.physicsState == 3 || s.physicsState == 10) ? ((float)s.stateRemainingMs * 0.058f * nitroScale) :
               (s.physicsState == 2 ? (std::max(0.f, s.driftLifecycleB44) * 1000.f * 0.085f) : 0.f);
  float exScale = std::min(1.f, std::max(0.f, (rem - 40.f) / 300.f));
  float exVal = (s.instantGauge / 1040.f) * 620.f * exScale;
  float spdVal = (0.65f * fwdAlignAhead + 0.35f * s.cachedDisplaySpeedKmh) * (atGate ? 2.4f : 1.2f);
  if (atGate) return exactMs - spdVal - nitroVal - bRem - exVal;
  float timeEq = (float)s.elapsedMs - s.progress * 13.3f;
  return timeEq - spdVal - nitroVal * 0.85f - bRem * 0.85f - exVal * 0.90f;
}

static std::vector<BeamPrimGPU> buildPrims(int chunk, bool useRef, bool useDonors, int nDonors, bool allowEx) {
  std::vector<BeamPrimGPU> p;
  if (useRef) {
    p.push_back({ -1, 0,0,0,0,0, 0,0,0 });
    p.push_back({ 200, 0,0,0,0,0, 0,0,0 });
    p.push_back({ 201, 0,0,0,0,0, 0,0,0 });
    p.push_back({ 202, 0,0,0,0,0, 0,0,0 });
    p.push_back({ 203, 0,0,0,0,0, 0,0,0 });
    p.push_back({ 204, 0,0,0,0,0, 0,0,0 });
    p.push_back({ 205, 0,0,0,0,0, 0,0,1 });
    p.push_back({ 206, 0,0,0,0,0, 1,0,0 });
  }
  if (useDonors) {
    for (int d = 1; d < nDonors; ++d) p.push_back({ -(d + 1), 0,0,0,0,0, 0,0,0 });
  }
  p.push_back({ 0, 0,0,0,0,0, 0,0,0 });
  p.push_back({ 1, 1,0,0,0,0, 0,0,0 });
  p.push_back({ 2, 0,1,0,0,0, 0,0,0 });
  p.push_back({ 3, 1,0,1,0,0, 0,0,0 });
  p.push_back({ 4, 0,1,1,0,0, 0,0,0 });
  p.push_back({ 5, 0,0,1,0,0, 0,0,0 });
  p.push_back({ 6, 0,0,0,1,0, 0,0,0 });
  p.push_back({ 7, 0,0,0,2,0, 0,0,0 });
  p.push_back({ 18, 0,0,1,1,0, 0,0,0 });
  p.push_back({ 19, 0,0,1,2,0, 0,0,0 });
  p.push_back({ 20, 0,0,1,1,0, 0,0,1 });
  p.push_back({ 21, 0,0,1,2,0, 0,0,1 });
  if (chunk >= 2) {
    p.push_back({ 8, 1,0,0,0,1, 0,0,0 });
    p.push_back({ 9, 0,1,0,0,1, 0,0,0 });
  }
  p.push_back({ 10, 0,0,0,0,0, 0,0,1 });
  p.push_back({ 11, 1,0,0,0,0, 0,0,1 });
  p.push_back({ 12, 0,1,0,0,0, 0,0,1 });
  p.push_back({ 13, 0,0,0,0,0, 1,0,0 });
  p.push_back({ 14, 1,0,0,0,0, 1,0,0 });
  p.push_back({ 15, 0,1,0,0,0, 1,0,0 });
  p.push_back({ 100, 0,0,0,0,0, 0,0,0 });
  p.push_back({ 101, 0,0,0,0,0, 0,0,0 });
  if (allowEx) {
    p.push_back({ 16, 0,0,0,0,0, 0,2,0 });
    p.push_back({ 17, 0,0,0,0,0, 0,1,0 });
  }
  return p;
}

struct GpuCtx {
  int devId = 0;
  sim1636_cuda::Triangle* dTris = nullptr;
  int32_t *dCO = nullptr, *dCC = nullptr, *dFT = nullptr;
  sim1636_cuda::RoutePt* dRt = nullptr;
  BeamPrimGPU* dPrims = nullptr;
  DonorMeta* dDonors = nullptr;
  int32_t *dDOff = nullptr, *dDCnt = nullptr;
  sim1636_cuda::EdgeEvent* dDEv = nullptr;
  float* dDSta = nullptr;
  AccSnapGPU* dDAcc = nullptr;
  // Per-wave reusable working buffers
  sim1636_cuda::KartState* dParents = nullptr;
  uint8_t* dParIsRef = nullptr;
  int32_t* dParRefTick = nullptr;
  ExpandOut* dOut = nullptr;
  int capParents = 0;
};

int main(int argc, char** argv) {
  std::string seedPath = "experiments/highway/native/wr00_ticks.bin";
  std::string outPath = "out_cuda_beam.trajectory.json";
  float startS = 0.f, endS = 7543.081f;
  int W = 32768, GW = 2048, chunk = 2, exMax = 0, maxGpus = 0;
  bool useRef = true, useDonors = true, allowEx = true, runTail = false, tap12 = false;
  float gateStep = 190.f;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--seed" && i + 1 < argc) seedPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--startS" && i + 1 < argc) startS = std::stof(argv[++i]);
    else if (a == "--endS" && i + 1 < argc) endS = std::stof(argv[++i]);
    else if (a == "--W" && i + 1 < argc) W = std::stoi(argv[++i]);
    else if (a == "--GW" && i + 1 < argc) GW = std::stoi(argv[++i]);
    else if (a == "--chunk" && i + 1 < argc) chunk = std::stoi(argv[++i]);
    else if (a == "--gateStep" && i + 1 < argc) gateStep = std::stof(argv[++i]);
    else if (a == "--exMax" && i + 1 < argc) exMax = std::stoi(argv[++i]);
    else if (a == "--ex-zones") exMax = -1;
    else if (a == "--gpus" && i + 1 < argc) maxGpus = std::stoi(argv[++i]);
    else if (a == "--no-ref") useRef = false;
    else if (a == "--no-donors") useDonors = false;
    else if (a == "--no-ex") allowEx = false;
    else if (a == "--tail") runTail = true;
    else if (a == "--tap12") tap12 = true;
  }

  int nGpus = 0;
  CUDA_CHECK(cudaGetDeviceCount(&nGpus));
  if (maxGpus > 0 && maxGpus < nGpus) nGpus = maxGpus;

  Sim1636 sim;
  KartState initS{};
  std::vector<RefCheck> checks;
  if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
      !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, checks)) {
    std::fprintf(stderr, "Failed to load track/scene_meta\n");
    return 1;
  }
  const float L2 = sim.track.trackLength * 2.f;
  if (endS > L2) endS = L2;
  bool reachesFinish = (endS >= L2 - 1.f);

  TickStream seedTS;
  if (!seedTS.load(seedPath.c_str())) { std::fprintf(stderr, "Failed to load seed: %s\n", seedPath.c_str()); return 1; }
  std::vector<DonorCPU> donors;
  donors.push_back(traceDonor(sim, initS, seedTS, "SEED"));
  if (useDonors) {
    const char* wrFiles[] = {
      "experiments/highway/native/wr01_ticks.bin",
      "experiments/highway/native/wr02_ticks.bin",
      "experiments/highway/native/wr03_ticks.bin",
      "experiments/highway/native/wr05_ticks.bin",
      "experiments/highway/native/wr10_ticks.bin",
    };
    for (const char* wf : wrFiles) {
      TickStream ts;
      if (ts.load(wf)) donors.push_back(traceDonor(sim, initS, ts, wf));
    }
  }

  KartState baseS = initS;
  int startTick = 0;
  KartState startState = initS;
  bool gotStart = (startS <= 0.01f);
  double seedExactFinish = 1e9;
  float prevBP = 0.f;
  for (int t = 0; t < seedTS.nTicks; ++t) {
    if (!gotStart && baseS.progress >= startS) { startTick = t; startState = baseS; gotStart = true; }
    prevBP = baseS.progress;
    sim.stepTick(baseS, seedTS.ev.data() + seedTS.off[t], seedTS.cnt[t]);
    if (baseS.finished) {
      float dp = std::max(0.01f, baseS.progress - prevBP);
      seedExactFinish = (double)baseS.finishMs - (std::max(0.f, baseS.progress - L2) / dp) * 8.0;
      break;
    }
  }

  TickVec prefixTicks;
  std::vector<GateElite> gateElites;
  if (tap12 && startS <= 0.01f) {
    // Seed BOTH unmodified WR00 (isRef=true, guarantees 100% survival) AND tap@12 (+16ms start booster)!
    KartState psRef = initS, psTap = initS;
    TickVec ref13, tap13;
    for (int t = 0; t <= 12; ++t) {
      std::vector<EdgeEvent> evR = donors[0].ticks[t];
      std::vector<EdgeEvent> evT = donors[0].ticks[t];
      if (t == 12) { evT.push_back({ 2, 0 }); evT.push_back({ 2, 1 }); }
      sim.stepTick(psRef, evR.data(), (int)evR.size());
      sim.stepTick(psTap, evT.data(), (int)evT.size());
      ref13.push_back(std::move(evR));
      tap13.push_back(std::move(evT));
    }
    startTick = 0; // segTicks starts from tick 0!
    gateElites.push_back({ psRef, std::move(ref13), (float)psRef.elapsedMs, true, 13 });
    gateElites.push_back({ psTap, std::move(tap13), (float)psTap.elapsedMs, false, 13 });
    std::printf("  [DUAL-SEED TAP12 + REF ENABLED] t=12 st=1 rem=%dms (+16ms start booster alongside exact REF!)\n", psTap.stateRemainingMs);
  } else {
    prefixTicks.assign(donors[0].ticks.begin(), donors[0].ticks.begin() + startTick);
    gateElites.push_back({ startState, {}, (float)startState.elapsedMs, true, startTick });
  }

  auto prims = buildPrims(chunk, useRef, useDonors, (int)donors.size(), allowEx);
  int nPrims = (int)prims.size();
  std::vector<float> gates;
  for (float g = startS + gateStep; g < endS - 60.f; g += gateStep) gates.push_back(g);
  gates.push_back(endS);

  std::printf("CUDA Multi-GPU Beam1636 (%d GPUs) | seed=%s (%.3fms) | [%.1f->%.1fm] | W=%d GW=%d chunk=%d prims=%d ref=%d donors=%zu tail=%d\n",
              nGpus, seedPath.c_str(), seedExactFinish, startS, endS, W, GW, chunk, nPrims, (int)useRef, donors.size(), (int)runTail);
  std::fflush(stdout);

  // Flatten donors
  std::vector<DonorMeta> dMetas;
  std::vector<int32_t> flatOff, flatCnt;
  std::vector<EdgeEvent> flatEv;
  std::vector<float> flatStations;
  std::vector<AccSnapGPU> flatAccs;
  for (const auto& d : donors) {
    DonorMeta m{ (int32_t)flatOff.size(), (int32_t)d.ticks.size(), (int32_t)flatEv.size(), 0 };
    dMetas.push_back(m);
    int32_t localOff = 0;
    for (int t = 0; t < m.nTicks; ++t) {
      flatOff.push_back(localOff);
      flatCnt.push_back((int32_t)d.ticks[t].size());
      localOff += (int32_t)d.ticks[t].size();
      flatEv.insert(flatEv.end(), d.ticks[t].begin(), d.ticks[t].end());
    }
    flatStations.insert(flatStations.end(), d.stations.begin(), d.stations.end());
    flatAccs.insert(flatAccs.end(), d.accs.begin(), d.accs.end());
  }

  TrackHeader th{ (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY, sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(), sim.track.trackLength, 0.f };
  sim1636_cuda::Tuning1636 tun{};
  std::memcpy(&tun, &sim.tun, sizeof(tun));

  // Initialize ALL CUDA GPUs in parallel!
  int capPerGpu = (W + nGpus - 1) / nGpus + 64;
  std::vector<GpuCtx> gpus(nGpus);
  for (int g = 0; g < nGpus; ++g) {
    gpus[g].devId = g;
    gpus[g].capParents = capPerGpu;
    CUDA_CHECK(cudaSetDevice(g));
    auto up = [&](const void* src, size_t bytes) {
      void* p = nullptr;
      CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(bytes, 16)));
      if (bytes > 0) CUDA_CHECK(cudaMemcpy(p, src, bytes, cudaMemcpyHostToDevice));
      return p;
    };
    gpus[g].dTris   = (sim1636_cuda::Triangle*)up(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
    gpus[g].dCO     = (int32_t*)up(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * 4);
    gpus[g].dCC     = (int32_t*)up(sim.track.cellCounts.data(), sim.track.cellCounts.size() * 4);
    gpus[g].dFT     = (int32_t*)up(sim.track.flatTris.data(), sim.track.flatTris.size() * 4);
    gpus[g].dRt     = (sim1636_cuda::RoutePt*)up(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));
    gpus[g].dPrims  = (BeamPrimGPU*)up(prims.data(), prims.size() * sizeof(BeamPrimGPU));
    gpus[g].dDonors = (DonorMeta*)up(dMetas.data(), dMetas.size() * sizeof(DonorMeta));
    gpus[g].dDOff   = (int32_t*)up(flatOff.data(), flatOff.size() * 4);
    gpus[g].dDCnt   = (int32_t*)up(flatCnt.data(), flatCnt.size() * 4);
    gpus[g].dDEv    = (sim1636_cuda::EdgeEvent*)up(flatEv.data(), flatEv.size() * sizeof(EdgeEvent));
    gpus[g].dDSta   = (float*)up(flatStations.data(), flatStations.size() * 4);
    gpus[g].dDAcc   = (AccSnapGPU*)up(flatAccs.data(), flatAccs.size() * sizeof(AccSnapGPU));
    CUDA_CHECK(cudaMalloc(&gpus[g].dParents, (size_t)capPerGpu * sizeof(sim1636_cuda::KartState)));
    CUDA_CHECK(cudaMalloc(&gpus[g].dParIsRef, (size_t)capPerGpu));
    CUDA_CHECK(cudaMalloc(&gpus[g].dParRefTick, (size_t)capPerGpu * 4));
    CUDA_CHECK(cudaMalloc(&gpus[g].dOut, (size_t)capPerGpu * nPrims * sizeof(ExpandOut)));
  }

  // Host staging buffers
  std::vector<KartState> hParents(W + 64);
  std::vector<uint8_t> hParIsRef(W + 64);
  std::vector<int32_t> hParRefTick(W + 64);
  std::vector<ExpandOut> hOut((size_t)(W + 64) * nPrims);

  auto tRun0 = std::chrono::steady_clock::now();
  uint64_t totalEvals = 0;

  for (size_t gi = 0; gi < gates.size(); ++gi) {
    float gTarget = gates[gi];
    bool isFinal = (gi + 1 == gates.size() && reachesFinish);
    auto tG0 = std::chrono::steady_clock::now();

    struct ActiveNode { KartState st; int32_t histIdx; uint8_t isRef; int32_t refTick; };
    std::vector<ActiveNode> active;
    active.reserve(W);
    for (int i = 0; i < (int)gateElites.size(); ++i) {
      active.push_back({ gateElites[i].st, -(i + 1), (uint8_t)(gateElites[i].isRef ? 1 : 0), gateElites[i].refTick });
    }
    std::vector<HistRec> hist;
    hist.reserve((size_t)W * 40);

    struct CrossedNode { KartState st; int32_t histIdx; float exactCrossMs; float score; uint8_t isRef; int32_t refTick; };
    std::vector<CrossedNode> crossed;
    float bestCrossMs = 1e9f;

    int maxWaves = (int)((gateStep + 180.f) / (chunk * 0.35f));
    if (maxWaves < 160) maxWaves = 160;
    if (maxWaves > 700) maxWaves = 700;

    for (int wave = 0; wave < maxWaves && !active.empty(); ++wave) {
      int nPar = (int)active.size();
      for (int i = 0; i < nPar; ++i) {
        hParents[i] = active[i].st;
        hParIsRef[i] = active[i].isRef;
        hParRefTick[i] = active[i].refTick;
      }
      int totalThr = nPar * nPrims;
      totalEvals += (uint64_t)totalThr;

      // Multi-GPU parallel dispatch!
      std::vector<std::thread> workers;
      workers.reserve(nGpus);
      for (int g = 0; g < nGpus; ++g) {
        int p0 = (nPar * g) / nGpus;
        int p1 = (nPar * (g + 1)) / nGpus;
        int cnt = p1 - p0;
        if (cnt <= 0) continue;
        workers.emplace_back([&, g, p0, cnt]() {
          CUDA_CHECK(cudaSetDevice(g));
          auto& ctx = gpus[g];
          CUDA_CHECK(cudaMemcpy(ctx.dParents, hParents.data() + p0, (size_t)cnt * sizeof(KartState), cudaMemcpyHostToDevice));
          CUDA_CHECK(cudaMemcpy(ctx.dParIsRef, hParIsRef.data() + p0, (size_t)cnt, cudaMemcpyHostToDevice));
          CUDA_CHECK(cudaMemcpy(ctx.dParRefTick, hParRefTick.data() + p0, (size_t)cnt * 4, cudaMemcpyHostToDevice));
          ExpandParams ep{ cnt, nPrims, chunk, (int32_t)donors.size(), gTarget, isFinal ? 1 : 0, L2, exMax };
          int nThr = cnt * nPrims;
          int blk = 128;
          int grd = (nThr + blk - 1) / blk;
          sim1636_cuda::beam_expand_wave<<<grd, blk>>>(
            th, tun, ctx.dTris, ctx.dCO, ctx.dCC, ctx.dFT, ctx.dRt,
            ctx.dParents, ctx.dParIsRef, ctx.dParRefTick, ctx.dPrims,
            ctx.dDonors, ctx.dDOff, ctx.dDCnt, ctx.dDEv, ctx.dDSta, ctx.dDAcc, ep, ctx.dOut);
          CUDA_CHECK(cudaMemcpy(hOut.data() + (size_t)p0 * nPrims, ctx.dOut, (size_t)nThr * sizeof(ExpandOut), cudaMemcpyDeviceToHost));
        });
      }
      for (auto& w : workers) w.join();

      struct CandRef { int idx; float sc; uint8_t isRef; uint32_t macroCell; uint64_t key; };
      std::unordered_map<uint64_t, CandRef> buckets;
      buckets.reserve((size_t)W * 2);
      std::vector<CandRef> overflowCands;
      overflowCands.reserve((size_t)W * 2);
      int refIdx = -1;

      for (int idx = 0; idx < totalThr; ++idx) {
        const ExpandOut& eo = hOut[idx];
        if (eo.crashed) continue;
        const KartState& st = *reinterpret_cast<const KartState*>(&eo.st);
        float lat, hdg, fwdAhead;
        computeLatHdg(sim.track, st, lat, hdg, fwdAhead);
        if (eo.crossed) {
          int ni = idx / nPrims;
          int pi = idx - ni * nPrims;
          int32_t hIdx = (int32_t)hist.size();
          hist.push_back({ active[ni].histIdx, (int16_t)pi, (int8_t)active[ni].isRef, (int8_t)eo.usedTicks, eo.donorTickUsed });
          float sc = isFinal ? eo.exactCrossMs : scoreNode(sim.track, st, eo.exactCrossMs, gTarget, L2, true, fwdAhead);
          if (eo.exactCrossMs < bestCrossMs) bestCrossMs = eo.exactCrossMs;
          crossed.push_back({ st, hIdx, eo.exactCrossMs, sc, eo.isRef, eo.refTick });
          continue;
        }
        if (bestCrossMs < 1e8f && (float)st.elapsedMs > bestCrossMs + 420.f) continue;

        float sc = scoreNode(sim.track, st, (float)st.elapsedMs, gTarget, L2, false, fwdAhead);
        if (eo.isRef) { refIdx = idx; continue; }

        int bP   = (int)std::floor(st.progress * 2.0f) & 0x3FFF;
        int bLat = std::clamp((int)std::floor((lat + 24.f) * 2.5f), 0, 127);
        int bHdg = std::clamp((int)std::floor((hdg + 1.57f) * 10.f), 0, 31);
        int bSpd = std::clamp((int)((st.cachedDisplaySpeedKmh - 120.f) * 0.28f), 0, 63);
        int bSl  = (st.speedSlots[0] == 6 ? 1 : 0) + (st.speedSlots[1] == 6 ? 1 : 0);
        int bEx  = std::clamp((int)(st.instantGauge / 150.f), 0, 7) + (st.instantAccelerationActive ? 8 : 0);
        int bDr  = ((st.drifting || st.oneSubstepDrift) ? 1 : 0) | ((st.driftLifecycleB50 > 0.f) ? 2 : 0);
        int bSt  = (st.physicsState == 2) ? 2 : ((st.physicsState == 3 || st.physicsState == 10) ? 1 : 0);
        uint64_t key = ((uint64_t)bP << 36) | ((uint64_t)bLat << 29) | ((uint64_t)bHdg << 24)
                     | ((uint64_t)bSpd << 18) | ((uint64_t)bSl << 16) | ((uint64_t)bEx << 12)
                     | ((uint64_t)bDr << 10) | ((uint64_t)bSt << 8)
                     | (uint64_t)(st.leftHeld ? 1 : 0) | ((uint64_t)(st.rightHeld ? 2 : 0)) | ((uint64_t)(st.rawDriftHeld ? 4 : 0));
        uint32_t macro = ((uint32_t)(bLat >> 4) << 9) | ((uint32_t)(bHdg >> 2) << 6) | ((uint32_t)bDr << 4) | ((uint32_t)bSl << 2) | (uint32_t)bSt;
        CandRef cr{ idx, sc, 0, macro, key };
        auto it = buckets.find(key);
        if (it == buckets.end()) buckets[key] = cr;
        else if (sc < it->second.sc) { if ((int)overflowCands.size() < W * 4) overflowCands.push_back(it->second); it->second = cr; }
        else { if ((int)overflowCands.size() < W * 4) overflowCands.push_back(cr); }
      }

      std::vector<CandRef> allCands;
      allCands.reserve(buckets.size());
      for (const auto& kv : buckets) allCands.push_back(kv.second);
      std::vector<CandRef> surv;
      surv.reserve(W);
      if ((int)allCands.size() <= W - 1) {
        surv.swap(allCands);
        int need = (W - 1) - (int)surv.size();
        if (need > 0 && !overflowCands.empty()) {
          if ((int)overflowCands.size() > need) {
            std::nth_element(overflowCands.begin(), overflowCands.begin() + need, overflowCands.end(),
              [](const CandRef& a, const CandRef& b) { return a.sc < b.sc; });
            overflowCands.resize(need);
          }
          surv.insert(surv.end(), overflowCands.begin(), overflowCands.end());
        }
      } else {
        std::unordered_map<uint32_t, int> bestMacro;
        bestMacro.reserve(2048);
        for (int i = 0; i < (int)allCands.size(); ++i) {
          auto it = bestMacro.find(allCands[i].macroCell);
          if (it == bestMacro.end() || allCands[i].sc < allCands[it->second].sc) bestMacro[allCands[i].macroCell] = i;
        }
        std::vector<uint8_t> taken(allCands.size(), 0);
        std::vector<int> macroPicks;
        macroPicks.reserve(bestMacro.size());
        for (const auto& kv : bestMacro) macroPicks.push_back(kv.second);
        std::sort(macroPicks.begin(), macroPicks.end(), [&](int a, int b) { return allCands[a].sc < allCands[b].sc; });
        int maxMacro = std::min((int)macroPicks.size(), (W - 1) / 2);
        for (int i = 0; i < maxMacro; ++i) { taken[macroPicks[i]] = 1; surv.push_back(allCands[macroPicks[i]]); }
        std::vector<CandRef> rem;
        rem.reserve(allCands.size() - surv.size());
        for (int i = 0; i < (int)allCands.size(); ++i) if (!taken[i]) rem.push_back(allCands[i]);
        int need = (W - 1) - (int)surv.size();
        if ((int)rem.size() > need) {
          std::nth_element(rem.begin(), rem.begin() + need, rem.end(), [](const CandRef& a, const CandRef& b) { return a.sc < b.sc; });
          rem.resize(need);
        }
        surv.insert(surv.end(), rem.begin(), rem.end());
      }
      if (refIdx >= 0) surv.push_back({ refIdx, -1e9f, 1, 0, 0 });

      std::vector<ActiveNode> nextActive;
      nextActive.reserve(surv.size());
      for (const auto& cr : surv) {
        const ExpandOut& eo = hOut[cr.idx];
        const KartState& st = *reinterpret_cast<const KartState*>(&eo.st);
        int ni = cr.idx / nPrims;
        int pi = cr.idx - ni * nPrims;
        int32_t hIdx = (int32_t)hist.size();
        hist.push_back({ active[ni].histIdx, (int16_t)pi, (int8_t)active[ni].isRef, (int8_t)eo.usedTicks, eo.donorTickUsed });
        nextActive.push_back({ st, hIdx, eo.isRef, eo.refTick });
      }
      active.swap(nextActive);
      if ((int)crossed.size() >= GW * 8 && bestCrossMs < 1e8f && wave > 15 && !active.empty()) {
        float minEl = 1e9f;
        for (const auto& a : active) if ((float)a.st.elapsedMs < minEl) minEl = (float)a.st.elapsedMs;
        if (minEl > bestCrossMs + 220.f) break;
      }
    }

    if (crossed.empty()) { std::printf("  [Gate %zu -> %.1fm] FAILED (0 survivors)!\n", gi, gTarget); return 1; }

    std::unordered_map<uint64_t, int> gBuckets;
    std::vector<int> gOverflow;
    int refCrossIdx = -1;
    for (int i = 0; i < (int)crossed.size(); ++i) {
      const auto& c = crossed[i];
      if (c.isRef && (refCrossIdx < 0 || c.exactCrossMs < crossed[refCrossIdx].exactCrossMs)) refCrossIdx = i;
      float lat, hdg, fwdA;
      computeLatHdg(sim.track, c.st, lat, hdg, fwdA);
      int bLat = std::clamp((int)std::floor((lat + 24.f) * 2.5f), 0, 127);
      int bHdg = std::clamp((int)std::floor((hdg + 1.57f) * 10.f), 0, 31);
      int bSl  = (c.st.speedSlots[0] == 6 ? 1 : 0) + (c.st.speedSlots[1] == 6 ? 1 : 0);
      int bEx  = std::clamp((int)(c.st.instantGauge / 150.f), 0, 7) + (c.st.instantAccelerationActive ? 8 : 0);
      int bSpd = std::clamp((int)((c.st.cachedDisplaySpeedKmh - 120.f) * 0.28f), 0, 63);
      int bG   = std::clamp((int)(c.st.committedGauge / 860.f), 0, 5);
      uint64_t key = ((uint64_t)bLat << 26) | ((uint64_t)bHdg << 21) | ((uint64_t)bSl << 19)
                   | ((uint64_t)bEx << 15) | ((uint64_t)bSpd << 9) | ((uint64_t)bG << 6)
                   | (uint64_t)(c.st.physicsState & 0xF);
      auto it = gBuckets.find(key);
      if (it == gBuckets.end()) gBuckets[key] = i;
      else if (c.score < crossed[it->second].score) { gOverflow.push_back(it->second); it->second = i; }
      else gOverflow.push_back(i);
    }
    std::vector<int> keep;
    keep.reserve(std::max<size_t>(gBuckets.size() + 1, GW + 1));
    std::vector<int> allUniq;
    allUniq.reserve(gBuckets.size());
    for (const auto& kv : gBuckets) allUniq.push_back(kv.second);
    std::sort(allUniq.begin(), allUniq.end(), [&](int a, int b) { return crossed[a].score < crossed[b].score; });

    if (refCrossIdx >= 0 && !isFinal) {
      // EX + Nitro Budget Pareto Protection: reserve >= 50% of GW strictly for candidates matching/beating REF's EX & nitro budget!
      const auto& rc = crossed[refCrossIdx].st;
      float refEx = rc.instantGauge;
      int refSl = (rc.speedSlots[0] == 6 ? 1 : 0) + (rc.speedSlots[1] == 6 ? 1 : 0);
      std::vector<uint8_t> picked(crossed.size(), 0);
      int halfGW = GW / 2;
      // 1) First fill up to halfGW with EX+nitro-preserved candidates!
      for (int ci : allUniq) {
        if ((int)keep.size() >= halfGW) break;
        const auto& cs = crossed[ci].st;
        int csl = (cs.speedSlots[0] == 6 ? 1 : 0) + (cs.speedSlots[1] == 6 ? 1 : 0);
        if ((cs.instantGauge >= refEx - 35.f || (rc.instantAccelerationActive && cs.instantAccelerationActive)) && csl >= refSl) {
          keep.push_back(ci); picked[ci] = 1;
        }
      }
      // 2) Fill remaining GW with best unrestricted candidates (allows discovering genuinely faster alternative EX/nitro budgets!)
      for (int ci : allUniq) {
        if ((int)keep.size() >= GW) break;
        if (!picked[ci]) { keep.push_back(ci); picked[ci] = 1; }
      }
      if ((int)keep.size() < GW && !gOverflow.empty()) {
        int need = GW - (int)keep.size();
        if ((int)gOverflow.size() > need) {
          std::nth_element(gOverflow.begin(), gOverflow.begin() + need, gOverflow.end(),
            [&](int a, int b) { return crossed[a].score < crossed[b].score; });
          gOverflow.resize(need);
        }
        keep.insert(keep.end(), gOverflow.begin(), gOverflow.end());
      }
    } else {
      keep = std::move(allUniq);
      if ((int)keep.size() > GW) keep.resize(GW);
      else if ((int)keep.size() < GW && !gOverflow.empty()) {
        int need = GW - (int)keep.size();
        if ((int)gOverflow.size() > need) {
          std::nth_element(gOverflow.begin(), gOverflow.begin() + need, gOverflow.end(),
            [&](int a, int b) { return crossed[a].score < crossed[b].score; });
          gOverflow.resize(need);
        }
        keep.insert(keep.end(), gOverflow.begin(), gOverflow.end());
      }
    }
    if (refCrossIdx >= 0 && std::find(keep.begin(), keep.end(), refCrossIdx) == keep.end()) keep.push_back(refCrossIdx);

    std::vector<GateElite> nextGate;
    nextGate.reserve(keep.size());
    float refMsAtGate = 0.f;
    for (int ci : keep) {
      const auto& c = crossed[ci];
      if (c.isRef) refMsAtGate = c.exactCrossMs;
      std::vector<HistRec> chain;
      int curH = c.histIdx;
      while (curH >= 0) { chain.push_back(hist[curH]); curH = hist[curH].parentHistIdx; }
      int rootIdx = -(curH + 1);
      std::reverse(chain.begin(), chain.end());

      GateElite ge;
      ge.segTicks = gateElites[rootIdx].segTicks;
      KartState s = gateElites[rootIdx].st;
      for (const auto& hr : chain) replayPrimCPU(sim, s, prims[hr.primIdx], donors, hr.wasRef != 0, hr.donorTickUsed, hr.usedTicks, ge.segTicks);
      ge.st = s;
      float pDiff = std::hypot(s.pos.x - c.st.pos.x, s.pos.z - c.st.pos.z);
      if (pDiff > 1e-3f) {
        static int warnCnt = 0;
        if (++warnCnt <= 5) std::fprintf(stderr, "  [WARN Gate %zu] CPU/GPU parity diff=%.6fm\n", gi + 1, pDiff);
      }
      ge.exactCrossMs = c.exactCrossMs;
      ge.isRef = c.isRef != 0;
      ge.refTick = c.refTick;
      nextGate.push_back(std::move(ge));
    }

    double gSec = std::chrono::duration<double>(std::chrono::steady_clock::now() - tG0).count();
    const auto& best = nextGate[0];
    float bestRawT = 1e9f; int bestRawI = 0;
    for (int i = 0; i < (int)nextGate.size(); ++i) if (nextGate[i].exactCrossMs < bestRawT) { bestRawT = nextGate[i].exactCrossMs; bestRawI = i; }
    std::printf("  Gate %2zu/%zu (%.1fm): kept=%zu/%zu | bestScore=%.2fms (v=%.1f sl=%d ex=%.0f%%) | fastest=%.2fms (v=%.1f sl=%d ex=%.0f%%) | ref=%.2fms | %.2fs\n",
      gi + 1, gates.size(), gTarget, nextGate.size(), crossed.size(),
      best.exactCrossMs, best.st.cachedDisplaySpeedKmh, (best.st.speedSlots[0]==6)+(best.st.speedSlots[1]==6), best.st.instantGauge/10.4f,
      nextGate[bestRawI].exactCrossMs, nextGate[bestRawI].st.cachedDisplaySpeedKmh,
      (nextGate[bestRawI].st.speedSlots[0]==6)+(nextGate[bestRawI].st.speedSlots[1]==6), nextGate[bestRawI].st.instantGauge/10.4f,
      refMsAtGate, gSec);
    std::fflush(stdout);
    gateElites.swap(nextGate);
  }

  double totSec = std::chrono::duration<double>(std::chrono::steady_clock::now() - tRun0).count();
  std::printf("CUDA Beam finished in %.2fs (%.2fM GPU evals, %.2fM evals/s = %.2fB ticks/s!)\n",
              totSec, totalEvals / 1e6, (totalEvals / totSec) / 1e6, (totalEvals * (double)chunk / totSec) / 1e9);

  double bestFinalMs = 1e9;
  TickVec bestFullTicks;

  if (reachesFinish) {
    std::vector<int> fins;
    for (int i = 0; i < (int)gateElites.size(); ++i) {
      if (gateElites[i].st.finished && gateElites[i].st.hardCrashes == 0) fins.push_back(i);
    }
    std::sort(fins.begin(), fins.end(), [&](int a, int b) { return gateElites[a].exactCrossMs < gateElites[b].exactCrossMs; });
    std::printf("  Top clean finishers (%zu total):\n", fins.size());
    int shown = 0, savedAlt = 0;
    for (int idx : fins) {
      const auto& g = gateElites[idx];
      int diffT = 0;
      for (size_t k = 0; k < g.segTicks.size() && startTick + k < donors[0].ticks.size(); ++k) {
        const auto& a = g.segTicks[k]; const auto& b = donors[0].ticks[startTick + k];
        if (a.size() != b.size() || (a.size() > 0 && std::memcmp(a.data(), b.data(), a.size() * sizeof(EdgeEvent)) != 0)) diffT++;
      }
      if (shown == 0 || (diffT >= 10 && shown < 15)) {
        std::printf("    #%2d: exact=%9.3fms (%+7.3fms) L1=%d v=%.1f sl=%d ex=%2.0f%% cr=%u ref=%d diffTicks=%d\n",
          shown + 1, g.exactCrossMs, g.exactCrossMs - seedExactFinish, g.st.lap1Ms, g.st.cachedDisplaySpeedKmh,
          (g.st.speedSlots[0]==6)+(g.st.speedSlots[1]==6), g.st.instantGauge/10.4f, g.st.resultCrashCount, (int)g.isRef, diffT);
        shown++;
      }
      if (!g.isRef && diffT >= 12 && savedAlt < 5) {
        TickVec altFull = prefixTicks;
        altFull.insert(altFull.end(), g.segTicks.begin(), g.segTicks.end());
        std::string altPath = outPath + ".alt" + std::to_string(savedAlt) + ".bin";
        saveTicksBin(altPath.c_str(), altFull);
        savedAlt++;
      }
    }
    if (!fins.empty()) {
      int winIdx = fins[0];
      bestFinalMs = gateElites[winIdx].exactCrossMs;
      bestFullTicks = prefixTicks;
      bestFullTicks.insert(bestFullTicks.end(), gateElites[winIdx].segTicks.begin(), gateElites[winIdx].segTicks.end());
    }
  } else if (runTail) {
    int nCands = (int)gateElites.size();
    int nVar = 21;
    std::vector<KartState> cStates(nCands);
    for (int i = 0; i < nCands; ++i) cStates[i] = gateElites[i].st;
    std::vector<TailOut> tailRes((size_t)nCands * nVar);
    auto tT0 = std::chrono::steady_clock::now();
    std::vector<std::thread> tWorkers;
    for (int g = 0; g < nGpus; ++g) {
      int c0 = (nCands * g) / nGpus;
      int c1 = (nCands * (g + 1)) / nGpus;
      int cnt = c1 - c0;
      if (cnt <= 0) continue;
      tWorkers.emplace_back([&, g, c0, cnt]() {
        CUDA_CHECK(cudaSetDevice(g));
        auto& ctx = gpus[g];
        sim1636_cuda::KartState* dC = nullptr;
        TailOut* dTO = nullptr;
        CUDA_CHECK(cudaMalloc(&dC, (size_t)cnt * sizeof(KartState)));
        CUDA_CHECK(cudaMalloc(&dTO, (size_t)cnt * nVar * sizeof(TailOut)));
        CUDA_CHECK(cudaMemcpy(dC, cStates.data() + c0, (size_t)cnt * sizeof(KartState), cudaMemcpyHostToDevice));
        TailParams tp{ cnt, nVar, (int32_t)donors[0].ticks.size(), 12000, L2, 0, 0, 0 };
        int nThr = cnt * nVar;
        int blk = 128;
        int grd = (nThr + blk - 1) / blk;
        sim1636_cuda::tail_rejoin_eval<<<grd, blk>>>(
          th, tun, ctx.dTris, ctx.dCO, ctx.dCC, ctx.dFT, ctx.dRt,
          dC, ctx.dDOff, ctx.dDCnt, ctx.dDEv, ctx.dDSta, ctx.dDAcc, tp, dTO);
        CUDA_CHECK(cudaMemcpy(tailRes.data() + (size_t)c0 * nVar, dTO, (size_t)nThr * sizeof(TailOut), cudaMemcpyDeviceToHost));
        cudaFree(dC); cudaFree(dTO);
      });
    }
    for (auto& w : tWorkers) w.join();
    double tailSec = std::chrono::duration<double>(std::chrono::steady_clock::now() - tT0).count();
    int cleanFin = 0, winC = -1, winStartT = 0, winTotT = 0;
    for (int i = 0; i < nCands * nVar; ++i) {
      if (tailRes[i].hardCrashes == 0 && tailRes[i].exactFinishMs < 1e8f) {
        cleanFin++;
        if (tailRes[i].exactFinishMs < bestFinalMs) {
          bestFinalMs = tailRes[i].exactFinishMs;
          winC = i / nVar;
          winStartT = tailRes[i].startDonorT;
          winTotT = tailRes[i].totalTicks;
        }
      }
    }
    std::printf("CUDA Multi-GPU Tail Rejoin (%d x %d = %d full races in %.2fs): cleanFin=%d | bestExact=%.3fms (Δ=%+.3fms)\n",
                nCands, nVar, nCands * nVar, tailSec, cleanFin, bestFinalMs, bestFinalMs - seedExactFinish);
    if (winC >= 0) {
      bestFullTicks = prefixTicks;
      bestFullTicks.insert(bestFullTicks.end(), gateElites[winC].segTicks.begin(), gateElites[winC].segTicks.end());
      KartState s = gateElites[winC].st;
      std::vector<EdgeEvent> recEv;
      appendReconcileCPU(s, donors[0].accs[winStartT], recEv);
      for (int k = 0; k < winTotT; ++k) {
        std::vector<EdgeEvent> ev;
        if (k == 0) ev = recEv;
        int dt = winStartT + k;
        if (dt < (int)donors[0].ticks.size()) ev.insert(ev.end(), donors[0].ticks[dt].begin(), donors[0].ticks[dt].end());
        else if (s.forwardSource == 0) ev.push_back({ 2, 1 });
        sim.stepTick(s, ev.data(), (int)ev.size());
        bestFullTicks.push_back(std::move(ev));
        if (s.finished) break;
      }
    }
    // Always save top-3 fastest non-ref gateElites spliced with donor[0] tail so ChainLock can bridge them!
    {
      std::vector<int> gOrd(gateElites.size());
      for (size_t i = 0; i < gOrd.size(); ++i) gOrd[i] = (int)i;
      std::sort(gOrd.begin(), gOrd.end(), [&](int a, int b) { return gateElites[a].exactCrossMs < gateElites[b].exactCrossMs; });
      int savedG = 0;
      for (int gi2 : gOrd) {
        if (savedG >= 3) break;
        const auto& ge = gateElites[gi2];
        if (ge.isRef) continue;
        int joinT = (int)(std::lower_bound(donors[0].stations.begin(), donors[0].stations.end(), ge.st.progress) - donors[0].stations.begin());
        if (joinT >= (int)donors[0].ticks.size()) joinT = (int)donors[0].ticks.size() - 1;
        TickVec full = prefixTicks;
        full.insert(full.end(), ge.segTicks.begin(), ge.segTicks.end());
        KartState s = ge.st;
        std::vector<EdgeEvent> recEv;
        appendReconcileCPU(s, donors[0].accs[joinT], recEv);
        for (int dt = joinT; dt < (int)donors[0].ticks.size(); ++dt) {
          std::vector<EdgeEvent> ev;
          if (dt == joinT) ev = recEv;
          ev.insert(ev.end(), donors[0].ticks[dt].begin(), donors[0].ticks[dt].end());
          full.push_back(std::move(ev));
        }
        std::string gp = outPath + ".gate" + std::to_string(savedG) + ".bin";
        saveTicksBin(gp.c_str(), full);
        int gainTicks = joinT - (int)(prefixTicks.size() + ge.segTicks.size());
        std::printf("  SAVED GATE-ELITE #%d: %s | gateExact=%.3fms (v=%.1f sl=%d ex=%.0f%%) segEnd=%zu joinT=%d (gain=%+d ticks)\n",
                    savedG, gp.c_str(), ge.exactCrossMs, ge.st.cachedDisplaySpeedKmh,
                    (ge.st.speedSlots[0]==6)+(ge.st.speedSlots[1]==6), ge.st.instantGauge/10.4f,
                    prefixTicks.size() + ge.segTicks.size(), joinT, gainTicks);
        savedG++;
      }
    }
  }

  if (!bestFullTicks.empty()) {
    KartState vs = initS;
    float prevP = 0.f;
    for (size_t t = 0; t < bestFullTicks.size(); ++t) {
      prevP = vs.progress;
      sim.stepTick(vs, bestFullTicks[t].data(), (int)bestFullTicks[t].size());
      if (vs.finished) { bestFullTicks.resize(t + 1); break; }
    }
    float dp = std::max(0.01f, vs.progress - prevP);
    double vExact = (double)vs.finishMs - (std::max(0.f, vs.progress - L2) / dp) * 8.0;
    std::printf("CPU VERIFY: finished=%d hc=%d cr=%u L1=%d finishMs=%d exact=%.3fms (vs seed %.3fms -> %+.3fms)\n",
                (int)vs.finished, vs.hardCrashes, vs.resultCrashCount, vs.lap1Ms, vs.finishMs, vExact, seedExactFinish, vExact - seedExactFinish);
    if (vs.finished && vs.hardCrashes == 0) {
      saveTicksJson(outPath.c_str(), bestFullTicks, vExact, vs.finishMs);
      std::printf("SAVED: %s\n", outPath.c_str());
    }
  }
  return 0;
}
