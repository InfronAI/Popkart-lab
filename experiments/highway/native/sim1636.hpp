#pragma once
/**
 * Bit-exact C++20 float32 port of KartSim stock-1636 (Light Knight Xun) on village_R01.
 *
 * ZERO physics approximations: every float32 rounding boundary, dot-product order (x, z, y),
 * 4x2ms substep pipeline, Möller-Trumbore ray test, p3553 SAT OBB-triangle query,
 * drift/oneSubstepDrift/short-boost/dual-boost/charger/EX/animationSlot state machine
 * matches official KartSim v39.11 verbatim.
 *
 * Entire track (2,997 triangles + dense 268x294 spatial grid) fits in ~927 KB (L2 cache).
 * Entire KartState fits in ~400 bytes -> memcpy checkpoint save/restore in ~15 ns!
 */
#include <cmath>
#include <cstdint>
#include <cstring>
#include <cstdio>
#include <vector>
#include <algorithm>
#include <limits>

namespace sim1636 {

struct Vec3 {
  float x = 0.f, y = 0.f, z = 0.f;
};

struct Mat3 {
  Vec3 r[3];
};

struct Quat {
  float w = 1.f, x = 0.f, y = 0.f, z = 0.f;
};

inline float f32_add(float a, float b) { return a + b; }
inline float f32_sub(float a, float b) { return a - b; }
inline float f32_mul(float a, float b) { return a * b; }
inline float f32_div(float a, float b) { return a / b; }

// Released dot product sums x, z, y in that exact order.
inline float road_dot(const Vec3& a, const Vec3& b) {
  return ((a.x * b.x) + (a.z * b.z)) + (a.y * b.y);
}

inline float std_dot(const Vec3& a, const Vec3& b) {
  return ((a.x * b.x) + (a.y * b.y)) + (a.z * b.z);
}

inline float road_len(const Vec3& a) {
  return std::sqrt(road_dot(a, a));
}

inline Vec3 v_scale(const Vec3& a, float s) { return { a.x * s, a.y * s, a.z * s }; }
inline Vec3 v_add(const Vec3& a, const Vec3& b) { return { a.x + b.x, a.y + b.y, a.z + b.z }; }
inline Vec3 v_sub(const Vec3& a, const Vec3& b) { return { a.x - b.x, a.y - b.y, a.z - b.z }; }

inline Vec3 v_cross(const Vec3& a, const Vec3& b) {
  return {
    (a.y * b.z) - (a.z * b.y),
    (a.z * b.x) - (a.x * b.z),
    (a.x * b.y) - (a.y * b.x),
  };
}

inline Vec3 cross_road_space(const Vec3& a, const Vec3& b) {
  float lv = -a.z;
  float rv = -b.z;
  float x = (lv * b.y) - (a.y * rv);
  float vert = (a.y * b.x) - (a.x * b.y);
  float y = (a.x * rv) - (lv * b.x);
  return { x, y, -vert };
}

inline float bits_to_float(uint32_t bits) {
  float v;
  std::memcpy(&v, &bits, 4);
  return v;
}

// =========================================================================
// Static Track Surface (2,997 triangles + O(1) 268x294 spatial grid)
// =========================================================================
struct Triangle {
  Vec3 a, b, c, normal;
  float minY, maxY;
};

struct RoutePt {
  float s;
  float x, y, z;
  float fx, fz;
};

struct TrackData {
  std::vector<Triangle> tris;
  int32_t minCX = 0, minCY = 0, gridW = 0, gridH = 0;
  std::vector<int32_t> cellOffsets;
  std::vector<int32_t> cellCounts;
  std::vector<int32_t> flatTris;
  std::vector<RoutePt> route;
  float trackLength = 3771.5404f;

  bool loadGeoBin(const char* path) {
    FILE* fp = std::fopen(path, "rb");
    if (!fp) return false;
    int32_t hdr[6];
    if (std::fread(hdr, sizeof(int32_t), 6, fp) != 6) { std::fclose(fp); return false; }
    int32_t nTris = hdr[0];
    minCX = hdr[1]; minCY = hdr[2]; gridW = hdr[3]; gridH = hdr[4];
    int32_t totalEntries = hdr[5];
    std::vector<float> raw(nTris * 12);
    if (std::fread(raw.data(), sizeof(float), raw.size(), fp) != raw.size()) { std::fclose(fp); return false; }
    tris.resize(nTris);
    for (int i = 0; i < nTris; i++) {
      const float* p = &raw[i * 12];
      tris[i].a = { p[0], p[1], p[2] };
      tris[i].b = { p[3], p[4], p[5] };
      tris[i].c = { p[6], p[7], p[8] };
      tris[i].normal = { p[9], p[10], p[11] };
      tris[i].minY = std::min({ p[1], p[4], p[7] });
      tris[i].maxY = std::max({ p[1], p[4], p[7] });
    }
    int32_t gSize = gridW * gridH;
    cellOffsets.resize(gSize);
    cellCounts.resize(gSize);
    flatTris.resize(totalEntries);
    if (std::fread(cellOffsets.data(), sizeof(int32_t), gSize, fp) != (size_t)gSize ||
        std::fread(cellCounts.data(), sizeof(int32_t), gSize, fp) != (size_t)gSize ||
        std::fread(flatTris.data(), sizeof(int32_t), totalEntries, fp) != (size_t)totalEntries) {
      std::fclose(fp);
      return false;
    }
    std::fclose(fp);
    return true;
  }

  inline static int32_t cellCoord(float v) {
    return static_cast<int32_t>(std::trunc(v * 0.25f));
  }

  inline bool rayTriangle(const Triangle& tr, const Vec3& origin, const Vec3& mv, float& outFrac) const {
    const float EPS = 0.0001f;
    Vec3 ab = { tr.b.x - tr.a.x, tr.b.y - tr.a.y, tr.b.z - tr.a.z };
    Vec3 ac = { tr.c.x - tr.a.x, tr.c.y - tr.a.y, tr.c.z - tr.a.z };
    Vec3 perp = {
      (mv.y * ac.z) - (mv.z * ac.y),
      (mv.z * ac.x) - (mv.x * ac.z),
      (mv.x * ac.y) - (mv.y * ac.x),
    };
    float det = ((ab.x * perp.x) + (ab.y * perp.y)) + (ab.z * perp.z);
    if (det > -EPS && det < EPS) return false;
    float invDet = 1.0f / det;
    Vec3 off = { origin.x - tr.a.x, origin.y - tr.a.y, origin.z - tr.a.z };
    float u = (((off.x * perp.x) + (off.y * perp.y)) + (off.z * perp.z)) * invDet;
    if (u < 0.f || u > 1.f) return false;
    Vec3 cr = {
      (off.y * ab.z) - (off.z * ab.y),
      (off.z * ab.x) - (off.x * ab.z),
      (off.x * ab.y) - (off.y * ab.x),
    };
    float v = (((mv.x * cr.x) + (mv.y * cr.y)) + (mv.z * cr.z)) * invDet;
    if (v < 0.f || (u + v) > 1.f) return false;
    float frac = (((ac.x * cr.x) + (ac.y * cr.y)) + (ac.z * cr.z)) * invDet;
    if (frac >= 0.f && frac <= 1.f) {
      outFrac = frac;
      return true;
    }
    return false;
  }

  // Fast stack-allocated ray query matching StaticTrackSurface.queryBest verbatim
  bool rayQuery(const Vec3& origin, const Vec3& mv, bool includeWalls, Vec3& hitPt, Vec3& hitNormal) const {
    float endX = origin.x + mv.x;
    float endZ = origin.z + mv.z;
    int32_t x0 = cellCoord(std::min(origin.x, endX));
    int32_t x1 = cellCoord(std::max(origin.x, endX));
    int32_t y0 = cellCoord(-std::max(origin.z, endZ));
    int32_t y1 = cellCoord(-std::min(origin.z, endZ));

    x0 = std::max(x0, minCX); x1 = std::min(x1, minCX + gridW - 1);
    y0 = std::max(y0, minCY); y1 = std::min(y1, minCY + gridH - 1);

    float bestFrac = std::numeric_limits<float>::infinity();
    int32_t bestIdx = -1;

    // Small dedup buffer on stack (typically 2-12 triangles)
    int32_t seen[128];
    int nSeen = 0;

    for (int32_t cy = y0; cy <= y1; ++cy) {
      int32_t row = (cy - minCY) * gridW;
      for (int32_t cx = x0; cx <= x1; ++cx) {
        int32_t gi = row + (cx - minCX);
        int32_t cnt = cellCounts[gi];
        if (cnt == 0) continue;
        int32_t off = cellOffsets[gi];
        for (int32_t i = 0; i < cnt; ++i) {
          int32_t tid = flatTris[off + i];
          bool dup = false;
          for (int k = 0; k < nSeen; ++k) { if (seen[k] == tid) { dup = true; break; } }
          if (dup) continue;
          if (nSeen < 128) seen[nSeen++] = tid;

          const Triangle& tr = tris[tid];
          if (!includeWalls && std::fabs(tr.normal.y) < 0.6499999761581421f) continue;
          float frac;
          if (rayTriangle(tr, origin, mv, frac) && frac <= bestFrac) {
            bestFrac = frac;
            bestIdx = tid;
          }
        }
      }
    }
    if (bestIdx < 0) return false;
    hitPt = { origin.x + mv.x * bestFrac, origin.y + mv.y * bestFrac, origin.z + mv.z * bestFrac };
    hitNormal = tris[bestIdx].normal;
    return true;
  }

