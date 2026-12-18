/**
 * coord1636.cpp — Full-Race Checkpointed 10-Core C++20 Coordinate Descent + Multi-Edge Optimizer
 * for stock-1636 (Light Knight Xun) on village_R01 (2 laps, 8ms native ticks).
 *
 * Precomputes KartState checkpoints for EVERY tick t=0..N-1 (~4.5 MB in L3 cache).
 * Every candidate evaluation starts at ckpt[minMutTick] -> zero wasted prefix simulation!
 *
 * Exhaustively sweeps (backward from finish -> start across ALL 11,373 ticks):
 *   1. Single-edge shifts ±1..±4 ticks + single-edge deletion
 *   2. Paired press/release shifts (L, R, Drift) + duration tweaks + pair deletion
 *   3. Heading-balanced edge dipoles (tA+d, tB-d) and coupled shifts (tA+d, tB+d)
 *   4. Nitro (action=5) & EX (action=8) timing sweeps ±1..±32 ticks
 *   5. Zero-drop {2:1} short-boost upgrade insertion at every b50>0 opportunity (even over st=3/10!)
 *   6. Multi-edge focused stochastic polish around top gain zones
 */
#include "loader.hpp"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

using namespace sim1636;

using TickVec = std::vector<std::vector<EdgeEvent>>;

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
  std::fprintf(fp, "{\"format\":\"kartweb-trajectory-v1\",\"vehicleId\":1636,\"trackId\":\"village_R01\",\"laps\":2,\"speed\":7,\"dualBoostAuto\":false,\"startOffset\":0,\"tickMs\":8,\"totalTicks\":%zu,\"finishMs\":%d,\"exactFinishMs\":%.3f,\"ticks\":[",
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

static inline double computeExactFinishMs(const KartState& s, float prevZ, float sfZ) {
  double dz = std::max(1e-4, static_cast<double>(prevZ) - static_cast<double>(s.pos.z));
  double overZ = std::max(0.0, static_cast<double>(sfZ) - static_cast<double>(s.pos.z));
  return static_cast<double>(s.finishMs) - (overZ / dz) * 8.0;
}

struct TraceCache {
  std::vector<KartState> pre; // pre[t] = state BEFORE tick t
  double exactMs = 1e9;
  int finishMs = 0;
  int lap1Ms = 0;
  int usedTicks = 0;
  int hardCrashes = 0;
  int chargerGrazes = 0;

  void build(const Sim1636& sim, const KartState& init, const TickVec& ticks, float L2) {
    (void)L2;
    const float sfZ = sim.track.route[0].z;
    pre.clear();
    pre.reserve(ticks.size() + 8);
    KartState s = init;
    float prevZ = s.pos.z;
    exactMs = 1e9; finishMs = 0; lap1Ms = 0; usedTicks = (int)ticks.size();
    for (int t = 0; t < (int)ticks.size() + 30; ++t) {
      pre.push_back(s);
      const EdgeEvent* ptr = (t < (int)ticks.size() && !ticks[t].empty()) ? ticks[t].data() : nullptr;
      int cnt = (t < (int)ticks.size()) ? (int)ticks[t].size() : 0;
      sim.stepTick(s, ptr, cnt);
      if (s.finished) {
        exactMs = computeExactFinishMs(s, prevZ, sfZ);
        finishMs = s.finishMs;
        lap1Ms = s.lap1Ms;
        usedTicks = t + 1;
        hardCrashes = s.hardCrashes;
        chargerGrazes = s.chargerGrazes;
        return;
      }
      prevZ = s.pos.z;
    }
    hardCrashes = s.hardCrashes;
    chargerGrazes = s.chargerGrazes;
  }
};

struct Patch {
  int t;
  std::vector<EdgeEvent> ev;
};

// Zero-copy evaluation from ckpt[startT] using a tiny sorted list of tick overrides!
struct EvalOut {
  bool clean = false;
  double exactMs = 1e9;
  int finishMs = 0;
  int usedTicks = 0;
};

static EvalOut evalPatches(
    const Sim1636& sim, const TraceCache& cache, const TickVec& base,
    const Patch* patches, int nPatches, int startT, float L2) {
  (void)L2;
  const float sfZ = sim.track.route[0].z;
  if (startT < 0 || startT >= (int)cache.pre.size()) return {};
  KartState s = cache.pre[startT];
  if (s.hardCrashes > 0) return {};
  float prevZ = s.pos.z;
  int n = (int)base.size();
  int maxT = std::min(n + 30, cache.usedTicks + 25);
  int pi = 0;
  for (int t = startT; t < maxT; ++t) {
    const EdgeEvent* ptr = nullptr;
    int cnt = 0;
    if (pi < nPatches && patches[pi].t == t) {
      cnt = (int)patches[pi].ev.size();
      ptr = cnt ? patches[pi].ev.data() : nullptr;
      pi++;
    } else if (t < n) {
      cnt = (int)base[t].size();
      ptr = cnt ? base[t].data() : nullptr;
    }
    sim.stepTick(s, ptr, cnt);
    if (s.hardCrashes > 0) return {};
    if (s.finished) {
      return { true, computeExactFinishMs(s, prevZ, sfZ), s.finishMs, t + 1 };
    }
    prevZ = s.pos.z;
  }
  return {};
}

struct MoveCand {
  std::vector<Patch> patches;
  int startT = 0;
  std::string desc;
};

static void normalizePatches(MoveCand& m) {
  std::sort(m.patches.begin(), m.patches.end(), [](const Patch& a, const Patch& b) { return a.t < b.t; });
  m.startT = m.patches.empty() ? 0 : m.patches[0].t;
}

static void applyMove(TickVec& ticks, const MoveCand& m, int usedTicks) {
  for (const auto& p : m.patches) {
    if (p.t >= (int)ticks.size()) ticks.resize(p.t + 1);
    ticks[p.t] = p.ev;
  }
  if (usedTicks > 0 && usedTicks < (int)ticks.size()) ticks.resize(usedTicks);
}

struct XorShift64 {
  uint64_t x;
  explicit XorShift64(uint64_t s) : x(s ? s : 88172645463325252ULL) {}
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline double u01() { return (next() >> 11) * (1.0 / 9007199254740992.0); }
  inline int randint(int n) { return n > 0 ? (int)(next() % (uint64_t)n) : 0; }
};

int main(int argc, char** argv) {
  std::string seedBin = "experiments/highway/native/out_s2a_l2mid.trajectory.json.bin";
  std::string outPath = "experiments/highway/native/out_coord.trajectory.json";
  int startTick = 0;
  int endTick = 11400;
  int maxRounds = 6;
  double budgetSecs = 120.0;
  int nThreads = std::max(1, (int)std::thread::hardware_concurrency());

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--seed-bin" && i + 1 < argc) seedBin = argv[++i];
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--start-tick" && i + 1 < argc) startTick = std::stoi(argv[++i]);
    else if (a == "--end-tick" && i + 1 < argc) endTick = std::stoi(argv[++i]);
    else if (a == "--rounds" && i + 1 < argc) maxRounds = std::stoi(argv[++i]);
    else if (a == "--secs" && i + 1 < argc) budgetSecs = std::stod(argv[++i]);
    else if (a == "--threads" && i + 1 < argc) nThreads = std::stoi(argv[++i]);
  }

  Sim1636 sim;
  KartState init;
  std::vector<RefCheck> checks;
  TickStream ts;
  if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
      !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, init, checks) ||
      !ts.load(seedBin.c_str())) {
    std::fprintf(stderr, "Failed to load native scene or seed %s!\n", seedBin.c_str());
    return 1;
  }

  const float L2 = sim.track.trackLength * 2.f;
  TickVec best = streamToVec(ts);
  TraceCache cache;
  cache.build(sim, init, best, L2);
  double initMs = cache.exactMs;
  double bestMs = cache.exactMs;
  if (cache.usedTicks < (int)best.size()) best.resize(cache.usedTicks);

  std::printf("=== C++20 coord1636 | seed=%s | exact=%.3fms (fin=%d, L1=%d, hc=%d, cr=%d) | range=[%d..%d] | %.0fs on %d cores ===\n",
    seedBin.c_str(), bestMs, cache.finishMs, cache.lap1Ms, cache.hardCrashes, cache.chargerGrazes,
    startTick, std::min(endTick, cache.usedTicks), budgetSecs, nThreads);
  std::fflush(stdout);

  auto t0 = std::chrono::steady_clock::now();
  auto elapsed = [&]() { return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); };

  uint64_t totalEvals = 0;
  int totalWins = 0;

  // Helper: evaluate a batch of candidate moves in parallel, return index of best improving move (or -1)
  auto evalBatch = [&](const std::vector<MoveCand>& cands, int& bestIdx, EvalOut& bestEv) {
    bestIdx = -1;
    bestEv = {};
    if (cands.empty()) return;
    std::vector<EvalOut> results(cands.size());
    std::atomic<size_t> cursor{0};
    std::vector<std::thread> ths;
    for (int ti = 0; ti < nThreads; ++ti) {
      ths.emplace_back([&]() {
        while (true) {
          size_t idx = cursor.fetch_add(1, std::memory_order_relaxed);
          if (idx >= cands.size()) break;
          const auto& m = cands[idx];
          results[idx] = evalPatches(sim, cache, best, m.patches.data(), (int)m.patches.size(), m.startT, L2);
        }
      });
    }
    for (auto& th : ths) th.join();
    totalEvals += cands.size();
    double thr = bestMs - 0.002;
    for (size_t i = 0; i < cands.size(); ++i) {
      if (results[i].clean && results[i].exactMs < thr) {
        thr = results[i].exactMs;
        bestIdx = (int)i;
        bestEv = results[i];
      }
    }
  };

  auto acceptWin = [&](const MoveCand& m, const EvalOut& ev) {
    applyMove(best, m, ev.usedTicks);
    cache.build(sim, init, best, L2);
    bestMs = cache.exactMs;
    totalWins++;
    std::printf("  [%.1fs] 🏆 #%d: exact=%.3fms (fin=%d, L1=%d, Δseed=%+.3fms, ΔWR00=%+.3fms) | %s\n",
      elapsed(), totalWins, bestMs, cache.finishMs, cache.lap1Ms, bestMs - initMs, bestMs - 90983.610, m.desc.c_str());
    std::fflush(stdout);
    saveTicksJson(outPath.c_str(), best, bestMs, cache.finishMs);
  };

  // Sweep backward in 1500-tick overlapping windows so later wins lock in first AND cascade cleanly!
  // Plus full-range passes on nitro/EX/{2:1} and micro-ops!
  for (int round = 1; round <= maxRounds && elapsed() < budgetSecs; ++round) {
    int roundWinsStart = totalWins;
    int N = std::min(endTick, (int)best.size() - 2);
    int loAll = std::max(1, startTick);

    std::printf("\n--- Round %d (%.1fs elapsed, best=%.3fms, evals=%llu) ---\n",
      round, elapsed(), bestMs, (unsigned long long)totalEvals);
    std::fflush(stdout);

    // PASS A: Exhaustive Nitro (5), EX (8), and {2:1} W-tap sweep across entire range!
    {
      std::vector<MoveCand> cands;
      // 1) Shift every existing nitro (5) and EX (8) by ±1..±24 ticks
      for (int t = loAll; t <= N; ++t) {
        for (int ei = 0; ei < (int)best[t].size(); ++ei) {
          uint8_t act = best[t][ei].action;
          if ((act == 5 || act == 8) && best[t][ei].down) {
            int maxD = (act == 8) ? 28 : 16;
            for (int d = -maxD; d <= maxD; ++d) {
              if (d == 0) continue;
              int nt = t + d;
              if (nt < loAll || nt > N) continue;
              MoveCand m;
              auto evFrom = best[t];
              std::vector<EdgeEvent> moved;
              auto it = evFrom.begin();
              while (it != evFrom.end()) {
                if (it->action == act) { moved.push_back(*it); it = evFrom.erase(it); }
                else ++it;
              }
              auto evTo = best[nt];
              evTo.insert(evTo.end(), moved.begin(), moved.end());
              m.patches.push_back({ t, std::move(evFrom) });
              m.patches.push_back({ nt, std::move(evTo) });
              normalizePatches(m);
              char buf[64]; std::snprintf(buf, sizeof(buf), "%s@%d%+d", act == 8 ? "EX" : "NIT", t, d);
              m.desc = buf;
              cands.push_back(std::move(m));
            }
          }
        }
      }
      // 2) Test inserting zero-drop {2:1} short-boost upgrade at EVERY tick where b50 > 0 & st != 2!
      for (int t = loAll; t <= N && t < (int)cache.pre.size(); ++t) {
        const auto& st = cache.pre[t];
        if (st.driftLifecycleB50 > 0.f && (st.physicsState == 0 || st.physicsState == 3 || st.physicsState == 10 || (st.physicsState == 2 && st.driftLifecycleB44 < 0.20f))) {
          bool already = false;
          for (const auto& e : best[t]) if (e.action == 2 && e.down) already = true;
          if (already) continue;
          MoveCand m;
          auto ev = best[t];
          ev.push_back({ 2, 1 });
          m.patches.push_back({ t, std::move(ev) });
          normalizePatches(m);
          char buf[64]; std::snprintf(buf, sizeof(buf), "w21@%d(st%d)", t, st.physicsState);
          m.desc = buf;
          cands.push_back(std::move(m));
        }
      }
      int bi; EvalOut bev;
      evalBatch(cands, bi, bev);
      if (bi >= 0) acceptWin(cands[bi], bev);
    }

    // PASS B: Backward sliding windows (every 900 ticks from finish -> start):
    // In each window, greedily test ALL single-edge shifts, paired shifts/deletions, and dipoles!
    const int winSize = 900;
    for (int wHi = N; wHi >= loAll && elapsed() < budgetSecs; wHi -= 750) {
      int wLo = std::max(loAll, wHi - winSize);
      bool improvedInWin = true;
      int winIter = 0;
      while (improvedInWin && winIter < 8 && elapsed() < budgetSecs) {
        improvedInWin = false;
        winIter++;
        int curN = std::min(wHi, (int)best.size() - 2);
        if (curN <= wLo + 4) break;

        // Collect all edges & pairs in [wLo..curN]
        struct EdgeRef { int t, ei; EdgeEvent e; };
        std::vector<EdgeRef> edges;
        struct PairRef { int t1, ei1, t2, ei2; uint8_t act; };
        std::vector<PairRef> pairs;

        for (int t = wLo; t <= curN; ++t) {
          for (int ei = 0; ei < (int)best[t].size(); ++ei) {
            edges.push_back({ t, ei, best[t][ei] });
            const auto& e = best[t][ei];
            if ((e.action == 0 || e.action == 1 || e.action == 4) && e.down) {
              for (int k = t + 1; k <= std::min(curN, t + 120); ++k) {
                bool found = false;
                for (int ej = 0; ej < (int)best[k].size(); ++ej) {
                  if (best[k][ej].action == e.action && !best[k][ej].down) {
                    pairs.push_back({ t, ei, k, ej, e.action });
                    found = true; break;
                  }
                }
                if (found) break;
              }
            }
          }
        }

        std::vector<MoveCand> cands;
        cands.reserve(edges.size() * 7 + pairs.size() * 10);

        // 1) Single-edge shifts ±1..±3 + deletion
        const int shifts1[6] = { -3, -2, -1, 1, 2, 3 };
        for (const auto& er : edges) {
          for (int d : shifts1) {
            int nt = er.t + d;
            if (nt < loAll || nt > curN) continue;
            MoveCand m;
            auto evA = best[er.t]; evA.erase(evA.begin() + er.ei);
            auto evB = best[nt]; evB.push_back(er.e);
            m.patches.push_back({ er.t, std::move(evA) });
            m.patches.push_back({ nt, std::move(evB) });
            normalizePatches(m);
            char buf[64]; std::snprintf(buf, sizeof(buf), "sh(a%u:%d@%d%+d)", er.e.action, er.e.down, er.t, d);
            m.desc = buf;
            cands.push_back(std::move(m));
          }
          // Single-edge deletion (great for stripping redundant taps!)
          if (er.e.action == 2 || er.e.action == 4 || er.e.action == 5) {
            MoveCand m;
            auto evA = best[er.t]; evA.erase(evA.begin() + er.ei);
            m.patches.push_back({ er.t, std::move(evA) });
            normalizePatches(m);
            char buf[64]; std::snprintf(buf, sizeof(buf), "del(a%u:%d@%d)", er.e.action, er.e.down, er.t);
            m.desc = buf;
            cands.push_back(std::move(m));
          }
        }

        // 2) Paired press/release shifts (rigid shift ±1..±4, expand/shrink ±1..±2, and pair deletion!)
        const int pShifts[8] = { -4, -3, -2, -1, 1, 2, 3, 4 };
        for (const auto& pr : pairs) {
          // Rigid shift
          for (int d : pShifts) {
            int nt1 = pr.t1 + d, nt2 = pr.t2 + d;
            if (nt1 < loAll || nt2 > curN) continue;
            MoveCand m;
            std::vector<int> touched = { pr.t1, pr.t2, nt1, nt2 };
            std::sort(touched.begin(), touched.end());
            touched.erase(std::unique(touched.begin(), touched.end()), touched.end());
            std::vector<std::pair<int, std::vector<EdgeEvent>>> mp;
            for (int tt : touched) mp.push_back({ tt, best[tt] });
            auto getV = [&](int tt) -> std::vector<EdgeEvent>& {
              for (auto& kv : mp) if (kv.first == tt) return kv.second;
              return mp[0].second;
            };
            auto& v1 = getV(pr.t1);
            for (auto it = v1.begin(); it != v1.end(); ++it) if (it->action == pr.act && it->down) { v1.erase(it); break; }
            auto& v2 = getV(pr.t2);
            for (auto it = v2.begin(); it != v2.end(); ++it) if (it->action == pr.act && !it->down) { v2.erase(it); break; }
            getV(nt1).push_back({ pr.act, 1 });
            getV(nt2).push_back({ pr.act, 0 });
            for (auto& kv : mp) m.patches.push_back({ kv.first, std::move(kv.second) });
            normalizePatches(m);
            char buf[64]; std::snprintf(buf, sizeof(buf), "prSh(a%u@%d..%d%+d)", pr.act, pr.t1, pr.t2, d);
            m.desc = buf;
            cands.push_back(std::move(m));
          }
          // Pair deletion (grip-through!)
          {
            MoveCand m;
            auto ev1 = best[pr.t1]; ev1.erase(ev1.begin() + pr.ei1);
            auto ev2 = best[pr.t2]; ev2.erase(ev2.begin() + pr.ei2);
            m.patches.push_back({ pr.t1, std::move(ev1) });
            m.patches.push_back({ pr.t2, std::move(ev2) });
            normalizePatches(m);
            char buf[64]; std::snprintf(buf, sizeof(buf), "prDel(a%u@%d..%d)", pr.act, pr.t1, pr.t2);
            m.desc = buf;
            cands.push_back(std::move(m));
          }
        }

        // 3) Adjacent edge dipoles (tA+d, tB-d) and (tA+d, tB+d) for nearby pairs of edges!
        for (size_t i = 0; i + 1 < edges.size(); ++i) {
          for (size_t j = i + 1; j < std::min(edges.size(), i + 4); ++j) {
            const auto& A = edges[i];
            const auto& B = edges[j];
            if (A.t == B.t || B.t - A.t > 45) continue;
            for (int d : { -2, -1, 1, 2 }) {
              for (int sign : { -1, 1 }) {
                int ntA = A.t + d, ntB = B.t + sign * d;
                if (ntA < loAll || ntA > curN || ntB < loAll || ntB > curN) continue;
                if (ntA == A.t || ntB == B.t || ntA == B.t || ntB == A.t || ntA == ntB) continue;
                MoveCand m;
                auto evA = best[A.t]; evA.erase(evA.begin() + A.ei);
                auto evB = best[B.t]; evB.erase(evB.begin() + B.ei);
                auto evNA = best[ntA]; evNA.push_back(A.e);
                auto evNB = best[ntB]; evNB.push_back(B.e);
                m.patches.push_back({ A.t, std::move(evA) });
                m.patches.push_back({ B.t, std::move(evB) });
                m.patches.push_back({ ntA, std::move(evNA) });
                m.patches.push_back({ ntB, std::move(evNB) });
                normalizePatches(m);
                char buf[64]; std::snprintf(buf, sizeof(buf), "dip(%d%+d,%d%+d)", A.t, d, B.t, sign * d);
                m.desc = buf;
                cands.push_back(std::move(m));
              }
            }
          }
        }

        // 4) Micro-tap insertions (1..3 tick L/R/Shift tap every 25 ticks inside window)
        if (winIter == 1) {
          for (int t = wLo; t + 5 <= curN; t += 24) {
            for (uint8_t act : { (uint8_t)0, (uint8_t)1 }) {
              for (int dur : { 1, 2 }) {
                MoveCand m;
                auto ev1 = best[t]; ev1.push_back({ act, 1 });
                auto ev2 = best[t + dur]; ev2.push_back({ act, 0 });
                m.patches.push_back({ t, std::move(ev1) });
                m.patches.push_back({ t + dur, std::move(ev2) });
                normalizePatches(m);
                char buf[64]; std::snprintf(buf, sizeof(buf), "ins(a%u@%d+%d)", act, t, dur);
                m.desc = buf;
                cands.push_back(std::move(m));
              }
            }
          }
        }

        int bi; EvalOut bev;
        evalBatch(cands, bi, bev);
        if (bi >= 0) {
          acceptWin(cands[bi], bev);
          improvedInWin = true;
        }
      }
    }

    // PASS C: Stochastic 2..4-edge joint mutations across the whole race (breaks 1-move local minima!)
    if (elapsed() < budgetSecs) {
      std::vector<int> actTicks;
      for (int t = loAll; t <= std::min(N, (int)best.size() - 2); ++t) {
        if (!best[t].empty()) actTicks.push_back(t);
      }
      XorShift64 rng((uint64_t)round * 999983ULL + (uint64_t)totalWins * 31337ULL + 7ULL);
      for (int burst = 0; burst < 6 && elapsed() < budgetSecs && actTicks.size() >= 4; ++burst) {
        std::vector<MoveCand> cands;
        cands.reserve(2400);
        int curN = std::min(N, (int)best.size() - 2);
        for (int k = 0; k < 2400; ++k) {
          int anchor = actTicks[rng.randint((int)actTicks.size())];
          int fLo = std::max(loAll, anchor - 80), fHi = std::min(curN, anchor + 80);
          std::vector<int> loc;
          for (int tt : actTicks) if (tt >= fLo && tt <= fHi) loc.push_back(tt);
          if (loc.size() < 2) continue;
          int nOps = 2 + rng.randint(3);
          std::vector<std::pair<int, std::vector<EdgeEvent>>> mp;
          auto getV = [&](int tt) -> std::vector<EdgeEvent>& {
            for (auto& kv : mp) if (kv.first == tt) return kv.second;
            mp.push_back({ tt, best[tt] });
            return mp.back().second;
          };
          bool ok = false;
          for (int o = 0; o < nOps; ++o) {
            int t = loc[rng.randint((int)loc.size())];
            auto& v = getV(t);
            if (v.empty()) continue;
            int ei = rng.randint((int)v.size());
            int d = rng.randint(9) - 4;
            if (d == 0) d = rng.u01() < 0.5 ? -1 : 1;
            int nt = t + d;
            if (nt < loAll || nt > curN) continue;
            EdgeEvent e = v[ei];
            v.erase(v.begin() + ei);
            getV(nt).push_back(e);
            ok = true;
          }
          if (!ok || mp.empty()) continue;
          MoveCand m;
          for (auto& kv : mp) m.patches.push_back({ kv.first, std::move(kv.second) });
          normalizePatches(m);
          char buf[64]; std::snprintf(buf, sizeof(buf), "joint%d@%d", nOps, anchor);
          m.desc = buf;
          cands.push_back(std::move(m));
        }
        int bi; EvalOut bev;
        evalBatch(cands, bi, bev);
        if (bi >= 0) {
          acceptWin(cands[bi], bev);
          actTicks.clear();
          for (int t = loAll; t <= std::min(N, (int)best.size() - 2); ++t) if (!best[t].empty()) actTicks.push_back(t);
        }
      }
    }

    if (totalWins == roundWinsStart) {
      std::printf("  [Round %d] converged (0 new wins).\n", round);
      break;
    }
  }

  std::printf("\n=== coord1636 DONE in %.1fs | %llu evals (%.0f/s) | %d wins | %.3fms -> %.3fms (ΔWR00=%+.3fms) ===\n",
    elapsed(), (unsigned long long)totalEvals, totalEvals / std::max(0.1, elapsed()),
    totalWins, initMs, bestMs, bestMs - 90983.610);
  return 0;
}
