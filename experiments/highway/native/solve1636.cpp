/**
 * 10-Core Bit-Exact C++20 Native 8ms Solver for stock-1636 (Light Knight Xun) on village_R01.
 *
 * Modes:
 *   beam   --start-tick T --width W --chunk C --polish-secs S --out OUT.json
 *     Ultra-wide 1-2 tick (8-16ms) hybrid beam search (WR00/01/02/03/10 station-synced +
 *     18 fine 8ms primitives including 1-tick half-steer, L+R overlap counter-steer,
 *     zero-drop {2:1} short-boost chaining, explicit nitro & EX) followed by 10-core
 *     direct 8ms exactFinishMs polish!
 *
 *   direct --start-tick T --mut-end E --secs S --seed FILE.bin --out OUT.json
 *     High-throughput 10-core direct exactFinishMs optimization (400..3000 finishes/sec!)
 *     with canonical no-op pruning, surgical single-edge, dipole, quadrupole, macro-drift,
 *     and crossover operators.
 */
#include "loader.hpp"
#include <atomic>
#include <chrono>
#include <cstring>
#include <iostream>
#include <mutex>
#include <random>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>

using namespace sim1636;

using TickVec = std::vector<std::vector<EdgeEvent>>;

static TickVec streamToVec(const TickStream& ts) {
  TickVec v(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) {
    v[t].assign(ts.ev.begin() + ts.off[t], ts.ev.begin() + ts.off[t] + ts.cnt[t]);
  }
  return v;
}