  // Exact p3553 SAT OBB-triangle intersection (collision-geometry.ts)
  static inline float projVert(float x, float z, float y, const Vec3& axis, bool flipSecond) {
    float ax = flipSecond ? -axis.x : axis.x;
    float az = flipSecond ? axis.z : -axis.z;
    float ay = flipSecond ? -axis.y : axis.y;
    return ((ax * x) + (az * z)) + (ay * y);
  }
  static inline bool intervalsSep(float minA, float maxA, float lim) {
    float lo = maxA > minA ? minA : maxA;
    float hi = maxA > minA ? maxA : minA;
    return lo > lim || -lim > hi;
  }
  static inline bool edgeX(float ey, float ez, float ay, float az, float by, float bz, float hy, float hz) {
    return intervalsSep((ez * ay) - (ey * az), (ez * by) - (ey * bz), (std::fabs(ez) * hy) + (std::fabs(ey) * hz));
  }
  static inline bool edgeY(float ex, float ez, float ax, float az, float bx, float bz, float hx, float hz) {
    return intervalsSep((-ez * ax) + (ex * az), (-ez * bx) + (ex * bz), (std::fabs(ez) * hx) + (std::fabs(ex) * hz));
  }
  static inline bool edgeZ(float ex, float ey, float ax, float ay, float bx, float by, float hx, float hy) {
    return intervalsSep((ey * ax) - (ex * ay), (ey * bx) - (ex * by), (std::fabs(ey) * hx) + (std::fabs(ex) * hy));
  }
  static inline float dot3(float x, float y, float z, float ox, float oy, float oz) {
    return ((x * ox) + (y * oy)) + (z * oz);
  }

  static bool triIntersectsObb(const Triangle& tr, const Vec3& center, const Vec3 axes[3], const float he[3]) {
    float p[9];
    const Vec3* vs[3] = { &tr.a, &tr.b, &tr.c };
    for (int i = 0; i < 3; ++i) {
      float x = vs[i]->x - center.x;
      float z = (-vs[i]->z) - (-center.z);
      float y = vs[i]->y - center.y;
      p[i * 3 + 0] = projVert(x, z, y, axes[0], false);
      p[i * 3 + 1] = projVert(x, z, y, axes[1], true);
      p[i * 3 + 2] = projVert(x, z, y, axes[2], false);
    }
    float ax = p[0], ay = p[1], az = p[2];
    float bx = p[3], by = p[4], bz = p[5];
    float cx = p[6], cy = p[7], cz = p[8];
    float hx = he[0], hy = he[1], hz = he[2];
    float abx = bx - ax, aby = by - ay, abz = bz - az;
    float bcx = cx - bx, bcy = cy - by, bcz = cz - bz;
    float cax = ax - cx, cay = ay - cy, caz = az - cz;
    if (edgeX(aby, abz, ay, az, cy, cz, hy, hz) ||
        edgeY(abx, abz, ax, az, cx, cz, hx, hz) ||
        edgeZ(abx, aby, bx, by, cx, cy, hx, hy) ||
        edgeX(bcy, bcz, ay, az, cy, cz, hy, hz) ||
        edgeY(bcx, bcz, ax, az, cx, cz, hx, hz) ||
        edgeZ(bcx, bcy, ax, ay, bx, by, hx, hy) ||
        edgeX(cay, caz, ay, az, by, bz, hy, hz) ||
        edgeY(cax, caz, ax, az, bx, bz, hx, hz) ||
        edgeZ(cax, cay, bx, by, cx, cy, hx, hy) ||
        std::min({ ax, bx, cx }) > hx || -hx > std::max({ ax, bx, cx }) ||
        std::min({ ay, by, cy }) > hy || -hy > std::max({ ay, by, cy }) ||
        std::min({ az, bz, cz }) > hz || -hz > std::max({ az, bz, cz })) {
      return false;
    }
    float nx = (aby * bcz) - (abz * bcy);
    float ny = (abz * bcx) - (abx * bcz);
    float nz = (abx * bcy) - (aby * bcx);
    float planeOff = -dot3(nx, ny, nz, ax, ay, az);
    float nearX = nx > 0.f ? -hx : hx;
    float nearY = ny > 0.f ? -hy : hy;
    float nearZ = nz > 0.f ? -hz : hz;
    if ((dot3(nx, ny, nz, nearX, nearY, nearZ) + planeOff) > 0.f) return false;
    return (dot3(nx, ny, nz, -nearX, -nearY, -nearZ) + planeOff) >= 0.f;
  }

  static void obbBounds(const Vec3& center, const Vec3 axes[3], const float he[3], float b[6]) {
    float hx = he[0], hy = he[1], hz = he[2];
    float cx = center.x, cy = -center.z, cz = center.y;
    float xX = axes[0].x, xY = -axes[1].x, xZ = axes[2].x;
    float yX = -axes[0].z, yY = axes[1].z, yZ = -axes[2].z;
    float zX = axes[0].y, zY = -axes[1].y, zZ = axes[2].y;
    for (int c = 0; c < 8; ++c) {
      float x = (c & 4) ? hx : -hx;
      float y = (c & 2) ? hy : -hy;
      float z = (c & 1) ? hz : -hz;
      float wx = (((xX * x) + (xY * y)) + (xZ * z)) + cx;
      float wy = (((yX * x) + (yY * y)) + (yZ * z)) + cy;
      float wz = (((zX * x) + (zY * y)) + (zZ * z)) + cz;
      if (c == 0) {
        b[0] = b[3] = wx; b[1] = b[4] = wy; b[2] = b[5] = wz;
      } else {
        if (b[0] > wx) b[0] = wx; if (b[1] > wy) b[1] = wy; if (b[2] > wz) b[2] = wz;
        if (wx > b[3]) b[3] = wx; if (wy > b[4]) b[4] = wy; if (wz > b[5]) b[5] = wz;
      }
    }
  }

  int queryObb(const Vec3& center, const Vec3 axes[3], const float he[3], Vec3* outNormals, int maxHits) const {
    float bounds[6];
    obbBounds(center, axes, he, bounds);
    int32_t x0 = std::max(cellCoord(bounds[0]), minCX);
    int32_t x1 = std::min(cellCoord(bounds[3]), minCX + gridW - 1);
    int32_t y0 = std::max(cellCoord(bounds[1]), minCY);
    int32_t y1 = std::min(cellCoord(bounds[4]), minCY + gridH - 1);

    int32_t cands[128];
    int nCands = 0;
    for (int32_t cy = y0; cy <= y1; ++cy) {
      int32_t row = (cy - minCY) * gridW;
      for (int32_t cx = x0; cx <= x1; ++cx) {
        int32_t gi = row + (cx - minCX);
        int32_t cnt = cellCounts[gi];
        if (cnt == 0) continue;
        int32_t off = cellOffsets[gi];
        for (int32_t i = 0; i < cnt; ++i) {
          int32_t tid = flatTris[off + i];
          bool dup = false;
          for (int k = 0; k < nCands; ++k) { if (cands[k] == tid) { dup = true; break; } }
          if (dup) continue;
          const Triangle& tr = tris[tid];
          if (tr.maxY < bounds[2] || bounds[5] < tr.minY) continue;
          if (nCands < 128) cands[nCands++] = tid;
        }
      }
    }
    int hits = 0;
    for (int i = 0; i < nCands && hits < maxHits; ++i) {
      const Triangle& tr = tris[cands[i]];
      if (triIntersectsObb(tr, center, axes, he)) {
        outNormals[hits++] = tr.normal;
      }
    }
    return hits;
  }
};

// =========================================================================
// 1636 Light Knight Xun Tuning Constants (loaded once, read-only)
// =========================================================================
struct Tuning1636 {
  float mass = 100.f;
  float forwardAccel = 2304.f;
  float backwardAccel = 1920.f;
  float startForwardAccelSpeed = 3955.555908203125f;
  int32_t startBoosterTimeSpeed = 1480;
  float driftEscapeForce = 4928.f;
  float dragFactor = 0.6629999876022339f;
  float airFriction = 3.f;
  float boostAccelFactor = 1.534000039100647f;
  float transAccelFactor = 1.8597800731658936f;
  bool useTransformBooster = true;
  float driftBoostMulAccelFactor = 1.4199999570846558f;
  float dualMulAccelFactor = 1.0700000524520874f;
  float instAccelFactor = 1.2899999618530273f;
  float instAccelGaugeLength = 1040.f;
  float instAccelGaugeMinUsable = 208.f;
  float autoChargeLowSpeed = 110.f;
  float chargeInstAccelGaugeByGrip = 0.015f;
  float chargeInstAccelGaugeByBoost = 0.02f;
  float chargeInstAccelGaugeByBoostAdded = 0.005f;
  uint32_t instAccelGaugeCooldownTime = 3000;
  float instAccelGaugeMinVelLoss = 15.f;
  float instAccelGaugeMinVelBound = 200.f;
  float chargeInstAccelGaugeByWall = 0.1f;
  float chargeInstAccelGaugeByWallAdded = 0.05f;
  uint32_t wallCollGaugeCooldownTime = 3000;
  float wallCollGaugeMaxVelLoss = 200.f;
  float wallCollGaugeMinVelLoss = 15.f;
  float wallCollGaugeMinVelBound = 200.f;
  int32_t normalBoosterTime = 3107;
  int32_t teamBoosterTime = 4150;
  bool dualBoosterEnabled = true;
  float dualBoosterTickMin = 20.f;
  float dualBoosterTickMax = 30.f;
  float dualTransLowSpeed = 100.f;
  int32_t driftBoostTick = 500;
  float driftMaxGauge = 4300.f;
  float driftGaugeFactor = 1.5f;
  bool driftGaugeReset = true;
  float driftGaguePreservePercent = 0.5f;
  float chargeBoostBySpeed = 2.f;
  float chargeBoostBySpeedAdded = 0.f;
  float cornerDrawFactor = 0.2529999911785126f;
  float driftSlipFactor = 0.20000000298023224f;
  float driftTrigFactor = 0.20000000298023224f;
  float driftTrigTime = 0.20000000298023224f;
  float driftLeanFactor = 0.06f;
  float steerLeanFactor = 0.01f;
  float frontGripFactor = 5.f;
  float rearGripFactor = 5.f;
  float maxSteerDeg = 10.f;
  float steerConstraint = 25.46200180053711f;
  float gripBrake = 2070.f;
  float slipBrake = 1415.f;
  float wheelPosition = 0.8f;
  uint32_t chargerSystemBoosterUseCount = 4;
  float chargerSystemUseTime = 3000.f;
  float rawHeight = 1.f;
  float rawHalfWidth = 0.8f;
  float rawHalfLength = 1.2f;
  float scaleX = 1.f;
  float scaleY = 1.f;
  float suspSpring = 2940.000244140625f;
  float suspPosDamp = 0.f;
  float suspNegDamp = 588.0000610351562f;
  Vec3 gravity = { 0.f, -58.80000305175781f, 0.f };
  float massGravityForce = 980.f;
  float chargerDurationScale = 1.f;
  bool chargerEnabled = true;
  // Body animation
  bool isTransformAutoCharge = true;
  float animAutoChargeLowSpeed = 110.f;
  uint32_t animTransformTime = 700;
  bool animDualUse = true;
  int32_t animClipMax[7] = { 666, 666, 666, 666, 666, 666, 666 };
};

// =========================================================================
// Compact POD KartState (~400 bytes -> 15ns memcpy checkpoint!)
// =========================================================================
struct EdgeEvent {
  uint8_t action;
  uint8_t down;
};

struct KartState {
  // Body kinematics
  Vec3 pos, vel, angVel;
  Vec3 right, forward, up;

  // Wheels
  float wheelComp[4];
  float wheelCompDelta[4];
  Vec3 wheelNormals[4];
  Vec3 wheelAvgNormal;
  bool wheelHit[4];
  bool grounded;

  // Input accumulator
  bool leftHeld, rightHeld, rawDriftHeld, derivedDriftHeld, driftStartedThisHold;
  int8_t rawSteer;
  uint8_t forwardSource, reverseSource;

  // Runtime driving state
  uint32_t nowMs;
  uint32_t elapsedMs;
  int32_t tickIndex;

  float localForwardSpeed, localRightSpeed, localUpSpeed, bodySpeed;
  float steeringEnvelope, steeringAngle;
  float triggerTimer, driftDecay;
  float driftGaugeElapsed, pendingGauge, committedGauge;
  float driftLifecycleB50, driftLifecycleB44;
  float instantGauge;
  float cachedDisplaySpeedKmh;
  float reverseAccumulator;
  float resetRefillRemaining, resetRefillInitial;
  float instantWallPreSpeedKmh, wallCollisionPreSpeedKmh;

  int32_t physicsState;
  int32_t stateRemainingMs;
  int32_t dualBoosterMode;
  int32_t dualBoosterState;
  int32_t dualReadyRemainingMs;
  int32_t speedSlots[2];

  uint32_t resultCrashCount;
  uint32_t resultBoosterCount;
  uint32_t chargerBoosterUses;
  uint32_t chargerPendingUses;
  uint32_t chargerActivations;
  uint32_t chargerExpiryMs;
  uint32_t instantWallCollisionAnchorMs;
  uint32_t instantWallCooldownAnchorMs;
  uint32_t wallCollisionAnchorMs;
  uint32_t resetRefillAnchorMs;

  // Animation state machine
  int32_t animState;
  uint32_t animEnteredAt;
  uint32_t animDurOverride;
  int32_t prevAudioState;

  // Flags
  bool contactWorking;
  bool oneSubstepDrift;
  bool activeDrift;
  bool triggerPhase;
  bool driftTailLatch;
  bool driftGaugeWindow;
  bool forwardOneShot;
  bool instantAccelerationActive;
  bool dualActiveSpeedLocked;
  bool chargerActive;
  bool tachometerIncGauge;
  bool freeOrientationLatch;
  bool drifting;
  bool delayedDriftRequest;

  // Snapshot captured inside updateDualBooster (matches animationInput)
  int32_t animInPhysState;
  int32_t animInDualMode;
  float animInSpdKmh;

  // Track/crash tracking
  float prevSpeedKmh;
  int32_t hardCrashes;
  int32_t chargerGrazes;
  int32_t routeIdx;
  int32_t lap;
  float progress;
  bool finished;
  int32_t finishMs;
  int32_t lap1Ms;
};

// =========================================================================
// Orientation Math (orientation-math.ts verbatim float32)
// =========================================================================
inline Mat3 bodyBasisMatrix(const KartState& s) {
  Mat3 m;
  m.r[0] = { s.right.x, -s.forward.x, s.up.x };
  m.r[1] = { -s.right.z, s.forward.z, -s.up.z };
  m.r[2] = { s.right.y, -s.forward.y, s.up.y };
  return m;
}

inline void setBodyBasis(KartState& s, const Mat3& m) {
  s.right = { m.r[0].x, m.r[2].x, -m.r[1].x };
  s.forward = { -m.r[0].y, -m.r[2].y, m.r[1].y };
  s.up = { m.r[0].z, m.r[2].z, -m.r[1].z };
}

inline Quat quatFromMatrix(const Mat3& m) {
  const Vec3& r0 = m.r[0]; const Vec3& r1 = m.r[1]; const Vec3& r2 = m.r[2];
  float trace = (r0.x + r1.y) + r2.z;
  if (trace > 0.f) {
    float root = std::sqrt(trace + 1.f);
    float rec = 0.5f / root;
    return {
      root * 0.5f,
      (r2.y - r1.z) * rec,
      (r0.z - r2.x) * rec,
      (r1.x - r0.y) * rec,
    };
  }
  float diag[3] = { r0.x, r1.y, r2.z };
  int largest = 0;
  if (diag[1] > diag[largest]) largest = 1;
  if (diag[2] > diag[largest]) largest = 2;
  int next = (largest + 1) % 3;
  int last = (next + 1) % 3;
  float e[3][3] = {
    { r0.x, r0.y, r0.z },
    { r1.x, r1.y, r1.z },
    { r2.x, r2.y, r2.z },
  };
  float root = std::sqrt(((diag[largest] - diag[next]) - diag[last]) + 1.f);
  float rec = 0.5f / root;
  float im[3] = { 0.f, 0.f, 0.f };
  im[largest] = root * 0.5f;
  im[next] = (e[next][largest] + e[largest][next]) * rec;
  im[last] = (e[last][largest] + e[largest][last]) * rec;
  return { (e[last][next] - e[next][last]) * rec, im[0], im[1], im[2] };
}

inline Mat3 matrixFromQuat(const Quat& q) {
  float xx = q.x * q.x, yy = q.y * q.y, zz = q.z * q.z;
  float xy = q.x * q.y, xz = q.x * q.z, yz = q.y * q.z;
  float wx = q.w * q.x, wy = q.w * q.y, wz = q.w * q.z;
  Mat3 m;
  m.r[0] = { 1.f - (2.f * (yy + zz)), 2.f * (xy - wz), 2.f * (xz + wy) };
  m.r[1] = { 2.f * (xy + wz), 1.f - (2.f * (xx + zz)), 2.f * (yz - wx) };
  m.r[2] = { 2.f * (xz - wy), 2.f * (yz + wx), 1.f - (2.f * (xx + yy)) };
  return m;
}

inline Mat3 integrateOrientation(const Mat3& m, const Vec3& av, float sec) {
  Quat q = quatFromMatrix(m);
  float dw = 0.f;
  dw = dw - (q.x * av.x);
  dw = dw - (q.y * av.y);
  dw = dw - (q.z * av.z);
  float dx = (q.w * av.x);
  dx = dx + (q.y * av.z);
  dx = dx - (q.z * av.y);
  float dy = (q.w * av.y);
  dy = dy + (q.z * av.x);
  dy = dy - (q.x * av.z);
  float dz = (q.w * av.z);
  dz = dz + (q.x * av.y);
  dz = dz - (q.y * av.x);
  float hs = sec * 0.5f;
  Quat nq = { q.w + (dw * hs), q.x + (dx * hs), q.y + (dy * hs), q.z + (dz * hs) };
  float len = std::sqrt((((nq.w * nq.w) + (nq.x * nq.x)) + (nq.y * nq.y)) + (nq.z * nq.z));
  return matrixFromQuat({ nq.w / len, nq.x / len, nq.y / len, nq.z / len });
}

// =========================================================================
// Simulator Engine Class
// =========================================================================
class Sim1636 {
public:
  TrackData track;
  Tuning1636 tun;