// Strip redundant no-op edges from a keystream while guaranteeing bit-exact identical trajectory!
static TickVec canonicalizeNoOps(const Sim1636& sim, const KartState& init, const TickVec& in) {
  KartState ref = init;
  for (int t = 0; t < (int)in.size(); ++t) {
    sim.stepTick(ref, in[t].empty() ? nullptr : in[t].data(), (int)in[t].size());
    if (ref.finished) break;
  }
  TickVec out = in;
  // Filter obvious intra-tick duplicate releases/presses that do not alter accumulator state
  KartState s = init;
  int removed = 0;
  for (int t = 0; t < (int)out.size(); ++t) {
    if (out[t].size() <= 1) {
      sim.stepTick(s, out[t].empty() ? nullptr : out[t].data(), (int)out[t].size());
      continue;
    }
    // Keep only events that are not immediately redundant
    std::vector<EdgeEvent> clean;
    KartState probe = s;
    for (const auto& e : out[t]) {
      bool skip = false;
      if (e.action == 0 && !e.down && !probe.leftHeld) skip = true;
      if (e.action == 1 && !e.down && !probe.rightHeld) skip = true;
      if (e.action == 4 && !e.down && !probe.rawDriftHeld) skip = true;
      if (e.action == 4 && e.down && probe.rawDriftHeld) skip = true;
      if (skip) { removed++; continue; }
      clean.push_back(e);
      sim.dispatchEdge(probe, e.action, e.down != 0);
    }
    // Verify this tick produces identical post-tick state!
    KartState sOrig = s, sClean = s;
    sim.stepTick(sOrig, out[t].data(), (int)out[t].size());
    sim.stepTick(sClean, clean.empty() ? nullptr : clean.data(), (int)clean.size());
    if (std::memcmp(&sOrig, &sClean, sizeof(KartState)) == 0) {
      out[t] = std::move(clean);
      s = sClean;
    } else {
      s = sOrig;
    }
    if (s.finished) break;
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
  if (!fp) { std::fprintf(stderr, "Cannot open %s for writing!\n", outPath); return; }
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

struct AccSnap {
  bool leftHeld, rightHeld, rawDriftHeld;
  int8_t rawSteer;
  uint8_t forwardSource;
};

static inline AccSnap snapAcc(const KartState& s) {
  return { s.leftHeld, s.rightHeld, s.rawDriftHeld, s.rawSteer, s.forwardSource };
}

static inline void appendReconcile(const KartState& cur, const AccSnap& tgt, std::vector<EdgeEvent>& out) {
  if (cur.rawDriftHeld && !tgt.rawDriftHeld) out.push_back({ 4, 0 });
  else if (!cur.rawDriftHeld && tgt.rawDriftHeld) out.push_back({ 4, 1 });
  if (cur.forwardSource > 0 && tgt.forwardSource == 0) out.push_back({ 2, 0 });
  else if (cur.forwardSource == 0 && tgt.forwardSource > 0) out.push_back({ 2, 1 });
  if (cur.leftHeld && !tgt.leftHeld) out.push_back({ 0, 0 });
  if (cur.rightHeld && !tgt.rightHeld) out.push_back({ 1, 0 });
  if (tgt.leftHeld && tgt.rightHeld) {
    if (tgt.rawSteer > 0) {
      if (!cur.rightHeld) out.push_back({ 1, 1 });
      out.push_back({ 0, 1 });
    } else {
      if (!cur.leftHeld) out.push_back({ 0, 1 });
      out.push_back({ 1, 1 });
    }
  } else {
    if (!cur.leftHeld && tgt.leftHeld) out.push_back({ 0, 1 });
    if (!cur.rightHeld && tgt.rightHeld) out.push_back({ 1, 1 });
  }
}

struct TracedDonor {
  std::string id;
  TickVec ticks;
  std::vector<float> stations;
  std::vector<AccSnap> preAccs;

  void build(const Sim1636& sim, const KartState& init, const TickStream& ts, const std::string& name) {
    id = name;
    ticks = streamToVec(ts);
    stations.resize(ticks.size());
    preAccs.resize(ticks.size());
    KartState s = init;
    for (int t = 0; t < (int)ticks.size(); ++t) {
      preAccs[t] = snapAcc(s);
      stations[t] = s.progress;
      sim.stepTick(s, ticks[t].empty() ? nullptr : ticks[t].data(), (int)ticks[t].size());
    }
  }

  int tickAtS(float targetS) const {
    auto it = std::lower_bound(stations.begin(), stations.end(), targetS);
    int idx = static_cast<int>(it - stations.begin());
    if (idx >= (int)ticks.size()) idx = (int)ticks.size() - 1;
    return std::max(0, idx);
  }
};

struct GuidePt {
  float s, x, z, tx, tz;
};

static double computeExactFinishMs(const KartState& s, float prevP, float L2) {
  float dp = std::max(0.01f, s.progress - prevP);
  float over = std::max(0.f, s.progress - L2);
  return static_cast<double>(s.finishMs) - (over / dp) * 8.0;
}

// =========================================================================
// Fast Full-Race Evaluation from Checkpoint (Direct 8ms Polish)
// =========================================================================
struct EvalResult {
  bool finished = false;
  double scoreMs = 1e9;
  double exactMs = 1e9;
  int finishMs = 0;
  int crashTick = 0;
  float crashS = 0.f;
  int usedTicks = 0;
};

static EvalResult evalFromCkpt(const Sim1636& sim, const KartState& startCkpt, const TickVec& seg, float L2) {
  KartState s = startCkpt;
  int hc0 = startCkpt.hardCrashes;
  float prevP = s.progress;
  float maxS = prevP;
  int n = (int)seg.size();
  for (int k = 0; k < n + 40; ++k) {
    const EdgeEvent* ptr = (k < n && !seg[k].empty()) ? seg[k].data() : nullptr;
    int cnt = (k < n) ? (int)seg[k].size() : 0;
    sim.stepTick(s, ptr, cnt);
    if (s.hardCrashes > hc0) {
      return { false, 200000.0 + std::max(0.f, L2 - maxS) * 20.0, 1e9, 0, k, maxS, k + 1 };
    }
    if (s.progress > maxS) maxS = s.progress;
    if (s.finished) {
      double ex = computeExactFinishMs(s, prevP, L2);
      return { true, ex, ex, s.finishMs, -1, L2, k + 1 };
    }
    prevP = s.progress;
  }
  return { false, 200000.0 + std::max(0.f, L2 - maxS) * 20.0, 1e9, 0, n, maxS, n };
}

// =========================================================================
// Rich 8ms Mutation Engine for Direct Full-Race Optimization
// =========================================================================
struct XorShift64 {
  uint64_t x;
  explicit XorShift64(uint64_t seed) : x(seed ? seed : 88172645463325252ULL) {}
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline double u01() { return (next() >> 11) * (1.0 / 9007199254740992.0); }
  inline int randint(int n) { return n > 0 ? static_cast<int>(next() % static_cast<uint64_t>(n)) : 0; }
};

struct Elite {
  TickVec seg;
  double exactMs = 1e9;
  int finishMs = 0;
  std::vector<int> active;
  std::vector<std::pair<int, int>> drifts;
  std::string desc;

  void rebuildIndex(int lo, int hi) {
    active.clear(); drifts.clear();
    int a = std::max(1, lo), b = std::min((int)seg.size() - 2, hi);
    int open = -1;
    for (int t = a; t <= b; ++t) {
      if (!seg[t].empty()) active.push_back(t);
      for (const auto& e : seg[t]) {
        if (e.action == 4) {
          if (e.down && open < 0) open = t;
          else if (!e.down && open >= 0) { drifts.push_back({ open, t }); open = -1; }
        }
      }
    }
  }
};

static bool mutateSegment(const Elite& par, int lo, int hi, XorShift64& rng, double macroProb, int intensity, TickVec& out, std::string& desc) {
  out = par.seg;
  int len = (int)out.size();
  lo = std::max(1, lo);
  hi = std::min(len - 2, hi);
  if (hi <= lo + 6 || par.active.empty()) return false;
  desc.clear();

  // Optional macro operator
  if (rng.u01() < macroProb) {
    double r = rng.u01();
    if (r < 0.28 && !par.drifts.empty()) {
      auto [d0, d1] = par.drifts[rng.randint((int)par.drifts.size())];
      int sh = (rng.u01() < 0.5 ? -1 : 1) * (2 + rng.randint(12));
      int sa = std::max(lo, d0 - 2), sb = std::min(hi, d1 + 2);
      if (sa + sh >= lo && sb + sh <= hi) {
        std::vector<std::vector<EdgeEvent>> cp(out.begin() + sa, out.begin() + sb + 1);
        for (int k = sa; k <= sb; ++k) out[k].clear();
        for (int k = sa; k <= sb; ++k) out[k + sh].insert(out[k + sh].end(), cp[k - sa].begin(), cp[k - sa].end());
        desc += "MdrSh";
      }
    } else if (r < 0.52 && !par.drifts.empty()) {
      auto [d0, d1] = par.drifts[rng.randint((int)par.drifts.size())];
      int delta = (rng.u01() < 0.5 ? -1 : 1) * (1 + rng.randint(10));
      int nd1 = d1 + delta;
      if (nd1 > d0 + 1 && nd1 <= hi) {
        for (auto it = out[d1].begin(); it != out[d1].end(); ++it) {
          if (it->action == 4 && !it->down) {
            out[d1].erase(it);
            out[nd1].push_back({ 4, 0 });
            desc += "MdrLen";
            break;
          }
        }
      }
    } else if (r < 0.72 && !par.drifts.empty()) {
      auto [d0, d1] = par.drifts[rng.randint((int)par.drifts.size())];
      if (d0 >= lo && d1 <= hi && d0 < d1) {
        int i0 = -1, i1 = -1;
        for (int i = 0; i < (int)out[d0].size(); ++i) if (out[d0][i].action == 4 && out[d0][i].down) { i0 = i; break; }
        for (int i = 0; i < (int)out[d1].size(); ++i) if (out[d1][i].action == 4 && !out[d1][i].down) { i1 = i; break; }
        if (i0 >= 0 && i1 >= 0) {
          out[d0].erase(out[d0].begin() + i0);
          out[d1].erase(out[d1].begin() + i1);
          desc += "MgripDel";
        }
      }
    } else if (r < 0.88) {
      // Quadrupole lane-shift (L+d, R+d or steer tap + counter-tap separated by 8..40 ticks!)
      if (hi - lo > 48) {
        int t0 = lo + rng.randint(hi - lo - 45);
        int sep = 6 + rng.randint(32);
        int dur = 1 + rng.randint(3);
        if (t0 + sep + dur <= hi) {
          uint8_t a1 = rng.u01() < 0.5 ? 0 : 1;
          uint8_t a2 = 1 - a1;
          out[t0].push_back({ a1, 1 }); out[t0 + dur].push_back({ a1, 0 });
          out[t0 + sep].push_back({ a2, 1 }); out[t0 + sep + dur].push_back({ a2, 0 });
          desc += "Mquad";
        }
      }
    } else {
      // Shift boost (5) or EX (8)
      std::vector<int> sp;
      for (int t : par.active) {
        if (t < lo || t > hi) continue;
        for (const auto& e : out[t]) if (e.action == 5 || e.action == 8) { sp.push_back(t); break; }
      }
      if (!sp.empty()) {
        int t = sp[rng.randint((int)sp.size())];
        uint8_t act = 5;
        for (const auto& e : out[t]) if (e.action == 8) { act = 8; break; }
        int d = (rng.u01() < 0.5 ? -1 : 1) * (1 + rng.randint(act == 8 ? 20 : 10));
        int nt = t + d;
        if (nt >= lo && nt <= hi) {
          std::vector<EdgeEvent> keep, mv;
          for (const auto& e : out[t]) (e.action == act ? mv : keep).push_back(e);
          out[t] = std::move(keep);
          out[nt].insert(out[nt].end(), mv.begin(), mv.end());
          desc += (act == 8 ? "MexSh" : "MbstSh");
        }
      }
    }
  }

  // Focused micro-ops inside a local window around a random anchor
  std::vector<int> validActive;
  validActive.reserve(par.active.size());
  for (int t : par.active) if (t >= lo && t <= hi) validActive.push_back(t);
  if (validActive.empty()) return !desc.empty();
  int anchor = validActive[rng.randint((int)validActive.size())];
  int fLo = std::max(lo, anchor - 90), fHi = std::min(hi, anchor + 90);
  std::vector<int> loc;
  for (int t : validActive) if (t >= fLo && t <= fHi) loc.push_back(t);
  const auto& pool = loc.empty() ? validActive : loc;

  int nOps = rng.u01() < 0.45 ? 1 : (rng.u01() < 0.80 ? 2 : std::min(4, 1 + intensity));
  for (int op = 0; op < nOps; ++op) {
    double roll = rng.u01();
    if (roll < 0.30 && pool.size() >= 2) {
      // Heading-balanced dipole
      int tA = pool[rng.randint((int)pool.size())];
      int tB = pool[rng.randint((int)pool.size())];
      if (tA != tB && !out[tA].empty() && !out[tB].empty()) {
        int iA = rng.randint((int)out[tA].size()), iB = rng.randint((int)out[tB].size());
        int d = (rng.u01() < 0.5 ? -1 : 1) * (rng.u01() < 0.75 ? 1 : 2);
        int ntA = tA + d, ntB = tB - d;
        if (ntA >= lo && ntA <= hi && ntB >= lo && ntB <= hi && ntA != ntB) {
          EdgeEvent eA = out[tA][iA], eB = out[tB][iB];
          out[tA].erase(out[tA].begin() + iA); out[ntA].push_back(eA);
          out[tB].erase(out[tB].begin() + iB); out[ntB].push_back(eB);
          desc += "dip";
        }
      }
    } else if (roll < 0.58) {
      // Single-edge surgical shift ±1..4
      int t = pool[rng.randint((int)pool.size())];
      if (!out[t].empty()) {
        int ei = rng.randint((int)out[t].size());
        int maxD = rng.u01() < 0.7 ? 2 : 4;
        int d = rng.randint(2 * maxD + 1) - maxD;
        if (d == 0) d = rng.u01() < 0.5 ? -1 : 1;
        int nt = t + d;
        if (nt >= lo && nt <= hi) {
          EdgeEvent e = out[t][ei];
          out[t].erase(out[t].begin() + ei);
          out[nt].push_back(e);
          desc += "sh";
        }
      }
    } else if (roll < 0.78) {
      // Paired press/release shift
      int t1 = pool[rng.randint((int)pool.size())];
      if (!out[t1].empty()) {
        int ei = rng.randint((int)out[t1].size());
        EdgeEvent e1 = out[t1][ei];
        if ((e1.action == 0 || e1.action == 1 || e1.action == 4) && e1.down) {
          int t2 = -1;
          for (int k = t1 + 1; k < std::min(hi, t1 + 90); ++k) {
            for (const auto& x : out[k]) if (x.action == e1.action && !x.down) { t2 = k; break; }
            if (t2 >= 0) break;
          }
          if (t2 >= 0) {
            int d1 = rng.randint(5) - 2;
            int d2 = rng.u01() < 0.5 ? d1 : (rng.randint(5) - 2);
            int nt1 = t1 + d1, nt2 = t2 + d2;
            if ((d1 || d2) && nt1 >= lo && nt2 <= hi && nt1 < nt2) {
              out[t1].erase(out[t1].begin() + ei);
              for (auto it = out[t2].begin(); it != out[t2].end(); ++it) {
                if (it->action == e1.action && !it->down) { out[t2].erase(it); break; }
              }
              out[nt1].push_back({ e1.action, 1 });
              out[nt2].push_back({ e1.action, 0 });
              desc += "pr";
            }
          }
        }
      }
    } else if (roll < 0.90) {
      // Micro-tap or zero-drop {2:1} W-tap!
      int tMax = std::max(lo, hi - 5);
      int t = std::clamp(fLo + rng.randint(std::max(1, fHi - fLo)), lo, tMax);
      double k = rng.u01();
      if (k < 0.25) {
        out[t].push_back({ 2, 1 }); // zero-drop short boost trigger!
        desc += "w21";
      } else {
        uint8_t act = k < 0.42 ? 4 : (k < 0.71 ? 0 : 1);
        int dur = 1 + rng.randint(4);
        out[t].push_back({ act, 1 });
        out[std::min(hi, t + dur)].push_back({ act, 0 });
        desc += "tap";
      }
    } else {
      // Local ±1 tick warp (insert/delete empty tick inside [lo..hi])
      int wMax = std::max(lo, hi - 3);
      int wt = std::clamp(fLo + rng.randint(std::max(1, fHi - fLo)), lo, wMax);
      if (wt + 1 < hi && hi + 1 < (int)out.size()) {
        if (rng.u01() < 0.55) {
          if (!out[wt + 1].empty()) out[wt].insert(out[wt].end(), out[wt + 1].begin(), out[wt + 1].end());
          out.erase(out.begin() + wt + 1);
          out.insert(out.begin() + hi, std::vector<EdgeEvent>{});
          desc += "w-";
        } else {
          out.insert(out.begin() + wt, std::vector<EdgeEvent>{});
          out.erase(out.begin() + hi + 1);
          desc += "w+";
        }
      }
    }
  }
  return !desc.empty();
}

// =========================================================================
// 10-Core Direct 8ms Polish Runner
// =========================================================================
static std::pair<double, TickVec> runDirectPolish(
    const Sim1636& sim, const KartState& startCkpt,
    std::vector<Elite> elites, int mutLo, int mutHi,
    double seconds, float L2, int nThreads, double wr00Ms) {
  std::sort(elites.begin(), elites.end(), [](const Elite& a, const Elite& b) { return a.exactMs < b.exactMs; });
  for (auto& e : elites) e.rebuildIndex(mutLo, mutHi);
  double bestMs = elites[0].exactMs;
  TickVec bestSeg = elites[0].seg;

  auto t0 = std::chrono::steady_clock::now();
  double deadSec = seconds;
  int round = 0, stag = 0, wins = 0;
  uint64_t totalEvals = 0, totalClean = 0;

  while (true) {
    double el = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
    if (el >= deadSec) break;
    round++;
    double frac = el / deadSec;
    double mProb = frac < 0.35 ? 0.25 : 0.08;
    int intensity = std::min(4, 1 + stag / 6);
    int perThread = (bestSeg.size() < 2000) ? 48 : (bestSeg.size() < 5500 ? 24 : 12);

    std::vector<std::vector<Elite>> threadKept(nThreads);
    std::vector<uint64_t> tEval(nThreads, 0), tClean(nThreads, 0);
    std::vector<std::thread> ths;
    for (int ti = 0; ti < nThreads; ++ti) {
      ths.emplace_back([&, ti]() {
        XorShift64 rng((uint64_t)round * 1000003ULL + (uint64_t)ti * 2654435761ULL + 17ULL);
        auto& kept = threadKept[ti];
        for (int i = 0; i < perThread; ++i) {
          tEval[ti]++;
          int pIdx = (elites.size() <= 1 || rng.u01() < 0.6) ? rng.randint(std::min(3, (int)elites.size())) : rng.randint((int)elites.size());
          TickVec cand;
          std::string desc;
          if (elites.size() >= 2 && rng.u01() < 0.14) {
            const auto& p1 = elites[pIdx];
            const auto& p2 = elites[rng.randint((int)elites.size())];
            int mn = std::min({ (int)p1.seg.size(), (int)p2.seg.size(), mutHi });
            if (mn > mutLo + 30) {
              int cut = mutLo + 10 + rng.randint(mn - mutLo - 20);
              cand.assign(p1.seg.begin(), p1.seg.begin() + cut);
              cand.insert(cand.end(), p2.seg.begin() + cut, p2.seg.end());
              desc = "xover";
            }
          }
          if (cand.empty() && !mutateSegment(elites[pIdx], mutLo, mutHi, rng, mProb, intensity, cand, desc)) continue;
          auto res = evalFromCkpt(sim, startCkpt, cand, L2);
          if (res.finished) {
            tClean[ti]++;
            if (res.exactMs < bestMs + 8.0) {
              Elite ne;
              ne.seg.assign(cand.begin(), cand.begin() + std::min((int)cand.size(), res.usedTicks));
              ne.exactMs = res.exactMs;
              ne.finishMs = res.finishMs;
              ne.desc = desc;
              kept.push_back(std::move(ne));
            }
          }
        }
      });
    }
    for (auto& th : ths) th.join();

    bool imp = false;
    std::vector<Elite> merged = elites;
    for (int ti = 0; ti < nThreads; ++ti) {
      totalEvals += tEval[ti];
      totalClean += tClean[ti];
      for (auto& c : threadKept[ti]) {
        if (c.exactMs < bestMs - 0.015) {
          bestMs = c.exactMs;
          bestSeg = c.seg;
          imp = true;
          wins++;
          double nowS = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
          std::printf("  [Direct %.1fs] 🏆 #%d: exact=%.2fms (fin=%d, ΔWR00=%.2fms) | %s\n",
            nowS, wins, c.exactMs, c.finishMs, c.exactMs - wr00Ms, c.desc.c_str());
          std::fflush(stdout);
        }
        merged.push_back(std::move(c));
      }
    }
    if (merged.size() > elites.size()) {
      std::sort(merged.begin(), merged.end(), [](const Elite& a, const Elite& b) { return a.exactMs < b.exactMs; });
      // Deduplicate by 0.02ms buckets so elites stay diverse
      elites.clear();
      std::unordered_set<int64_t> seenB;
      for (auto& e : merged) {
        int64_t bk = static_cast<int64_t>(std::llround(e.exactMs * 50.0));
        if (seenB.count(bk) && elites.size() >= 4) continue;
        seenB.insert(bk);
        e.rebuildIndex(mutLo, mutHi);
        elites.push_back(std::move(e));
        if (elites.size() >= 16) break;
      }
    }
    stag = imp ? 0 : stag + 1;
  }
  double el = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
  std::printf("[Direct Done] %llu evals (%.0f/s), cleanFin=%llu (%.1f%%), wins=%d, best=%.2fms (ΔWR00=%.2fms)\n",
    (unsigned long long)totalEvals, totalEvals / std::max(0.1, el),
    (unsigned long long)totalClean, 100.0 * totalClean / std::max(1ULL, totalEvals),
    wins, bestMs, bestMs - wr00Ms);
  return { bestMs, bestSeg };
}

// =========================================================================
// MODE 1: Ultra-Wide 2-Tick (16ms) 10-Core C++20 Hybrid Beam Search!
// =========================================================================
struct BeamPrim {
  int kind; // -1=REF, -2..-11=donors, >=0=free primitives, 100/101=SUPER50_L/R
  int L, R, D, ov, half, nitro, ex, forceSb;
};

struct BeamNode {
  KartState st;
  int parentIdx;
  int primIdx;
  int refOffUsed;
  float score;
  float lat;
  float slipDeg;
  int hdgBin;
  bool isRef;
  std::vector<std::vector<EdgeEvent>> chunkEdges;
};

struct HistoryStep {
  std::vector<int> parentIdx;
  std::vector<std::vector<std::vector<EdgeEvent>>> chunkEdges;
};

static std::vector<std::vector<EdgeEvent>> reconstructPath(const std::vector<HistoryStep>& hist, int step, int idx, const std::vector<std::vector<EdgeEvent>>& tail) {
  std::vector<const std::vector<std::vector<EdgeEvent>>*> chunks;
  chunks.push_back(&tail);
  int cur = idx;
  for (int st = step; st >= 0; --st) {
    chunks.push_back(&hist[st].chunkEdges[cur]);
    cur = hist[st].parentIdx[cur];
  }
  std::vector<std::vector<EdgeEvent>> out;
  for (int i = (int)chunks.size() - 1; i >= 0; --i) {
    out.insert(out.end(), chunks[i]->begin(), chunks[i]->end());
  }
  return out;
}

static void runBeamMode(
    const Sim1636& sim, const KartState& init,
    const TracedDonor& refDonor, const std::vector<TracedDonor>& extraDonors,
    int startTick, int width, int chunkTicks, double polishSecs,
    const std::string& outPath, int nThreads) {
  const float L2 = sim.track.trackLength * 2.f;

  // Build dense road guide from WR00 trace
  std::vector<GuidePt> guide;
  KartState stInit = init;
  KartState startCkpt;
  float s0 = 0.f, prevP = 0.f;
  double seedExactMs = 90983.75;
  struct RawPt { float s, x, z; };
  std::vector<RawPt> rpts;
  for (int t = 0; t < (int)refDonor.ticks.size(); ++t) {
    if (t == startTick) { startCkpt = stInit; s0 = stInit.progress; }
    sim.stepTick(stInit, refDonor.ticks[t].empty() ? nullptr : refDonor.ticks[t].data(), (int)refDonor.ticks[t].size());
    rpts.push_back({ stInit.progress, stInit.pos.x, stInit.pos.z });
    if (stInit.finished) { seedExactMs = computeExactFinishMs(stInit, prevP, L2); break; }
    prevP = stInit.progress;
  }
  float lastS = -1e9f;
  for (size_t i = 0; i < rpts.size(); ++i) {
    if (rpts[i].s < s0 - 15.f) continue;
    if (rpts[i].s - lastS >= 4.f || i + 1 == rpts.size()) {
      const auto& nxt = rpts[std::min(rpts.size() - 1, i + 4)];
      float dx = nxt.x - rpts[i].x, dz = nxt.z - rpts[i].z;
      float len = std::hypot(dx, dz); if (len < 1e-4f) len = 1.f;
      guide.push_back({ rpts[i].s, rpts[i].x, rpts[i].z, dx / len, dz / len });
      lastS = rpts[i].s;
    }
  }
  auto guideAt = [&](float st) -> const GuidePt& {
    auto it = std::lower_bound(guide.begin(), guide.end(), st, [](const GuidePt& g, float v) { return g.s < v; });
    if (it == guide.end()) return guide.back();
    return *it;
  };

  // Build fine primitives + REF + donors + force-SB upgrades + closed-loop SUPER50!
  std::vector<BeamPrim> prims;
  prims.push_back({ -1, 0, 0, 0, 0, 0, 0, 0, 0 }); // REF
  for (int di = 0; di < (int)extraDonors.size(); ++di) prims.push_back({ -2 - di, 0, 0, 0, 0, 0, 0, 0, 0 });
  // Pure grip: STR, L, R, L_half (1t L + rest STR), R_half
  prims.push_back({ 0, 0, 0, 0, 0, 0, 0, 0, 0 });
  prims.push_back({ 1, 1, 0, 0, 0, 0, 0, 0, 0 });
  prims.push_back({ 2, 0, 1, 0, 0, 0, 0, 0, 0 });
  prims.push_back({ 3, 1, 0, 0, 0, 1, 0, 0, 0 });
  prims.push_back({ 4, 0, 1, 0, 0, 1, 0, 0, 0 });
  // Drift holds: DR_L, DR_R, DR_0
  prims.push_back({ 5, 1, 0, 1, 0, 0, 0, 0, 0 });
  prims.push_back({ 6, 0, 1, 1, 0, 0, 0, 0, 0 });
  prims.push_back({ 7, 0, 0, 1, 0, 0, 0, 0, 0 });
  // Overlap counter-steer (crucial for 50.2° oneSubstepDrift surfing!)
  prims.push_back({ 8, 1, 1, 1, 1, 0, 0, 0, 0 });  // DR_OL
  prims.push_back({ 9, 1, 1, 1, 2, 0, 0, 0, 0 });  // DR_OR
  prims.push_back({ 10, 1, 1, 0, 1, 0, 0, 0, 0 }); // GR_OL
  prims.push_back({ 11, 1, 1, 0, 2, 0, 0, 0, 0 }); // GR_OR
  // Explicit nitro / EX ignition
  prims.push_back({ 12, 0, 0, 0, 0, 0, 1, 0, 0 }); // N_STR
  prims.push_back({ 13, 1, 0, 0, 0, 0, 1, 0, 0 }); // N_L
  prims.push_back({ 14, 0, 1, 0, 0, 0, 1, 0, 0 }); // N_R
  prims.push_back({ 15, 0, 0, 0, 0, 0, 0, 1, 0 }); // EX_STR
  // Explicit st=2 short-boost UPGRADE even during st=3/10 (305-329 km/h over 281-291 km/h!)
  prims.push_back({ 16, 0, 0, 0, 0, 0, 0, 0, 1 }); // SB_STR
  prims.push_back({ 17, 1, 0, 0, 0, 0, 0, 0, 1 }); // SB_L
  prims.push_back({ 18, 0, 1, 0, 0, 0, 0, 0, 1 }); // SB_R
  prims.push_back({ 19, 1, 1, 0, 1, 0, 0, 0, 1 }); // SB_OL
  prims.push_back({ 20, 1, 1, 0, 2, 0, 0, 0, 1 }); // SB_OR
  // Closed-loop 50.2° oneSubstepDrift + zero-drop {2:1} st=2 surfing controllers!
  prims.push_back({ 100, 0, 0, 0, 0, 0, 0, 0, 1 }); // SUPER50 left-turn slip
  prims.push_back({ 101, 0, 0, 0, 0, 0, 0, 0, 1 }); // SUPER50 right-turn slip

  std::printf("=== C++20 native beam | startTick=%d (s=%.0fm -> %.0fm, %.0fm) | width=%d chunk=%dt prims=%zu donors=%zu | seed=%.2fms ===\n",
    startTick, s0, L2, L2 - s0, width, chunkTicks, prims.size(), extraDonors.size(), seedExactMs);
  std::fflush(stdout);

  struct FrontierItem {
    KartState st;
    float score;
    float lat;
    float slipDeg;
    int hdgBin;
    bool isRef;
  };
  std::vector<FrontierItem> frontier;
  frontier.push_back({ startCkpt, 0.f, 0.f, 0.f, 0, true });

  std::vector<HistoryStep> history;
  struct Finisher {
    double exactMs;
    int finishMs;
    float endSpd;
    int endSl;
    bool isRef;
    TickVec seg;
  };
  std::vector<Finisher> finishers;

  int maxSteps = (int)std::ceil(((int)refDonor.ticks.size() - startTick) / (double)chunkTicks) + 24;
  auto t0 = std::chrono::steady_clock::now();
  uint64_t totalEvals = 0;

  for (int step = 0; step < maxSteps && !frontier.empty(); ++step) {
    int refOff = startTick + step * chunkTicks;
    std::vector<std::vector<BeamNode>> tExpanded(nThreads);
    std::vector<std::vector<Finisher>> tFinished(nThreads);
    std::vector<uint64_t> tEvals(nThreads, 0);

    std::vector<std::thread> ths;
    for (int ti = 0; ti < nThreads; ++ti) {
      ths.emplace_back([&, ti]() {
        auto& locExp = tExpanded[ti];
        auto& locFin = tFinished[ti];
        locExp.reserve((frontier.size() / nThreads + 2) * prims.size());
        for (int ni = ti; ni < (int)frontier.size(); ni += nThreads) {
          const auto& node = frontier[ni];
          int nodeSl = Sim1636::nitroCount(node.st);
          for (int pi = 0; pi < (int)prims.size(); ++pi) {
            const auto& pr = prims[pi];
            if (pr.nitro && (nodeSl <= 0 || node.st.physicsState == 3 || node.st.physicsState == 10)) continue;
            if (pr.ex && (node.st.instantGauge < sim.tun.instAccelGaugeMinUsable || node.st.instantAccelerationActive)) continue;
            if (pr.forceSb && pr.kind < 100 && !(node.st.driftLifecycleB50 > 0.f && (node.st.physicsState == 3 || node.st.physicsState == 10 || (node.st.physicsState == 2 && node.st.driftLifecycleB44 < 0.35f)))) continue;
            if (pr.kind >= 100) {
              float absR = std::fabs(node.st.localRightSpeed) / std::max(5.f, std::fabs(node.st.localForwardSpeed));
              if (absR < 0.35f && !node.st.drifting) continue;
            }

            KartState s = node.st;
            int hc0 = s.hardCrashes;
            float prevP2 = s.progress;
            bool crashed = false;
            std::vector<std::vector<EdgeEvent>> cEdges;
            cEdges.reserve(chunkTicks);

            int donorT = -1;
            const TracedDonor* donorPtr = nullptr;
            if (pr.kind == -1) {
              donorPtr = &refDonor;
              donorT = node.isRef ? refOff : refDonor.tickAtS(node.st.progress);
            } else if (pr.kind <= -2) {
              donorPtr = &extraDonors[-2 - pr.kind];
              donorT = donorPtr->tickAtS(node.st.progress);
            }

            for (int k = 0; k < chunkTicks; ++k) {
              std::vector<EdgeEvent> ev;
              if (donorPtr) {
                int dt = donorT + k;
                if (k == 0 && !(pr.kind == -1 && node.isRef) && dt < (int)donorPtr->preAccs.size()) {
                  appendReconcile(s, donorPtr->preAccs[dt], ev);
                }
                if (dt >= 0 && dt < (int)donorPtr->ticks.size()) {
                  ev.insert(ev.end(), donorPtr->ticks[dt].begin(), donorPtr->ticks[dt].end());
                }
              } else if (pr.kind == 100 || pr.kind == 101) {
                // Closed-loop 50.2° oneSubstepDrift + zero-drop {2:1} st=2 controller!
                // kind 100: left-turn slip (vLat < 0, into=L, counter=R); kind 101: right-turn slip (vLat > 0, into=R, counter=L)
                if (s.forwardSource == 0) ev.push_back({ 2, 1 });
                float fwd = std::max(5.f, std::fabs(s.localForwardSpeed));
                float signedRatio = (pr.kind == 100) ? (-s.localRightSpeed / fwd) : (s.localRightSpeed / fwd);
                bool wantD = (signedRatio < 0.85f);
                if (s.rawDriftHeld != wantD) ev.push_back({ 4, (uint8_t)(wantD ? 1 : 0) });
                bool wantL = false, wantR = false;
                // Oscillate around 1.200: when st=2 is expiring (<0.12s), let ratio dip briefly <1.20 to open b50 for free!
                float targetR = (s.physicsState == 2 && s.driftLifecycleB44 < 0.14f && s.driftLifecycleB50 <= 0.f) ? 1.15f : 1.24f;
                if (signedRatio < targetR) {
                  if (pr.kind == 100) wantL = true; else wantR = true;
                } else if (signedRatio > targetR + 0.08f) {
                  if (pr.kind == 100) wantR = true; else wantL = true;
                }
                if (s.leftHeld != wantL) ev.push_back({ 0, (uint8_t)(wantL ? 1 : 0) });
                if (s.rightHeld != wantR) ev.push_back({ 1, (uint8_t)(wantR ? 1 : 0) });
                // Immediately ignite st=2 whenever b50 > 0 (even over st=3/10!)
                if (s.driftLifecycleB50 > 0.f && (s.physicsState != 2 || s.driftLifecycleB44 < 0.30f)) {
                  ev.push_back({ 2, 1 });
                }
              } else {
                if (s.forwardSource == 0) ev.push_back({ 2, 1 });
                bool wantL = pr.L && (!pr.half || k == 0);
                bool wantR = pr.R && (!pr.half || k == 0);
                bool wantD = pr.D != 0;
                if (s.rawDriftHeld != wantD) ev.push_back({ 4, (uint8_t)(wantD ? 1 : 0) });
                if (pr.ov == 1) {
                  if (!s.rightHeld) ev.push_back({ 1, 1 });
                  if (!s.leftHeld || s.rawSteer <= 0) ev.push_back({ 0, 1 });
                } else if (pr.ov == 2) {
                  if (!s.leftHeld) ev.push_back({ 0, 1 });
                  if (!s.rightHeld || s.rawSteer >= 0) ev.push_back({ 1, 1 });
                } else {
                  if (s.leftHeld != wantL) ev.push_back({ 0, (uint8_t)(wantL ? 1 : 0) });
                  if (s.rightHeld != wantR) ev.push_back({ 1, (uint8_t)(wantR ? 1 : 0) });
                }
                // Zero-drop {2:1} short-boost chaining (auto on st=0/expiring st=2, OR forced over st=3/10 when pr.forceSb!)
                if (s.driftLifecycleB50 > 0.f && (pr.forceSb || s.physicsState == 0 || (s.physicsState == 2 && s.driftLifecycleB44 < 0.08f))) {
                  ev.push_back({ 2, 1 });
                }
                // Auto dual-boost arm
                if (s.dualBoosterMode == 1 || s.dualBoosterMode == 2) {
                  ev.push_back({ 5, 1 }); ev.push_back({ 5, 0 });
                } else if (pr.nitro && k == 0 && Sim1636::nitroCount(s) > 0 && s.physicsState != 3 && s.physicsState != 10) {
                  ev.push_back({ 5, 1 }); ev.push_back({ 5, 0 });
                }
                if (pr.ex && k == 0 && s.instantGauge >= sim.tun.instAccelGaugeMinUsable && !s.instantAccelerationActive) {
                  ev.push_back({ 8, 1 }); ev.push_back({ 8, 0 });
                }
              }
              sim.stepTick(s, ev.empty() ? nullptr : ev.data(), (int)ev.size());
              cEdges.push_back(std::move(ev));
              if (s.hardCrashes > hc0) { crashed = true; break; }
              if (s.finished) break;
              prevP2 = s.progress;
            }
            tEvals[ti]++;
            if (crashed) continue;

            bool childIsRef = node.isRef && (pr.kind == -1);
            if (s.finished) {
              double exMs = computeExactFinishMs(s, prevP2, L2);
              Finisher f;
              f.exactMs = exMs;
              f.finishMs = s.finishMs;
              f.endSpd = std::hypot(s.vel.x, s.vel.z) * 3.6f;
              f.endSl = Sim1636::nitroCount(s);
              f.isRef = childIsRef;
              f.seg = reconstructPath(history, step - 1, ni, cEdges);
              locFin.push_back(std::move(f));
              continue;
            }

            // Road-geometry lookahead scoring
            const auto& gNow = guideAt(s.progress);
            const auto& gA1 = guideAt(std::min(L2, s.progress + 35.f));
            const auto& gA2 = guideAt(std::min(L2, s.progress + 100.f));
            float spd = std::hypot(s.vel.x, s.vel.z);
            float spdKmh = spd * 3.6f;
            float vx = spd > 0.1f ? s.vel.x / spd : s.forward.x;
            float vz = spd > 0.1f ? s.vel.z / spd : s.forward.z;
            float rx = -gNow.tz, rz = gNow.tx;
            float lat = (s.pos.x - gNow.x) * rx + (s.pos.z - gNow.z) * rz;
            float alNow = vx * gNow.tx + vz * gNow.tz;
            float al1 = vx * gA1.tx + vz * gA1.tz;
            float al2 = vx * gA2.tx + vz * gA2.tz;
            float nose2 = s.forward.x * gA2.tx + s.forward.z * gA2.tz;
            float cross = s.forward.x * gA2.tz - s.forward.z * gA2.tx;
            int hdgBin = cross < -0.35f ? -2 : cross < -0.10f ? -1 : cross > 0.35f ? 2 : cross > 0.10f ? 1 : 0;
            // Velocity-driven road-geometry scoring (NO nose penalty on 50.2° oneSubstepDrift!)
            float noseW = (s.oneSubstepDrift || s.activeDrift) ? 0.f : 4.f;
            float geom = alNow * 3.f + al1 * 10.f + al2 * 10.f + nose2 * noseW;
            if (std::fabs(lat) > 10.0f) geom -= (std::fabs(lat) - 10.0f) * 3.0f;

            float slipDeg = std::atan2(s.localRightSpeed, std::max(1.f, s.localForwardSpeed)) * 57.29578f;
            float remM = std::max(0.f, L2 - s.progress);
            float nitroTot = Sim1636::nitroCount(s) + (s.committedGauge + s.pendingGauge) / sim.tun.driftMaxGauge;
            float usefulN = std::min(nitroTot, std::max(0.5f, remM / 420.f));
            float exRatio = s.instantGauge / sim.tun.instAccelGaugeLength;
            float usefulEx = std::min(exRatio, remM / 800.f);
            float boostQ = (s.physicsState == 2 ? 2.2f : s.physicsState == 10 ? 1.0f : s.physicsState == 3 ? 0.6f : 0.f)
                         + (s.oneSubstepDrift ? 1.4f : 0.f)
                         + (s.instantAccelerationActive ? 2.0f : 0.f);
            float score = (s.progress - s0) * 1.60f + spdKmh * 0.065f + geom + boostQ + usefulN * 2.5f + usefulEx * 10.f;

            locExp.push_back({ s, ni, pi, refOff, score, lat, slipDeg, hdgBin, childIsRef, std::move(cEdges) });
          }
        }
      });
    }
    for (auto& th : ths) th.join();

    std::vector<BeamNode> allCands;
    for (int ti = 0; ti < nThreads; ++ti) {
      totalEvals += tEvals[ti];
      for (auto& f : tFinished[ti]) finishers.push_back(std::move(f));
      allCands.insert(allCands.end(), std::make_move_iterator(tExpanded[ti].begin()), std::make_move_iterator(tExpanded[ti].end()));
    }

    if (finishers.size() >= 300) {
      std::sort(finishers.begin(), finishers.end(), [](const Finisher& a, const Finisher& b) { return a.exactMs < b.exactMs; });
      if ((startTick + (step + 1) * chunkTicks) * 8.0 > finishers[0].exactMs + 80.0) break;
    }

    std::sort(allCands.begin(), allCands.end(), [](const BeamNode& a, const BeamNode& b) { return a.score > b.score; });

    // 3-pass diverse beam pruning (REF + top spatial-lead + rich kinematic niches + top fill)
    std::vector<int> chosenIdxs;
    chosenIdxs.reserve(width);
    std::unordered_set<uint64_t> seenState;
    std::unordered_map<uint64_t, int> binCnt;
    int maxPerBin = std::max(3, (width + 119) / 120);

    auto stateKey = [](const BeamNode& c) -> uint64_t {
      uint64_t k = c.st.drifting ? 1ULL : 0ULL;
      k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.pos.x * 20.f);
      k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.pos.z * 20.f);
      k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(std::atan2(c.st.forward.x, c.st.forward.z) * 60.f);
      k = k * 1000003ULL + (uint64_t)(int64_t)std::llround(c.st.cachedDisplaySpeedKmh);
      k = k * 31ULL + (uint64_t)c.st.physicsState;
      k = k * 7ULL + (uint64_t)Sim1636::nitroCount(c.st);
      return k;
    };

    // Pass 0a: Always keep exact REF anchor
    for (int i = 0; i < (int)allCands.size(); ++i) {
      if (allCands[i].isRef) {
        chosenIdxs.push_back(i);
        seenState.insert(stateKey(allCands[i]));
        break;
      }
    }
    // Pass 0b: Reserve top 20% clock-ahead spatial & energy leaders (including st=2/1sub rockets!)
    int leadQuota = std::min(240, width / 5);
    std::vector<int> byLead(allCands.size());
    for (int i = 0; i < (int)allCands.size(); ++i) byLead[i] = i;
    std::partial_sort(byLead.begin(), byLead.begin() + std::min((int)byLead.size(), leadQuota * 3), byLead.end(),
      [&](int a, int b) {
        auto val = [](const BeamNode& x) {
          return x.st.progress + x.st.cachedDisplaySpeedKmh * 0.05f + (x.st.physicsState == 2 ? 1.5f : 0.f) + (x.st.oneSubstepDrift ? 1.0f : 0.f);
        };
        return val(allCands[a]) > val(allCands[b]);
      });
    for (int idx : byLead) {
      if ((int)chosenIdxs.size() >= 1 + leadQuota) break;
      uint64_t sk = stateKey(allCands[idx]);
      if (seenState.insert(sk).second) chosenIdxs.push_back(idx);
    }
    // Pass 1: Niche diversity across (oneSub, st2, dr, slipB, latB, hdgBin, sl)
    for (int i = 0; i < (int)allCands.size() && (int)chosenIdxs.size() < width; ++i) {
      uint64_t sk = stateKey(allCands[i]);
      if (seenState.count(sk)) continue;
      int latB = std::clamp((int)std::lround(allCands[i].lat / 2.0f), -4, 4) + 5;
      int slipB = std::clamp((int)std::lround(allCands[i].slipDeg / 20.f), -4, 4) + 5;
      int spdB = std::clamp((int)std::lround(allCands[i].st.cachedDisplaySpeedKmh / 25.f), 0, 15);
      uint64_t bk = ((uint64_t)(allCands[i].st.oneSubstepDrift ? 1 : 0) << 22) |
                    ((uint64_t)(allCands[i].st.physicsState == 2 ? 1 : 0) << 21) |
                    ((uint64_t)(allCands[i].st.drifting ? 1 : 0) << 20) | ((uint64_t)slipB << 15) |
                    ((uint64_t)latB << 10) | ((uint64_t)(allCands[i].hdgBin + 2) << 6) |
                    ((uint64_t)spdB << 2) | (uint64_t)Sim1636::nitroCount(allCands[i].st);
      int& cnt = binCnt[bk];
      if (cnt < maxPerBin) {
        cnt++;
        seenState.insert(sk);
        chosenIdxs.push_back(i);
      }
    }
    // Pass 2: Fill remaining slots up to full width
    for (int i = 0; i < (int)allCands.size() && (int)chosenIdxs.size() < width; ++i) {
      uint64_t sk = stateKey(allCands[i]);
      if (seenState.insert(sk).second) chosenIdxs.push_back(i);
    }

    HistoryStep hs;
    hs.parentIdx.resize(chosenIdxs.size());
    hs.chunkEdges.resize(chosenIdxs.size());
    std::vector<FrontierItem> nextFrontier;
    nextFrontier.reserve(chosenIdxs.size());
    for (size_t ci = 0; ci < chosenIdxs.size(); ++ci) {
      auto& c = allCands[chosenIdxs[ci]];
      hs.parentIdx[ci] = c.parentIdx;
      hs.chunkEdges[ci] = std::move(c.chunkEdges);
      nextFrontier.push_back({ c.st, c.score, c.lat, c.slipDeg, c.hdgBin, c.isRef });
    }
    history.push_back(std::move(hs));
    frontier = std::move(nextFrontier);

    if (step % 40 == 0 || step + 1 == maxSteps || frontier.empty()) {
      float maxS = frontier.empty() ? L2 : 0.f;
      int drC = 0;
      for (const auto& x : frontier) { if (x.st.progress > maxS) maxS = x.st.progress; if (x.st.drifting) drC++; }
      int refIdx = std::min((int)refDonor.stations.size() - 1, refOff + chunkTicks);
      float leadM = maxS - refDonor.stations[refIdx];
      double bestF = 1e9;
      for (const auto& f : finishers) if (f.exactMs < bestF) bestF = f.exactMs;
      double elS = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
      std::printf("  [Step %4d/%d %5.1fs] front=%4zu (dr=%2d%%) maxS=%6.1fm (lead=%+5.2fm) evals=%8llu fin=%zu bestFin=%s\n",
        step + 1, maxSteps, elS, frontier.size(), frontier.empty() ? 0 : (100 * drC / (int)frontier.size()),
        maxS, leadM, (unsigned long long)totalEvals, finishers.size(),
        bestF < 1e8 ? (std::to_string(bestF).substr(0, 8) + "ms").c_str() : "none");
      std::fflush(stdout);
    }
  }

  double elBeam = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
  std::sort(finishers.begin(), finishers.end(), [](const Finisher& a, const Finisher& b) { return a.exactMs < b.exactMs; });
  std::vector<Finisher> uniq;
  std::unordered_set<uint64_t> seenF;
  for (auto& f : finishers) {
    uint64_t fk = ((uint64_t)(f.isRef ? 1 : 0) << 40) | ((uint64_t)std::llround(f.exactMs * 50.0) << 12) |
                  ((uint64_t)std::llround(f.endSpd * 10.f) << 2) | (uint64_t)f.endSl;
    if (seenF.insert(fk).second) uniq.push_back(std::move(f));
  }
  std::printf("\n[C++20 Beam Done] %llu rollouts in %.1fs (%.0f rollouts/s) -> %zu finishers (%zu distinct)!\n",
    (unsigned long long)totalEvals, elBeam, totalEvals / std::max(0.1, elBeam), finishers.size(), uniq.size());
  for (size_t i = 0; i < std::min<size_t>(8, uniq.size()); ++i) {
    const auto& f = uniq[i];
    std::printf("  🏁 %s: exact=%.2fms (fin=%d, ΔWR00=%.2fms, endSpd=%.1f, endSl=%d)\n",
      f.isRef ? "REF" : "NEW", f.exactMs, f.finishMs, f.exactMs - seedExactMs, f.endSpd, f.endSl);
  }
  if (uniq.empty()) return;

  double bestExact = uniq[0].exactMs;
  TickVec bestSeg = uniq[0].seg;
  if (polishSecs > 0) {
    std::vector<Elite> elites;
    for (size_t i = 0; i < std::min<size_t>(14, uniq.size()); ++i) {
      Elite e; e.seg = uniq[i].seg; e.exactMs = uniq[i].exactMs; e.finishMs = uniq[i].finishMs; e.desc = "beam";
      elites.push_back(std::move(e));
    }
    int maxLen = 0;
    for (const auto& e : elites) maxLen = std::max(maxLen, (int)e.seg.size());
    std::printf("\n[Stage 2 C++20 Direct 8ms Polish] Polishing top %zu distinct finishers for %.0fs...\n", elites.size(), polishSecs);
    auto [pMs, pSeg] = runDirectPolish(sim, startCkpt, std::move(elites), 1, maxLen - 2, polishSecs, L2, nThreads, seedExactMs);
    if (pMs < bestExact) { bestExact = pMs; bestSeg = std::move(pSeg); }
  }

  if (bestExact < seedExactMs - 0.015) {
    TickVec full(refDonor.ticks.begin(), refDonor.ticks.begin() + startTick);
    full.insert(full.end(), bestSeg.begin(), bestSeg.end());
    int finMs = (int)std::ceil(bestExact / 8.0) * 8;
    saveTicksJson(outPath.c_str(), full, bestExact, finMs);
    std::printf("\n💾 SAVED C++20 BREAKTHROUGH CANDIDATE: %s (exact=%.2fms, ΔWR00=%.2fms)!\n",
      outPath.c_str(), bestExact, bestExact - seedExactMs);
  }
}