  static inline int nitroCount(const KartState& s) {
    return (s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0);
  }

  inline void commitDriftCharge(KartState& s) const {
    float charge = s.committedGauge + s.pendingGauge;
    float mx = tun.driftMaxGauge;
    s.committedGauge = charge < mx ? charge : mx;
    s.driftGaugeWindow = false;
    s.driftGaugeElapsed = 0.f;
    s.pendingGauge = 0.f;
  }

  inline void clearWallGaugeRefund(KartState& s) const {
    s.resetRefillInitial = 0.f;
    s.resetRefillRemaining = 0.f;
  }

  inline void activateChargerIfReady(KartState& s) const {
    uint32_t upc = tun.chargerSystemBoosterUseCount;
    if (!tun.chargerEnabled || upc == 0 || s.chargerBoosterUses == 0
        || (s.chargerBoosterUses / upc) <= s.chargerActivations
        || s.chargerExpiryMs > s.nowMs || s.chargerActive
        || s.chargerPendingUses != upc) return;
    s.chargerActive = true;
    s.chargerActivations += 1;
    s.chargerPendingUses = 0;
    int32_t dur = static_cast<int32_t>(std::max(1.f, tun.chargerSystemUseTime * tun.chargerDurationScale));
    s.chargerExpiryMs = s.nowMs + static_cast<uint32_t>(dur);
  }

  inline int32_t classifyDualReady(const KartState& s, int32_t elapsed, int32_t mn, int32_t mx) const {
    if (elapsed > mx + 50) return 3;
    if (elapsed < mn) return 2;
    if (tun.dualTransLowSpeed > s.cachedDisplaySpeedKmh) return 4;
    if (s.dualBoosterState == 6) return 6;
    return 8; // dualBoostAuto is ALWAYS false!
  }

  inline bool refreshDualReady(KartState& s, int32_t& outRem) const {
    if (!tun.dualBoosterEnabled) { s.dualReadyRemainingMs = 0; return false; }
    if (s.dualActiveSpeedLocked && s.physicsState == 3) {
      s.dualBoosterState = 4; s.dualBoosterMode = 0; s.dualReadyRemainingMs = 0; return false;
    }
    if (s.physicsState != 3) {
      s.dualReadyRemainingMs = 0;
      s.dualBoosterState = (s.physicsState == 0 ? 0 : 1);
      if (s.dualBoosterMode == 1) s.dualBoosterMode = 0;
      return false;
    }
    int32_t dur = tun.normalBoosterTime;
    int32_t elapsed = dur - s.stateRemainingMs;
    float tick = static_cast<float>(dur) / 100.f;
    int32_t mn = static_cast<int32_t>(tick * tun.dualBoosterTickMin);
    int32_t mx = static_cast<int32_t>(tick * tun.dualBoosterTickMax);
    s.dualBoosterState = classifyDualReady(s, elapsed, mn, mx);
    if (s.dualBoosterState < 6) {
      s.dualReadyRemainingMs = 0;
      if (s.dualBoosterMode == 1) s.dualBoosterMode = 0;
      return false;
    }
    s.dualBoosterMode = 1;
    outRem = mx - elapsed;
    s.dualReadyRemainingMs = std::max(0, outRem);
    return true;
  }

  inline void updateDualBooster(KartState& s) const {
    s.animInPhysState = s.physicsState;
    s.animInDualMode = s.dualBoosterMode;
    s.animInSpdKmh = s.cachedDisplaySpeedKmh;
    if (s.physicsState == 10) {
      if (tun.dualTransLowSpeed > s.cachedDisplaySpeedKmh) {
        s.physicsState = 3;
        s.dualBoosterState = 4;
        s.dualBoosterMode = 0;
        s.dualReadyRemainingMs = 0;
        s.dualActiveSpeedLocked = true;
        return;
      }
      s.dualBoosterMode = 3;
      s.dualReadyRemainingMs = 0;
      return;
    }
    int32_t rem = 0;
    if (refreshDualReady(s, rem)) {
      if (s.dualBoosterState == 6 && rem <= 0) {
        s.physicsState = 10;
        s.dualBoosterState = 5;
        s.dualBoosterMode = 3;
        s.dualReadyRemainingMs = 0;
      }
    }
  }

  inline bool startNormalBooster(KartState& s) const {
    if ((s.physicsState != 0 && s.physicsState != 18) || s.forwardSource == 0) return false;
    if (s.speedSlots[0] != 6) return false;
    s.speedSlots[0] = s.speedSlots[1];
    s.speedSlots[1] = -1;
    int32_t dur = tun.normalBoosterTime;
    s.physicsState = 3;
    s.dualActiveSpeedLocked = false;
    s.stateRemainingMs = dur;
    s.resultBoosterCount += 1;
    s.chargerBoosterUses += 1;
    if (tun.chargerEnabled && !s.chargerActive) s.chargerPendingUses += 1;
    activateChargerIfReady(s);
    return true;
  }

  inline void armDualBooster(KartState& s) const {
    if (s.physicsState != 3) return;
    int32_t rem = 0;
    if (refreshDualReady(s, rem)) s.dualBoosterState = 6;
  }

  inline void startDriftInstantBoost(KartState& s) const {
    s.driftLifecycleB50 = 0.f;
    s.driftLifecycleB44 = tun.driftBoostTick ? (static_cast<float>(tun.driftBoostTick) / 1000.f) : 0.5f;
    s.physicsState = 2;
    s.stateRemainingMs = 0;
  }

  inline void handleDriftChord(KartState& s, bool pressed) const {
    if (pressed) {
      if (!s.rawDriftHeld || s.rawSteer == 0 || s.driftStartedThisHold) return;
      s.driftStartedThisHold = true;
      s.derivedDriftHeld = true;
      if (s.driftDecay <= 0.f) {
        s.activeDrift = true;
        s.triggerPhase = true;
        s.driftTailLatch = s.localForwardSpeed > 0.f;
        if (!s.contactWorking) s.delayedDriftRequest = true;
      }
      return;
    }
    s.derivedDriftHeld = s.rawDriftHeld;
    s.activeDrift = false;
    s.delayedDriftRequest = false;
  }

  inline void dispatchEdge(KartState& s, uint8_t action, bool down) const {
    switch (action) {
      case 0: // SteerLeft
        if (down) { s.rawSteer = 1; s.leftHeld = true; }
        else { s.leftHeld = false; s.rawSteer = s.rightHeld ? -1 : 0; }
        handleDriftChord(s, down);
        return;
      case 1: // SteerRight
        if (down) { s.rawSteer = -1; s.rightHeld = true; }
        else { s.rightHeld = false; s.rawSteer = s.leftHeld ? 1 : 0; }
        handleDriftChord(s, down);
        return;
      case 2: // Forward
        s.forwardSource = down ? 1 : 0;
        if (down) {
          s.forwardOneShot = true;
          if (s.driftLifecycleB50 > 0.f) startDriftInstantBoost(s);
        } else {
          if (s.physicsState < 13 || s.physicsState > 16) {
            s.physicsState = 0;
            s.stateRemainingMs = 0;
          }
        }
        // Start race booster window (official KartSim fL: ±100ms around startAtMs=7000 -> [7000..7100]!)
        if (s.nowMs >= 7000 && s.nowMs <= 7100 && s.physicsState == 0) {
          s.physicsState = 1;
          s.stateRemainingMs = tun.startBoosterTimeSpeed;
        }
        return;
      case 3: // Reverse
        s.reverseSource = down ? 1 : 0;
        return;
      case 4: // Drift
        s.rawDriftHeld = down;
        if (!down) s.driftStartedThisHold = false;
        handleDriftChord(s, down);
        return;
      case 5: // UseItemOrBooster
        if (down) {
          startNormalBooster(s);
          armDualBooster(s);
        }
        return;
      case 8: // GaugeState (EX)
        if (down) {
          if (tun.instAccelGaugeLength > 0.f && s.instantGauge >= tun.instAccelGaugeMinUsable) {
            s.instantAccelerationActive = true;
          }
        }
        return;
      default:
        return;
    }
  }

  inline void animEnter(KartState& s, int32_t st, uint32_t t, uint32_t durOv) const {
    if (st < 0 || st >= 7 || tun.animClipMax[st] < 0) return;
    s.animState = st;
    s.animEnteredAt = t;
    s.animDurOverride = durOv;
  }

  inline void animAdvance(KartState& s, uint32_t t) const {
    if (s.animState < 0 || s.animState >= 7 || tun.animClipMax[s.animState] < 0) return;
    if (s.animEnteredAt == 0) s.animEnteredAt = t;
    uint32_t el = t >= s.animEnteredAt ? (t - s.animEnteredAt) : 0;
    uint32_t lim = s.animDurOverride > 0 ? s.animDurOverride : static_cast<uint32_t>(tun.animClipMax[s.animState]);
    if (el >= lim) {
      int32_t nxt = -1;
      if (s.animState == 1 || s.animState == 6) nxt = 2;
      else if (s.animState == 3) nxt = 0;
      else if (s.animState == 4) nxt = 5;
      if (nxt >= 0 && tun.animClipMax[nxt] >= 0) animEnter(s, nxt, t, 0);
    }
  }

  inline void updateAnim(KartState& s, uint32_t t) const {
    // Matches wr1636-runtime.mjs updateAnim() + updateGhostVisualAnimation() verbatim!
    int32_t ps = s.animInPhysState;
    int32_t dm = s.animInDualMode;
    float spd = s.animInSpdKmh;
    bool charging = (tun.isTransformAutoCharge && spd > tun.animAutoChargeLowSpeed) || (ps > 2 && ps < 12);
    // updateDualTransform
    if (dm == 1 || dm == 2) {
      if (charging && s.animState == 2) animEnter(s, 4, t, tun.animTransformTime);
    } else if (ps != 10 && (s.animState == 4 || s.animState == 5)) {
      animEnter(s, 6, t, 0);
    }
    if (charging && (s.animState == 0 || s.animState == 3)) animEnter(s, 1, t, tun.animTransformTime);
    else if (!charging && (s.animState == 1 || s.animState == 2)) animEnter(s, 3, t, 0);
    animAdvance(s, t);
    int32_t curPs = s.physicsState;
    if (curPs != s.prevAudioState && curPs == 10 && s.dualBoosterMode == 3 && tun.animDualUse) {
      if (s.animState < 4) animEnter(s, 4, 0, 1);
    }
    s.prevAudioState = curPs;
  }