int main(int argc, char** argv) {
  std::string mode = "beam";
  int startTick = 8700, mutEnd = -1, width = 800, chunkTicks = 2;
  double polishSecs = 30.0, directSecs = 45.0;
  std::string outPath = "results/wr-1636/cpp-cand.trajectory.json";
  std::string seedBin = "experiments/highway/native/wr00_ticks.bin";
  int maxDonors = 10;
  int nThreads = std::max(1, (int)std::thread::hardware_concurrency());

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (i == 1 && (a == "beam" || a == "direct")) mode = a;
    else if (a == "--start-tick" && i + 1 < argc) startTick = std::stoi(argv[++i]);
    else if (a == "--mut-end" && i + 1 < argc) mutEnd = std::stoi(argv[++i]);
    else if (a == "--width" && i + 1 < argc) width = std::stoi(argv[++i]);
    else if (a == "--chunk" && i + 1 < argc) chunkTicks = std::stoi(argv[++i]);
    else if (a == "--polish-secs" && i + 1 < argc) polishSecs = std::stod(argv[++i]);
    else if (a == "--secs" && i + 1 < argc) directSecs = std::stod(argv[++i]);
    else if (a == "--out" && i + 1 < argc) outPath = argv[++i];
    else if (a == "--seed-bin" && i + 1 < argc) seedBin = argv[++i];
    else if (a == "--donors" && i + 1 < argc) maxDonors = std::stoi(argv[++i]);
    else if (a == "--threads" && i + 1 < argc) nThreads = std::stoi(argv[++i]);
  }

  Sim1636 sim;
  KartState init;
  std::vector<RefCheck> checks;
  TickStream ts0;
  if (!sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin") ||
      !loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, init, checks) ||
      !ts0.load(seedBin.c_str())) {
    std::fprintf(stderr, "Failed to load native scene or seed %s!\n", seedBin.c_str());
    return 1;
  }
  TracedDonor d0; d0.build(sim, init, ts0, "SEED");

  if (mode == "beam") {
    std::vector<TracedDonor> extras;
    const char* donorFiles[10] = {
      "experiments/highway/native/wr01_ticks.bin", "experiments/highway/native/wr02_ticks.bin",
      "experiments/highway/native/wr03_ticks.bin", "experiments/highway/native/wr10_ticks.bin",
      "experiments/highway/native/wr04_ticks.bin", "experiments/highway/native/wr05_ticks.bin",
      "experiments/highway/native/wr06_ticks.bin", "experiments/highway/native/wr07_ticks.bin",
      "experiments/highway/native/wr08_ticks.bin", "experiments/highway/native/wr09_ticks.bin",
    };
    const char* donorNames[10] = { "WR01","WR02","WR03","WR10","WR04","WR05","WR06","WR07","WR08","WR09" };
    for (int i = 0; i < std::min(10, maxDonors); ++i) {
      TickStream tsx;
      if (tsx.load(donorFiles[i])) { TracedDonor d; d.build(sim, init, tsx, donorNames[i]); extras.push_back(std::move(d)); }
    }
    runBeamMode(sim, init, d0, extras, startTick, width, chunkTicks, polishSecs, outPath, nThreads);
  } else {
    // Direct 8ms full-race window optimization with no-op canonicalization!
    TickVec canon = canonicalizeNoOps(sim, init, d0.ticks);
    const float L2 = sim.track.trackLength * 2.f;
    KartState ckpt = init;
    for (int t = 0; t < startTick; ++t) sim.stepTick(ckpt, canon[t].empty() ? nullptr : canon[t].data(), (int)canon[t].size());
    TickVec suf(canon.begin() + startTick, canon.end());
    auto baseEv = evalFromCkpt(sim, ckpt, suf, L2);
    int mHi = (mutEnd > startTick) ? std::min((int)suf.size() - 2, mutEnd - startTick) : ((int)suf.size() - 2);
    std::printf("=== C++20 native direct | startTick=%d mutHi=%d (len=%zu) | base=%.2fms | %.0fs on %d cores ===\n",
      startTick, startTick + mHi, suf.size(), baseEv.exactMs, directSecs, nThreads);
    Elite e0; e0.seg = suf; e0.exactMs = baseEv.exactMs; e0.finishMs = baseEv.finishMs; e0.desc = "base";
    auto [bestMs, bestSeg] = runDirectPolish(sim, ckpt, { e0 }, 1, mHi, directSecs, L2, nThreads, 90983.91);
    if (bestMs < baseEv.exactMs - 0.015) {
      TickVec full(canon.begin(), canon.begin() + startTick);
      full.insert(full.end(), bestSeg.begin(), bestSeg.end());
      saveTicksJson(outPath.c_str(), full, bestMs, (int)std::ceil(bestMs / 8.0) * 8);
      std::printf("\n💾 SAVED C++20 DIRECT BREAKTHROUGH: %s (exact=%.2fms, ΔWR00=%.2fms)!\n",
        outPath.c_str(), bestMs, bestMs - 90983.91);
    }
  }
  return 0;
}