  void stepSubstep(KartState& s, float sec) const {
    // 1. Timers (advanceStateTimerMilliseconds(2) + updateDriftWindows)
    if (s.stateRemainingMs <= 0) {
      if (s.physicsState != 0 && s.physicsState != 2) s.physicsState = 0;
    } else {
      s.stateRemainingMs = std::max(0, s.stateRemainingMs - 2);
      if (s.stateRemainingMs == 0) s.physicsState = 0;
    }
    if (s.driftLifecycleB50 > 0.f) {
      float rem = s.driftLifecycleB50 - sec;
      s.driftLifecycleB50 = rem > 0.f ? rem : 0.f;
    }
    if (s.driftLifecycleB44 > 0.f || s.physicsState == 2) {
      s.driftLifecycleB44 = s.driftLifecycleB44 - sec;
      if (s.driftLifecycleB44 <= 0.f) {
        s.driftLifecycleB44 = 0.f;
        if (s.physicsState == 2) s.physicsState = 0;
      }
    }

    // 2. Rebuild body state
    Vec3 force = { 0.f, 0.f, 0.f }, torque = { 0.f, 0.f, 0.f };
    s.localForwardSpeed = road_dot(s.vel, s.forward);
    s.localRightSpeed = road_dot(s.vel, s.right);
    s.localUpSpeed = road_dot(s.vel, s.up);
    s.bodySpeed = std::sqrt(road_dot(s.vel, s.vel));

    // 3. Probe 4 wheels (wheel-probe.ts)
    float oldComp[4] = { s.wheelComp[0], s.wheelComp[1], s.wheelComp[2], s.wheelComp[3] };
    s.contactWorking = false;
    s.grounded = false;
    s.wheelAvgNormal = { 0.f, 0.f, 0.f };
    int contacts = 0;
    const float wheelH = 0.5f;
    const float wPos = tun.wheelPosition;
    Vec3 side = v_scale(v_scale(s.right, tun.rawHalfWidth), wPos);
    Vec3 fwdW = v_scale(v_scale(s.forward, tun.rawHalfLength), wPos);
    static constexpr float wc[4][2] = { {1.f, 1.f}, {-1.f, 1.f}, {1.f, -1.f}, {-1.f, -1.f} };
    Vec3 upLift = v_scale(s.up, wheelH);
    Vec3 rayDir = v_scale(s.up, -1.0f);

    for (int w = 0; w < 4; ++w) {
      Vec3 orig = { s.pos.x + upLift.x, s.pos.y + upLift.y, s.pos.z + upLift.z };
      orig = v_add(orig, v_scale(side, wc[w][0]));
      orig = v_add(orig, v_scale(fwdW, wc[w][1]));
      Vec3 hPt, hNorm;
      if (!track.rayQuery(orig, rayDir, false, hPt, hNorm)) {
        s.wheelHit[w] = false;
        s.wheelComp[w] = 0.f;
        s.wheelCompDelta[w] = 0.f;
        s.wheelNormals[w] = { 0.f, 0.f, 0.f };
        continue;
      }
      s.wheelHit[w] = true;
      s.grounded = true;
      s.contactWorking = true;
      contacts++;
      s.wheelNormals[w] = hNorm;
      s.wheelAvgNormal = v_add(s.wheelAvgNormal, hNorm);
      float pen = road_dot(hPt, s.up) - (road_dot(s.pos, s.up) - wheelH);
      float comp = std::min(1.0f, std::max(0.f, pen));
      s.wheelComp[w] = comp;
      s.wheelCompDelta[w] = comp - oldComp[w];
    }
    if (contacts > 0) {
      float cf = static_cast<float>(contacts);
      s.wheelAvgNormal = { s.wheelAvgNormal.x / cf, s.wheelAvgNormal.y / cf, s.wheelAvgNormal.z / cf };
    }
    if (contacts > 2) s.freeOrientationLatch = false;

    // 4. Grounded vs Airborne forces
    if (s.grounded) {
      // Suspension force (surface-forces.ts)
      Vec3 wf = { force.x, -force.z, force.y };
      Vec3 wt = { torque.x, -torque.z, torque.y };
      Vec3 wUp = { s.up.x, -s.up.z, s.up.y };
      for (int w = 0; w < 4; ++w) {
        float sf = 0.f;
        if (s.wheelHit[w]) {
          float cd = s.wheelCompDelta[w];
          float damp = cd > 0.f ? tun.suspPosDamp : tun.suspNegDamp;
          sf = (tun.suspSpring * s.wheelComp[w]) + ((cd / sec) * damp);
        }
        float vf = 0.f;
        if (sf > 0.f) {
          Vec3 wn = { s.wheelNormals[w].x, -s.wheelNormals[w].z, s.wheelNormals[w].y };
          vf = std_dot(wn, wUp) * sf;
        }
        wf = v_add(wf, v_scale(wUp, vf));
        Vec3 wOff = { tun.rawHalfWidth * wc[w][0], (-tun.rawHalfLength) * wc[w][1], 0.f };
        Vec3 tc = v_cross(wOff, { 0.f, 0.f, vf });
        const float lev = 0.10000000149011612f;
        wt = v_add(wt, { tc.x * lev, tc.y * lev, tc.z * lev });
      }
      Vec3 gW = { tun.gravity.x, -tun.gravity.z, tun.gravity.y };
      wf = v_add(wf, v_scale(gW, tun.mass));
      force = { wf.x, wf.z, -wf.y };
      torque = { wt.x, wt.z, -wt.y };

      // Longitudinal force (continuous-motion.ts)
      Vec3 fwdAxis = cross_road_space(s.right, s.wheelAvgNormal);
      if (s.forwardSource > 0) {
        float df = tun.forwardAccel;
        if (s.physicsState == 1) df = tun.startForwardAccelSpeed;
        float bf = 1.f;
        if (s.physicsState >= 1 && s.physicsState <= 11) {
          bool transAnim = s.physicsState != 2 &&
            (s.animState == 2 || s.animState == 4 || s.animState == 5 || s.animState == 6);
          bf = (tun.useTransformBooster && transAnim) ? tun.transAccelFactor : tun.boostAccelFactor;
        }
        if (s.physicsState == 2) bf = bf * tun.driftBoostMulAccelFactor;
        if (s.physicsState == 10) bf = bf * tun.dualMulAccelFactor;
        if (s.instantAccelerationActive) {
          float instF = tun.instAccelFactor;
          if (tun.wallCollGaugeMinVelBound > s.cachedDisplaySpeedKmh) instF = instF * 2.f;
          bf = bf * instF;
        }
        if (s.oneSubstepDrift) df = tun.driftEscapeForce;
        Vec3 dv = v_scale(v_scale(v_scale(fwdAxis, df), 1.f), bf);
        force = v_add(force, dv);
        if (s.localForwardSpeed < 0.f) {
          float recSpd = (s.activeDrift || s.oneSubstepDrift) ? s.bodySpeed : std::min(5.f, s.bodySpeed);
          force = v_add(force, v_scale(v_scale(s.forward, recSpd), tun.massGravityForce));
        }
        s.reverseAccumulator = 0.f;
      } else {
        bool braking = false;
        if (s.reverseSource > 0) {
          braking = true;
          if (s.localForwardSpeed < 0.5f) {
            s.reverseAccumulator = s.reverseAccumulator + sec;
            if (s.localForwardSpeed < -0.5f) s.reverseAccumulator = 1.f;
            if (s.reverseAccumulator > 0.2f) {
              force = v_add(force, v_scale(fwdAxis, -tun.backwardAccel));
              braking = false;
            }
            if (braking && s.reverseAccumulator <= 0.2f && std::fabs(s.localRightSpeed) < 0.2f) {
              s.vel = { 0.f, 0.f, 0.f };
              braking = false;
            }
          }
        } else if (s.localForwardSpeed >= -0.5f && s.localForwardSpeed <= 0.5f) {
          s.reverseAccumulator = s.reverseAccumulator + sec;
        }
        if (braking) {
          float vlen = road_len(s.vel);
          Vec3 td = vlen > 0.f ? Vec3{ s.vel.x / vlen, s.vel.y / vlen, s.vel.z / vlen } : Vec3{ 1.f, 1.f, 1.f };
          td = v_sub(td, v_scale(s.up, road_dot(td, s.up)));
          float bForce = road_dot(td, fwdAxis) > 0.800000011920929f ? tun.gripBrake : tun.slipBrake;
          force = v_sub(force, v_scale(td, bForce));
        }
      }

      // Delayed drift request consumed on first grounded substep (frame-pipeline.ts:139-146)
      if (s.delayedDriftRequest) {
        s.delayedDriftRequest = false;
        if (s.driftDecay <= 0.f) {
          s.activeDrift = true;
          s.triggerPhase = true;
          s.driftTailLatch = s.localForwardSpeed > 0.f;
        }
      }

      // Steering & Tires (steering-tires.ts)
      const float PI32 = 3.141592025756836f;
      const float HALF_WB = 0.5f;
      float fwdSpd = s.localForwardSpeed;
      float latSpd = s.localRightSpeed;
      float gndSpd = std::sqrt((fwdSpd * fwdSpd) + (latSpd * latSpd));
      float dir = fwdSpd > 0.f ? 1.f : -1.f;
      float steer = static_cast<float>(s.rawSteer);
      float maxSteerRad = (PI32 * tun.maxSteerDeg) / 180.f;
      float stAng = steer * maxSteerRad;
      float spdCon = std::fabs(fwdSpd / tun.steerConstraint);
      stAng = static_cast<float>(std::exp(static_cast<double>(-spdCon))) * stAng;
      if (s.forwardSource != 0 && (s.steeringEnvelope * stAng) > 0.f && std::fabs(s.steeringEnvelope) < std::fabs(stAng)) {
        stAng = s.steeringEnvelope;
      } else {
        s.steeringEnvelope = stAng;
      }
      s.steeringAngle = stAng;

      float fGrip = 0.f, rGrip = 0.f, leanT = 0.f;
      bool ordTurn = false;
      bool firstDrift = s.oneSubstepDrift;
      bool driftingAtEntry = s.activeDrift || firstDrift;
      s.oneSubstepDrift = false;
      float gForce = tun.massGravityForce;

      if (gndSpd > 5.f) {
        float fYaw = (s.angVel.y * HALF_WB) / gndSpd;
        float rYaw = fYaw;
        float latRatio = latSpd / gndSpd;
        if (!s.activeDrift && !s.triggerPhase && std::fabs(latSpd) > (std::fabs(fwdSpd) * 1.2f) && gndSpd > 15.f) {
          s.oneSubstepDrift = true;
        }
        if (s.triggerPhase) {
          fGrip = 0.f;
          rGrip = (((-gForce * tun.frontGripFactor) * (steer * maxSteerRad)) * tun.driftTrigFactor);
          if (s.triggerTimer > 0.f) {
            s.triggerTimer = s.triggerTimer - sec;
            if (!(s.triggerTimer > 0.f)) {
              s.triggerTimer = 0.f;
              s.triggerPhase = false;
              if (!s.driftGaugeWindow) {
                s.driftGaugeWindow = true;
                s.driftGaugeElapsed = 0.f;
                s.pendingGauge = 0.f;
              }
            }
          } else {
            s.triggerTimer = tun.driftTrigTime;
            s.driftDecay = s.triggerTimer * 2.f;
          }
        } else if (s.activeDrift || s.driftDecay > 0.f || s.oneSubstepDrift) {
          if (s.activeDrift) {
            fGrip = ((gForce * tun.frontGripFactor) * ((((steer * maxSteerRad) * dir) - latRatio) - fYaw)) * tun.driftSlipFactor;
            rGrip = ((gForce * tun.rearGripFactor) * ((-latRatio) + rYaw)) * tun.driftSlipFactor;
          } else {
            fGrip = ((gForce * tun.frontGripFactor) * (((stAng * dir) - latRatio) - fYaw)) * tun.driftSlipFactor;
            rGrip = ((gForce * tun.rearGripFactor) * ((-latRatio) + rYaw)) * tun.driftSlipFactor;
          }
          leanT = (-(fGrip + rGrip)) * tun.driftLeanFactor;
          if (!(s.bodySpeed > 10.f)) leanT = leanT * 0.5f;
          float dec = s.driftDecay - sec;
          s.driftDecay = dec > 0.f ? dec : 0.f;
        } else {
          ordTurn = true;
          fGrip = (gForce * tun.frontGripFactor) * (((stAng * dir) - latRatio) - fYaw);
          rGrip = (gForce * tun.rearGripFactor) * ((-latRatio) + rYaw);
          leanT = (-(fGrip + rGrip)) * tun.steerLeanFactor;
          if (s.driftGaugeWindow) commitDriftCharge(s);
        }
      } else {
        s.activeDrift = false; s.triggerTimer = 0.f; s.driftDecay = 0.f;
        s.triggerPhase = false; s.driftTailLatch = false;
        if (s.driftGaugeWindow) commitDriftCharge(s);
        float fYaw = (s.angVel.y * HALF_WB) / 5.f;
        float latRatio = latSpd / 5.f;
        float nsAng = gndSpd < 0.5f ? 0.f : (stAng * dir);
        fGrip = (gForce * tun.frontGripFactor) * ((nsAng - latRatio) - fYaw);
        rGrip = (gForce * tun.rearGripFactor) * ((-latRatio) + fYaw);
      }
      float totGrip = fGrip + rGrip;
      float yawT = (HALF_WB * fGrip) - (HALF_WB * rGrip);
      float cDrag = ordTurn ? ((-std::fabs(totGrip)) * tun.cornerDrawFactor) : 0.f;
      force.x = force.x + ((s.right.x * totGrip) + ((-s.forward.x) * cDrag));
      force.y = force.y + ((s.right.y * totGrip) + ((-s.forward.y) * cDrag));
      force.z = force.z + ((s.right.z * totGrip) + ((-s.forward.z) * cDrag));
      torque.y = torque.y + yawT;
      torque.z = torque.z - leanT;
      if (s.driftTailLatch && driftingAtEntry && !s.activeDrift && !s.oneSubstepDrift && s.driftLifecycleB50 == 0.f) {
        s.driftTailLatch = fwdSpd > 0.f;
        s.driftLifecycleB50 = 0.5f;
      }
    } else {
      // Airborne forces (surface-forces.ts)
      force.x = force.x + (tun.gravity.x * tun.mass);
      force.y = force.y + (tun.gravity.y * tun.mass);
      force.z = force.z + (tun.gravity.z * tun.mass);
      torque = v_sub(torque, v_scale(s.angVel, 30.f));
      if (s.freeOrientationLatch) {
        if (s.up.y < 0.5f) {
          float corr = (1.f - s.up.y) * (s.right.y > 0.f ? 90.f : -90.f);
          torque.z = torque.z - corr;
        }
        if (s.forward.y > 0.5f) torque.x = torque.x + ((s.forward.y + 1.f) * 90.f);
        else if (s.forward.y < -0.5f) torque.x = torque.x - ((1.f - s.forward.y) * 90.f);
      }
      s.activeDrift = false; s.oneSubstepDrift = false; s.triggerPhase = false; s.steeringEnvelope = 0.f;
    }

    // 5. Speed charge eligibility + Drag (continuous-motion.ts)
    s.tachometerIncGauge = (tun.chargeBoostBySpeed != 0.f) && s.contactWorking
      && s.physicsState == 0 && !s.driftGaugeWindow
      && (s.cachedDisplaySpeedKmh >= tun.autoChargeLowSpeed);

    Vec3 linDrag = v_scale(s.vel, -tun.airFriction);
    Vec3 angDrag = v_scale(s.angVel, -tun.airFriction);
    if (s.grounded) {
      float vl = road_len(s.vel);
      Vec3 d = v_scale(v_scale(s.vel, vl), tun.dragFactor);
      linDrag = v_sub(linDrag, d);
    }
    force = v_add(force, linDrag);
    torque = v_add(torque, angDrag);

    // 6. Integrate velocity (continuous-motion.ts)
    s.vel.x = s.vel.x + ((force.x / tun.mass) * sec);
    s.vel.y = s.vel.y + ((force.y / tun.mass) * sec);
    s.vel.z = s.vel.z + ((force.z / tun.mass) * sec);
    float invI = 12.f / tun.mass;
    Vec3 iv = { invI * s.angVel.x, invI * s.angVel.y, invI * s.angVel.z };
    Vec3 gyro = v_cross(s.angVel, iv);
    Vec3 ac = v_sub(torque, gyro);
    s.angVel.x = s.angVel.x + ((invI * ac.x) * sec);
    s.angVel.y = s.angVel.y + ((invI * ac.y) * sec);
    s.angVel.z = s.angVel.z + ((invI * ac.z) * sec);

    // 7. Instant acceleration gauge + Drift gauge + Speed gauge + Reset refill
    if (tun.instAccelGaugeLength > 0.f) {
      if (s.instantAccelerationActive) {
        s.instantGauge = std::max(0.f, s.instantGauge - (1000.f * sec));
        if (!(s.instantGauge > 0.f)) s.instantAccelerationActive = false;
      } else if (s.cachedDisplaySpeedKmh >= tun.autoChargeLowSpeed) {
        float rate = s.physicsState == 0 ? tun.chargeInstAccelGaugeByGrip : tun.chargeInstAccelGaugeByBoost;
        if (s.physicsState != 0 && tun.chargerEnabled && s.chargerActive) rate = rate + tun.chargeInstAccelGaugeByBoostAdded;
        float chg = (rate * sec) * tun.instAccelGaugeLength;
        s.instantGauge = std::min(tun.instAccelGaugeLength, s.instantGauge + chg);
      }
    }
    if (s.grounded && s.driftGaugeWindow && s.localForwardSpeed >= 0.f) {
      float chg = (s.localRightSpeed * s.localRightSpeed) * sec;
      s.driftGaugeElapsed = s.driftGaugeElapsed + sec;
      float wChg = s.driftGaugeElapsed < 0.2f ? (3.f * chg)
        : s.driftGaugeElapsed < 0.5f ? (1.5f * chg)
        : (chg / (2.f * s.driftGaugeElapsed));
      if (tun.chargerEnabled && s.chargerActive) wChg = wChg * tun.driftGaugeFactor;
      s.pendingGauge = s.pendingGauge + wChg;
    }
    if (s.tachometerIncGauge) {
      s.driftGaugeElapsed = s.driftGaugeElapsed + sec;
      float rate = tun.chargeBoostBySpeed;
      if (tun.chargerEnabled && s.chargerActive) rate = rate + tun.chargeBoostBySpeedAdded;
      float upd = s.committedGauge + (sec * rate);
      s.committedGauge = upd >= tun.driftMaxGauge ? tun.driftMaxGauge : upd;
    }
    if (tun.wallCollGaugeCooldownTime && s.resetRefillRemaining > 0.f) {
      if (!(s.nowMs < s.resetRefillAnchorMs + tun.wallCollGaugeCooldownTime)) {
        clearWallGaugeRefund(s);
      } else {
        float amt;
        if (!(s.nowMs < s.resetRefillAnchorMs + 500)) {
          amt = s.resetRefillRemaining * tun.driftMaxGauge;
          clearWallGaugeRefund(s);
        } else {
          float fr = (s.resetRefillInitial * sec) * 2.f;
          if (fr < s.resetRefillRemaining) {
            amt = fr * tun.driftMaxGauge;
            s.resetRefillRemaining = s.resetRefillRemaining - fr;
          } else {
            amt = s.resetRefillRemaining * tun.driftMaxGauge;
            clearWallGaugeRefund(s);
          }
        }
        s.committedGauge = std::min(tun.driftMaxGauge, s.committedGauge + amt);
      }
    }

    // 8. Primary Track OBB Collision (track-collision.ts)
    float vOff = tun.rawHeight > 1.f ? (0.4f * tun.rawHeight) : tun.rawHeight;
    Vec3 boxC = v_add(s.pos, v_scale(s.up, vOff));
    Vec3 boxAxes[3] = { s.right, s.forward, s.up };
    float boxHE[3] = { tun.rawHalfWidth * tun.scaleX, tun.rawHalfLength * tun.scaleY, 0.699999988079071f * vOff };
    Vec3 hitNormals[32];
    int nHits = track.queryObb(boxC, boxAxes, boxHE, hitNormals, 32);
    for (int hi = 0; hi < nHits; ++hi) {
      Vec3 n = hitNormals[hi];
      float incSpd = road_dot(n, s.vel);
      if (incSpd >= 0.f) continue;
      Vec3 incoming = v_scale(n, incSpd);
      Vec3 latVel = v_sub(s.vel, incoming);
      s.steeringEnvelope = 0.f;
      if (n.y > 0.65f) {
        float reb = 0.699999988079071f * std::fabs(road_dot(s.forward, n));
        s.vel = v_sub(latVel, v_scale(incoming, reb));
        Vec3 ax = v_cross(n, s.up);
        s.angVel.x = s.angVel.x - (road_dot(ax, s.right) * 0.1f);
        s.angVel.z = s.angVel.z - (road_dot(ax, s.forward) * 0.1f);
        continue;
      }
      // Low wall hit!
      s.resultCrashCount += 1;
      // Preserve drift charge
      if (tun.driftGaugeReset) {
        float pres = tun.driftGaguePreservePercent;
        if (pres == 0.f) { s.driftTailLatch = false; s.driftGaugeWindow = false; s.driftGaugeElapsed = 0.f; }
        float fac = (tun.chargerEnabled && s.chargerActive) ? 100.f : pres;
        s.pendingGauge = s.pendingGauge * fac;
      }
      // Begin wall gauge / instant wall charge windows!
      if (tun.instAccelGaugeCooldownTime && tun.instAccelGaugeLength > 0.f
          && s.cachedDisplaySpeedKmh >= tun.instAccelGaugeMinVelBound
          && s.instantWallCollisionAnchorMs == 0) {
        if (s.nowMs > s.instantWallCooldownAnchorMs + tun.instAccelGaugeCooldownTime) {
          s.instantWallCooldownAnchorMs = 0;
          s.instantWallCollisionAnchorMs = s.nowMs;
        }
      }
      if (tun.wallCollGaugeCooldownTime && s.cachedDisplaySpeedKmh >= tun.wallCollGaugeMinVelBound
          && s.wallCollisionAnchorMs == 0) {
        if (s.nowMs > s.resetRefillAnchorMs + tun.wallCollGaugeCooldownTime) {
          s.resetRefillAnchorMs = 0;
          s.wallCollisionAnchorMs = s.nowMs;
        }
      }

      float impact = road_len(incoming);
      float slideSpd = road_len(latVel);
      float latRec = std::min(1.5f * impact, 0.6000000238418579f * slideSpd);
      Vec3 slideDir = slideSpd > 0.f ? Vec3{ latVel.x / slideSpd, latVel.y / slideSpd, latVel.z / slideSpd } : Vec3{};
      Vec3 recoil = v_sub(v_scale(incoming, -1.5f), v_scale(slideDir, latRec));
      recoil.y = 0.f;
      if (road_dot(s.vel, s.vel) < 100.f && !s.activeDrift && s.grounded && s.forwardSource == 1
          && (s.rawSteer == 1 || s.rawSteer == -1)) {
        Vec3 bwd = v_scale(s.forward, -1.f);
        float bl = road_len(bwd);
        Vec3 bDir = { bwd.x / bl, bwd.y / bl, bwd.z / bl };
        float al = road_dot(n, bDir);
        float tAmp = road_dot(n, v_scale(s.right, static_cast<float>(s.rawSteer))) >= 0.f
          ? ((al * al) * al)
          : std::max((al = 2.f - al), 1.5f);
        float sScale = (3.f * al) + 1.f;
        Vec3 incDir = { incoming.x / impact, incoming.y / impact, incoming.z / impact };
        recoil = v_sub(recoil, v_scale(incDir, sScale));
        float st = static_cast<float>(s.rawSteer);
        recoil = v_add(recoil, v_scale(v_scale(s.right, sScale), st));
        s.angVel.y = s.angVel.y + (((6.f * tAmp) + 2.f) * st);
      }
      s.vel = v_add(s.vel, recoil);
      // Wall angular response
      float fc = road_dot(n, s.forward);
      float rc = road_dot(n, s.right);
      float hi2 = std::fabs(road_dot(n, s.vel) * 0.5f);
      float iScale = std::min(50.f, std::max(1.f, hi2));
      float yaw = std::fabs(fc * 0.8f) <= std::fabs(rc)
        ? ((fc * (rc <= 0.f ? 1.f : -1.f)) * iScale)
        : ((rc * (fc <= 0.f ? -1.f : 1.f)) * iScale);
      Vec3 imp = { 0.f, yaw, 0.f };
      if (road_dot(imp, s.angVel) <= 1.f) s.angVel = v_add(s.angVel, imp);
    }

    // 9. Supplemental wheel recovery (wheel-recovery.ts)
    if (s.grounded && contacts > 0 && contacts < 4) {
      int rCnt = contacts;
      Vec3 rDir = { 0.f, -2.f, 0.f };
      for (int w = 0; w < 4; ++w) {
        if (s.wheelHit[w]) continue;
        Vec3 o = s.pos;
        o = v_add(o, v_scale(v_scale(v_scale(s.right, tun.rawHalfWidth), wc[w][0]), 0.800000011920929f));
        o = v_add(o, v_scale(v_scale(v_scale(s.forward, tun.rawHalfLength), wc[w][1]), 0.800000011920929f));
        o = v_add(o, v_scale(s.up, 0.5f));
        o.y = o.y + 1.f;
        Vec3 hp, hn;
        if (track.rayQuery(o, rDir, false, hp, hn)) rCnt++;
      }
      if (rCnt == 4) s.vel.y = s.vel.y + 0.18000000715255737f;
    }

    // 10. Integrate position & standard orientation (orientation-integration.ts)
    s.pos.x = s.pos.x + (s.vel.x * sec);
    s.pos.y = s.pos.y + (s.vel.y * sec);
    s.pos.z = s.pos.z + (s.vel.z * sec);
    Mat3 origB = bodyBasisMatrix(s);
    for (int att = 0; att < 5; ++att) {
      Vec3 avR = { s.angVel.x, -s.angVel.z, s.angVel.y };
      Mat3 cand = integrateOrientation(origB, avR, sec);
      if (s.freeOrientationLatch || cand.r[2].z >= 0.5f || att == 4) {
        setBodyBasis(s, cand);
        break;
      }
      if (att < 3) { s.angVel.x = s.angVel.x * 0.1f; s.angVel.z = s.angVel.z * 0.1f; }
      else { s.angVel.x = 0.f; s.angVel.z = 0.f; }
    }

    s.drifting = s.activeDrift || s.driftDecay > 0.f || s.oneSubstepDrift;
  }

  void updateProgress(KartState& s) const {
    const int N = static_cast<int>(track.route.size());
    if (N < 2) return;
    float prevZ = s.pos.z - s.vel.z * 0.008f;
    // Exact start/finish plane at route[0] (z ≈ -520.68634, driving in -Z direction, x ∈ [115..165])
    const float sfZ = track.route[0].z;
    // Exact start/finish line crossing detection BEFORE wrapping routeIdx (3D road-level gate):
    bool nearLapEnd = (s.routeIdx > N - 15) || (s.lap >= 1 && s.progress > s.lap * track.trackLength - 110.f);
    if (s.pos.y > 24.0f && s.pos.y < 33.0f && s.pos.x > 130.5f && s.pos.x < 156.5f && prevZ > sfZ && s.pos.z <= sfZ) {
      if (s.lap == 0) {
        s.lap = 1;
        s.routeIdx = 0;
      } else if (s.elapsedMs > 20000 && nearLapEnd) {
        s.lap += 1;
        s.routeIdx = 0;
        if (s.lap == 2 && s.lap1Ms == 0) s.lap1Ms = static_cast<int32_t>(s.elapsedMs);
        if (s.lap == 3 && !s.finished) {
          s.finished = true;
          s.finishMs = static_cast<int32_t>(s.elapsedMs);
        }
      }
    } else if (s.lap >= 1 && s.elapsedMs > 20000 && nearLapEnd && prevZ > sfZ && s.pos.z <= sfZ && !s.finished) {
      s.hardCrashes += 1;
    }
    // Local point-to-SEGMENT search around routeIdx (-4..+14) WITHOUT false wrap across lap boundary!
    int best = s.routeIdx;
    float bestFrac = 0.f;
    float bestD2 = 1e30f;
    for (int off = -4; off <= 14; ++off) {
      int raw = s.routeIdx + off;
      if (raw < 0) continue;
      if (raw >= N) continue; // Never wrap past N-1 into index 0..13 before actually crossing sfZ!
      const auto& a = track.route[raw];
      const auto& b = track.route[(raw + 1) % N];
      float sx = b.x - a.x, sz = b.z - a.z;
      float sl2 = sx * sx + sz * sz;
      float t = sl2 > 1e-4f ? std::clamp(((s.pos.x - a.x) * sx + (s.pos.z - a.z) * sz) / sl2, 0.f, 1.f) : 0.f;
      float px = a.x + sx * t, pz = a.z + sz * t;
      float dx = s.pos.x - px, dz = s.pos.z - pz;
      float d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = raw; bestFrac = t; }
    }
    s.routeIdx = best;
    const auto& cur = track.route[best];
    const auto& nxt = track.route[(best + 1) % N];
    float segS = (best + 1 < N) ? (nxt.s - cur.s) : (track.trackLength - cur.s);
    float lapS = cur.s + bestFrac * segS;
    if (s.lap == 0 && s.pos.z > sfZ) lapS = -(s.pos.z - sfZ);
    if (s.finished) {
      s.progress = track.trackLength * 2.f + (sfZ - s.pos.z);
    } else {
      s.progress = (s.lap >= 1 ? (s.lap - 1) * track.trackLength : 0.f) + lapS;
    }
    // Abyss / out-of-map auto-reset guard (valid village_R01 y ∈ [26.78, 81.92]):
    if (s.pos.y < 22.0f || s.pos.y > 95.0f) {
      s.hardCrashes += 1;
    }
  }

  // Advance ONE 8ms tick (4 x 2ms substeps) — matches wr1636-runtime.mjs stepEdges() verbatim!
  void stepTick(KartState& s, const EdgeEvent* edges, int nEdges) const {
    for (int i = 0; i < nEdges; ++i) dispatchEdge(s, edges[i].action, edges[i].down != 0);
    s.nowMs += 8;
    s.elapsedMs += 8;
    s.tickIndex += 1;

    // settleInstantWallCharge (frame-update.ts line 75)
    if (tun.instAccelGaugeCooldownTime && tun.instAccelGaugeLength > 0.f) {
      if (s.instantWallCollisionAnchorMs == 0) {
        s.instantWallPreSpeedKmh = s.cachedDisplaySpeedKmh;
      } else if (s.instantWallCooldownAnchorMs == 0 && s.nowMs >= s.instantWallCollisionAnchorMs + 500) {
        s.instantWallCollisionAnchorMs = 0;
        s.instantWallCooldownAnchorMs = s.nowMs;
        if ((s.instantWallPreSpeedKmh - s.cachedDisplaySpeedKmh) < tun.instAccelGaugeMinVelLoss) {
          s.instantWallCooldownAnchorMs = 0;
        } else {
          float rate = (tun.chargerEnabled && s.chargerActive)
            ? (tun.chargeInstAccelGaugeByWall + tun.chargeInstAccelGaugeByWallAdded)
            : tun.chargeInstAccelGaugeByWall;
          s.instantGauge = std::min(tun.instAccelGaugeLength, s.instantGauge + (rate * tun.instAccelGaugeLength));
        }
      }
    }

    // 4 x 2ms physics substeps
    uint32_t prevCrash = s.resultCrashCount;
    const float subSec = 2.0f * 0.001f;
    for (int sub = 0; sub < 4; ++sub) stepSubstep(s, subSec);

    // Expire charger
    if (s.chargerExpiryMs != 0 && s.chargerActive && tun.chargerEnabled && s.nowMs > s.chargerExpiryMs) {
      s.chargerActive = false; s.chargerExpiryMs = 0; s.chargerPendingUses = 0;
    }

    // Cache display speed (collision-gauges.ts)
    float spdSq = ((s.vel.x * s.vel.x) + (s.vel.z * s.vel.z)) + (s.vel.y * s.vel.y);
    s.cachedDisplaySpeedKmh = std::sqrt(spdSq) * 3.5999999046325684f;

    // Dual booster update
    updateDualBooster(s);

    // Settle wall collision gauge refund (frame-update.ts line 115)
    if (tun.wallCollGaugeCooldownTime) {
      if (s.wallCollisionAnchorMs == 0) {
        s.wallCollisionPreSpeedKmh = s.cachedDisplaySpeedKmh;
      } else if (s.resetRefillAnchorMs == 0 && s.nowMs >= s.wallCollisionAnchorMs + 500) {
        s.wallCollisionAnchorMs = 0;
        s.resetRefillAnchorMs = s.nowMs;
        float loss = s.wallCollisionPreSpeedKmh - s.cachedDisplaySpeedKmh;
        if (loss >= tun.wallCollGaugeMaxVelLoss) {
          s.resetRefillInitial = 1.01f; s.resetRefillRemaining = 1.01f;
        } else if (loss < tun.wallCollGaugeMinVelLoss) {
          s.resetRefillAnchorMs = 0;
        } else {
          float fr = (loss - tun.wallCollGaugeMinVelLoss) / (tun.wallCollGaugeMaxVelLoss - tun.wallCollGaugeMinVelLoss);
          s.resetRefillInitial = fr; s.resetRefillRemaining = fr;
        }
      }
    }

    // Animation update
    updateAnim(s, s.nowMs);

    // Mode inventory (nitro tank refill when committedGauge === driftMaxGauge)
    if (s.committedGauge == tun.driftMaxGauge) {
      clearWallGaugeRefund(s);
      s.committedGauge = s.committedGauge - tun.driftMaxGauge;
      if (s.speedSlots[0] == -1) s.speedSlots[0] = 6;
      else if (s.speedSlots[1] == -1) s.speedSlots[1] = 6;
    }

    // Crash classification (wr1636-runtime.mjs lines 610-627)
    float speedKmh = std::hypot(s.vel.x, s.vel.z) * 3.6f;
    if (s.resultCrashCount > prevCrash) {
      float drop = std::max(0.f, s.prevSpeedKmh - speedKmh);
#ifdef KARTWEB_PHYSICS_ONLY
      // True KartSim/kartweb.app physics: allow light guardrail brushes (like WR00's 4 brushes),
      // only reject heavy slams (drop >= 35 km/h) or low-speed stalls (<130 km/h after launch).
      if (speedKmh >= 130.f && drop < 35.f) s.chargerGrazes += 1;
      else s.hardCrashes += 1;
#else
      if (s.chargerActive && speedKmh >= 200.f && drop < 25.f) s.chargerGrazes += 1;
      else s.hardCrashes += 1;
#endif
    }
    s.prevSpeedKmh = speedKmh;

    updateProgress(s);
  }
};

} // namespace sim1636
