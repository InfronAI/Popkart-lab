#include <metal_stdlib>
using namespace metal;

// =========================================================================
// Bit-Exact Metal 4 GPU Port of KartSim stock-1636 (Light Knight Xun) on village_R01
// Runs on Apple Silicon 16-Core Metal GPU (2,048 FP32 ALUs, Unified Memory!).
// =========================================================================

struct Vec3 {
  float x, y, z;
};

struct Mat3 {
  Vec3 r[3];
};

struct Quat {
  float w, x, y, z;
};

struct Triangle {
  Vec3 a, b, c, normal;
  float minY, maxY;
};

struct RoutePt {
  float s;
  float x, y, z;
  float fx, fz;
};

struct TrackHeader {
  int32_t nTris;
  int32_t minCX, minCY, gridW, gridH;
  int32_t nRoute;
  float trackLength;
  float pad;
};

struct EdgeEvent {
  uint8_t action;
  uint8_t down;
};

// Exact byte-identical layout to sim1636::Tuning1636!
struct Tuning1636 {
  float mass;
  float forwardAccel;
  float backwardAccel;
  float startForwardAccelSpeed;
  int32_t startBoosterTimeSpeed;
  float driftEscapeForce;
  float dragFactor;
  float airFriction;
  float boostAccelFactor;
  float transAccelFactor;
  bool useTransformBooster;
  float driftBoostMulAccelFactor;
  float dualMulAccelFactor;
  float instAccelFactor;
  float instAccelGaugeLength;
  float instAccelGaugeMinUsable;
  float autoChargeLowSpeed;
  float chargeInstAccelGaugeByGrip;
  float chargeInstAccelGaugeByBoost;
  float chargeInstAccelGaugeByBoostAdded;
  uint32_t instAccelGaugeCooldownTime;
  float instAccelGaugeMinVelLoss;
  float instAccelGaugeMinVelBound;
  float chargeInstAccelGaugeByWall;
  float chargeInstAccelGaugeByWallAdded;
  uint32_t wallCollGaugeCooldownTime;
  float wallCollGaugeMaxVelLoss;
  float wallCollGaugeMinVelLoss;
  float wallCollGaugeMinVelBound;
  int32_t normalBoosterTime;
  int32_t teamBoosterTime;
  bool dualBoosterEnabled;
  float dualBoosterTickMin;
  float dualBoosterTickMax;
  float dualTransLowSpeed;
  int32_t driftBoostTick;
  float driftMaxGauge;
  float driftGaugeFactor;
  bool driftGaugeReset;
  float driftGaguePreservePercent;
  float chargeBoostBySpeed;
  float chargeBoostBySpeedAdded;
  float cornerDrawFactor;
  float driftSlipFactor;
  float driftTrigFactor;
  float driftTrigTime;
  float driftLeanFactor;
  float steerLeanFactor;
  float frontGripFactor;
  float rearGripFactor;
  float maxSteerDeg;
  float steerConstraint;
  float gripBrake;
  float slipBrake;
  float wheelPosition;
  uint32_t chargerSystemBoosterUseCount;
  float chargerSystemUseTime;
  float rawHeight;
  float rawHalfWidth;
  float rawHalfLength;
  float scaleX;
  float scaleY;
  float suspSpring;
  float suspPosDamp;
  float suspNegDamp;
  Vec3 gravity;
  float massGravityForce;
  float chargerDurationScale;
  bool chargerEnabled;
  bool isTransformAutoCharge;
  float animAutoChargeLowSpeed;
  uint32_t animTransformTime;
  bool animDualUse;
  int32_t animClipMax[7];
};

// Exact byte-identical layout to sim1636::KartState!
struct KartState {
  Vec3 pos, vel, angVel;
  Vec3 right, forward, up;

  float wheelComp[4];
  float wheelCompDelta[4];
  Vec3 wheelNormals[4];
  Vec3 wheelAvgNormal;
  bool wheelHit[4];
  bool grounded;

  bool leftHeld, rightHeld, rawDriftHeld, derivedDriftHeld, driftStartedThisHold;
  int8_t rawSteer;
  uint8_t forwardSource, reverseSource;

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

  int32_t animState;
  uint32_t animEnteredAt;
  uint32_t animDurOverride;
  int32_t prevAudioState;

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

  int32_t animInPhysState;
  int32_t animInDualMode;
  float animInSpdKmh;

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
// Vector & Orientation Math (exact float32 order)
// =========================================================================
inline float exp_exact_f32(float x) {
  // Exact float(std::exp(double(x))) to 0 ULP using Cody-Waite + Dekker fma TwoProd!
  if (x < -80.f) return 0.f;
  int32_t k = (int32_t)rint(x * 1.4426950408889634f);
  const float LN2_HI = 0.693115234375f;        // exact 13-bit
  const float LN2_MID = 3.19461849453e-5f;
  const float LN2_LO = 1.15838e-12f;
  float kf = (float)k;
  float r1 = x - kf * LN2_HI;
  float r2lo = -kf * LN2_MID;
  float r = r1 + r2lo;
  float dr = ((r1 - r) + r2lo) - kf * LN2_LO;
  // Exact r^2 = r2_hi + r2_lo via fma!
  float r2 = r * r;
  float r2_err = fma(r, r, -r2);
  // Exact 1/6 * r^3 + ...
  float p4 = (((((1.f / 40320.f) * r + (1.f / 5040.f)) * r + (1.f / 720.f)) * r + (1.f / 120.f)) * r + (1.f / 24.f)) * (r2 * r2);
  float c3_hi = 0.1666666716337204f; // float(1/6)
  float c3_lo = -4.9670537e-9f;      // 1/6 - float(1/6)
  float r3 = r2 * r;
  float r3_err = fma(r2, r, -r3) + r2_err * r;
  float t3 = c3_hi * r3;
  float t3_err = fma(c3_hi, r3, -t3) + c3_lo * r3 + c3_hi * r3_err;
  float halfR2 = 0.5f * r2;
  // Compensated sum of 1.0 + r + 0.5*r^2 + t3 + p4 + errors
  float s1 = 1.f + r;
  float e1 = (1.f - s1) + r;
  float s2 = s1 + halfR2;
  float e2 = (s1 - s2) + halfR2;
  float s3 = s2 + t3;
  float e3 = (s2 - s3) + t3;
  float err = e1 + e2 + e3 + 0.5f * r2_err + t3_err + p4 + dr * (1.f + r + halfR2);
  return ldexp(s3 + err, k);
}

inline float road_dot(Vec3 a, Vec3 b) { return ((a.x * b.x) + (a.z * b.z)) + (a.y * b.y); }
inline float std_dot(Vec3 a, Vec3 b) { return ((a.x * b.x) + (a.y * b.y)) + (a.z * b.z); }
inline float road_len(Vec3 a) { return sqrt(road_dot(a, a)); }
inline Vec3 v_scale(Vec3 a, float s) { return { a.x * s, a.y * s, a.z * s }; }
inline Vec3 v_add(Vec3 a, Vec3 b) { return { a.x + b.x, a.y + b.y, a.z + b.z }; }
inline Vec3 v_sub(Vec3 a, Vec3 b) { return { a.x - b.x, a.y - b.y, a.z - b.z }; }
inline Vec3 v_cross(Vec3 a, Vec3 b) {
  return { (a.y * b.z) - (a.z * b.y), (a.z * b.x) - (a.x * b.z), (a.x * b.y) - (a.y * b.x) };
}
inline Vec3 cross_road_space(Vec3 a, Vec3 b) {
  float lv = -a.z, rv = -b.z;
  float x = (lv * b.y) - (a.y * rv);
  float vert = (a.y * b.x) - (a.x * b.y);
  float y = (a.x * rv) - (lv * b.x);
  return { x, y, -vert };
}

inline Mat3 bodyBasisMatrix(thread const KartState& s) {
  Mat3 m;
  m.r[0] = { s.right.x, -s.forward.x, s.up.x };
  m.r[1] = { -s.right.z, s.forward.z, -s.up.z };
  m.r[2] = { s.right.y, -s.forward.y, s.up.y };
  return m;
}
inline void setBodyBasis(thread KartState& s, Mat3 m) {
  s.right = { m.r[0].x, m.r[2].x, -m.r[1].x };
  s.forward = { -m.r[0].y, -m.r[2].y, m.r[1].y };
  s.up = { m.r[0].z, m.r[2].z, -m.r[1].z };
}
inline Quat quatFromMatrix(Mat3 m) {
  Vec3 r0 = m.r[0], r1 = m.r[1], r2 = m.r[2];
  float trace = (r0.x + r1.y) + r2.z;
  if (trace > 0.f) {
    float root = sqrt(trace + 1.f);
    float rec = 0.5f / root;
    return { root * 0.5f, (r2.y - r1.z) * rec, (r0.z - r2.x) * rec, (r1.x - r0.y) * rec };
  }
  float diag[3] = { r0.x, r1.y, r2.z };
  int largest = 0;
  if (diag[1] > diag[largest]) largest = 1;
  if (diag[2] > diag[largest]) largest = 2;
  int next = (largest + 1) % 3;
  int last = (next + 1) % 3;
  float e[3][3] = { { r0.x, r0.y, r0.z }, { r1.x, r1.y, r1.z }, { r2.x, r2.y, r2.z } };
  float root = sqrt(((diag[largest] - diag[next]) - diag[last]) + 1.f);
  float rec = 0.5f / root;
  float im[3] = { 0.f, 0.f, 0.f };
  im[largest] = root * 0.5f;
  im[next] = (e[next][largest] + e[largest][next]) * rec;
  im[last] = (e[last][largest] + e[largest][last]) * rec;
  return { (e[last][next] - e[next][last]) * rec, im[0], im[1], im[2] };
}
inline Mat3 matrixFromQuat(Quat q) {
  float xx = q.x * q.x, yy = q.y * q.y, zz = q.z * q.z;
  float xy = q.x * q.y, xz = q.x * q.z, yz = q.y * q.z;
  float wx = q.w * q.x, wy = q.w * q.y, wz = q.w * q.z;
  Mat3 m;
  m.r[0] = { 1.f - (2.f * (yy + zz)), 2.f * (xy - wz), 2.f * (xz + wy) };
  m.r[1] = { 2.f * (xy + wz), 1.f - (2.f * (xx + zz)), 2.f * (yz - wx) };
  m.r[2] = { 2.f * (xz - wy), 2.f * (yz + wx), 1.f - (2.f * (xx + yy)) };
  return m;
}
inline Mat3 integrateOrientation(Mat3 m, Vec3 av, float sec) {
  Quat q = quatFromMatrix(m);
  float dw = - (q.x * av.x) - (q.y * av.y) - (q.z * av.z);
  float dx = (q.w * av.x) + (q.y * av.z) - (q.z * av.y);
  float dy = (q.w * av.y) + (q.z * av.x) - (q.x * av.z);
  float dz = (q.w * av.z) + (q.x * av.y) - (q.y * av.x);
  float hs = sec * 0.5f;
  Quat nq = { q.w + (dw * hs), q.x + (dx * hs), q.y + (dy * hs), q.z + (dz * hs) };
  float len = sqrt((((nq.w * nq.w) + (nq.x * nq.x)) + (nq.y * nq.y)) + (nq.z * nq.z));
  return matrixFromQuat({ nq.w / len, nq.x / len, nq.y / len, nq.z / len });
}

// =========================================================================
// Collision Queries (Möller-Trumbore Ray + p3553 SAT OBB)
// =========================================================================
inline int32_t cellCoord(float v) { return (int32_t)trunc(v * 0.25f); }

inline bool rayTriangle(device const Triangle& tr, Vec3 origin, Vec3 mv, thread float& outFrac) {
  const float EPS = 0.0001f;
  Vec3 ab = { tr.b.x - tr.a.x, tr.b.y - tr.a.y, tr.b.z - tr.a.z };
  Vec3 ac = { tr.c.x - tr.a.x, tr.c.y - tr.a.y, tr.c.z - tr.a.z };
  Vec3 perp = { (mv.y * ac.z) - (mv.z * ac.y), (mv.z * ac.x) - (mv.x * ac.z), (mv.x * ac.y) - (mv.y * ac.x) };
  float det = ((ab.x * perp.x) + (ab.y * perp.y)) + (ab.z * perp.z);
  if (det > -EPS && det < EPS) return false;
  float invDet = 1.0f / det;
  Vec3 off = { origin.x - tr.a.x, origin.y - tr.a.y, origin.z - tr.a.z };
  float u = (((off.x * perp.x) + (off.y * perp.y)) + (off.z * perp.z)) * invDet;
  if (u < 0.f || u > 1.f) return false;
  Vec3 cr = { (off.y * ab.z) - (off.z * ab.y), (off.z * ab.x) - (off.x * ab.z), (off.x * ab.y) - (off.y * ab.x) };
  float v = (((mv.x * cr.x) + (mv.y * cr.y)) + (mv.z * cr.z)) * invDet;
  if (v < 0.f || (u + v) > 1.f) return false;
  float frac = (((ac.x * cr.x) + (ac.y * cr.y)) + (ac.z * cr.z)) * invDet;
  if (frac >= 0.f && frac <= 1.f) { outFrac = frac; return true; }
  return false;
}

inline bool rayQuery(
    constant TrackHeader& th, device const Triangle* tris,
    device const int32_t* cellOff, device const int32_t* cellCnt, device const int32_t* flatTris,
    Vec3 origin, Vec3 mv, bool includeWalls, thread Vec3& hitPt, thread Vec3& hitNormal) {
  float endX = origin.x + mv.x, endZ = origin.z + mv.z;
  int32_t x0 = max(cellCoord(min(origin.x, endX)), th.minCX);
  int32_t x1 = min(cellCoord(max(origin.x, endX)), th.minCX + th.gridW - 1);
  int32_t y0 = max(cellCoord(-max(origin.z, endZ)), th.minCY);
  int32_t y1 = min(cellCoord(-min(origin.z, endZ)), th.minCY + th.gridH - 1);

  float bestFrac = HUGE_VALF;
  int32_t bestIdx = -1;
  int32_t seen[64];
  int nSeen = 0;

  for (int32_t cy = y0; cy <= y1; ++cy) {
    int32_t row = (cy - th.minCY) * th.gridW;
    for (int32_t cx = x0; cx <= x1; ++cx) {
      int32_t gi = row + (cx - th.minCX);
      int32_t cnt = cellCnt[gi];
      if (cnt == 0) continue;
      int32_t off = cellOff[gi];
      for (int32_t i = 0; i < cnt; ++i) {
        int32_t tid = flatTris[off + i];
        bool dup = false;
        for (int k = 0; k < nSeen; ++k) if (seen[k] == tid) { dup = true; break; }
        if (dup) continue;
        if (nSeen < 64) seen[nSeen++] = tid;
        device const Triangle& tr = tris[tid];
        if (!includeWalls && fabs(tr.normal.y) < 0.6499999761581421f) continue;
        float frac;
        if (rayTriangle(tr, origin, mv, frac) && frac <= bestFrac) { bestFrac = frac; bestIdx = tid; }
      }
    }
  }
  if (bestIdx < 0) return false;
  hitPt = { origin.x + mv.x * bestFrac, origin.y + mv.y * bestFrac, origin.z + mv.z * bestFrac };
  hitNormal = tris[bestIdx].normal;
  return true;
}

inline float projVert(float x, float z, float y, Vec3 axis, bool flipSecond) {
  float ax = flipSecond ? -axis.x : axis.x;
  float az = flipSecond ? axis.z : -axis.z;
  float ay = flipSecond ? -axis.y : axis.y;
  return ((ax * x) + (az * z)) + (ay * y);
}
inline bool intervalsSep(float minA, float maxA, float lim) {
  float lo = maxA > minA ? minA : maxA, hi = maxA > minA ? maxA : minA;
  return lo > lim || -lim > hi;
}
inline bool edgeX(float ey, float ez, float ay, float az, float by, float bz, float hy, float hz) {
  return intervalsSep((ez * ay) - (ey * az), (ez * by) - (ey * bz), (fabs(ez) * hy) + (fabs(ey) * hz));
}
inline bool edgeY(float ex, float ez, float ax, float az, float bx, float bz, float hx, float hz) {
  return intervalsSep((-ez * ax) + (ex * az), (-ez * bx) + (ex * bz), (fabs(ez) * hx) + (fabs(ex) * hz));
}
inline bool edgeZ(float ex, float ey, float ax, float ay, float bx, float by, float hx, float hy) {
  return intervalsSep((ey * ax) - (ex * ay), (ey * bx) - (ex * by), (fabs(ey) * hx) + (fabs(ex) * hy));
}
inline float dot3(float x, float y, float z, float ox, float oy, float oz) {
  return ((x * ox) + (y * oy)) + (z * oz);
}
inline bool triIntersectsObb(device const Triangle& tr, Vec3 center, thread const Vec3 axes[3], thread const float he[3]) {
  Vec3 vs[3] = { tr.a, tr.b, tr.c };
  float p[9];
  for (int i = 0; i < 3; ++i) {
    float x = vs[i].x - center.x, z = (-vs[i].z) - (-center.z), y = vs[i].y - center.y;
    p[i*3+0] = projVert(x, z, y, axes[0], false);
    p[i*3+1] = projVert(x, z, y, axes[1], true);
    p[i*3+2] = projVert(x, z, y, axes[2], false);
  }
  float ax=p[0], ay=p[1], az=p[2], bx=p[3], by=p[4], bz=p[5], cx=p[6], cy=p[7], cz=p[8];
  float hx=he[0], hy=he[1], hz=he[2];
  float abx=bx-ax, aby=by-ay, abz=bz-az, bcx=cx-bx, bcy=cy-by, bcz=cz-bz, cax=ax-cx, cay=ay-cy, caz=az-cz;
  if (edgeX(aby,abz,ay,az,cy,cz,hy,hz) || edgeY(abx,abz,ax,az,cx,cz,hx,hz) || edgeZ(abx,aby,bx,by,cx,cy,hx,hy) ||
      edgeX(bcy,bcz,ay,az,cy,cz,hy,hz) || edgeY(bcx,bcz,ax,az,cx,cz,hx,hz) || edgeZ(bcx,bcy,ax,ay,bx,by,hx,hy) ||
      edgeX(cay,caz,ay,az,by,bz,hy,hz) || edgeY(cax,caz,ax,az,bx,bz,hx,hz) || edgeZ(cax,cay,bx,by,cx,cy,hx,hy) ||
      min(ax,min(bx,cx)) > hx || -hx > max(ax,max(bx,cx)) ||
      min(ay,min(by,cy)) > hy || -hy > max(ay,max(by,cy)) ||
      min(az,min(bz,cz)) > hz || -hz > max(az,max(bz,cz))) return false;
  float nx = (aby*bcz)-(abz*bcy), ny = (abz*bcx)-(abx*bcz), nz = (abx*bcy)-(aby*bcx);
  float planeOff = -dot3(nx, ny, nz, ax, ay, az);
  float nearX = nx > 0.f ? -hx : hx, nearY = ny > 0.f ? -hy : hy, nearZ = nz > 0.f ? -hz : hz;
  if ((dot3(nx, ny, nz, nearX, nearY, nearZ) + planeOff) > 0.f) return false;
  return (dot3(nx, ny, nz, -nearX, -nearY, -nearZ) + planeOff) >= 0.f;
}

inline int queryObb(
    constant TrackHeader& th, device const Triangle* tris,
    device const int32_t* cellOff, device const int32_t* cellCnt, device const int32_t* flatTris,
    Vec3 center, thread const Vec3 axes[3], thread const float he[3], thread Vec3* outNormals, int maxHits) {
  float hx=he[0], hy=he[1], hz=he[2];
  float cx=center.x, cy=-center.z, cz=center.y;
  float xX=axes[0].x, xY=-axes[1].x, xZ=axes[2].x;
  float yX=-axes[0].z, yY=axes[1].z, yZ=-axes[2].z;
  float zX=axes[0].y, zY=-axes[1].y, zZ=axes[2].y;
  float b0=HUGE_VALF, b1=HUGE_VALF, b2=HUGE_VALF, b3=-HUGE_VALF, b4=-HUGE_VALF, b5=-HUGE_VALF;
  for (int c = 0; c < 8; ++c) {
    float x = (c & 4) ? hx : -hx, y = (c & 2) ? hy : -hy, z = (c & 1) ? hz : -hz;
    float wx = (((xX*x)+(xY*y))+(xZ*z))+cx;
    float wy = (((yX*x)+(yY*y))+(yZ*z))+cy;
    float wz = (((zX*x)+(zY*y))+(zZ*z))+cz;
    b0 = min(b0, wx); b1 = min(b1, wy); b2 = min(b2, wz);
    b3 = max(b3, wx); b4 = max(b4, wy); b5 = max(b5, wz);
  }
  int32_t x0 = max(cellCoord(b0), th.minCX), x1 = min(cellCoord(b3), th.minCX + th.gridW - 1);
  int32_t y0 = max(cellCoord(b1), th.minCY), y1 = min(cellCoord(b4), th.minCY + th.gridH - 1);
  int32_t cands[64];
  int nCands = 0;
  for (int32_t cyi = y0; cyi <= y1; ++cyi) {
    int32_t row = (cyi - th.minCY) * th.gridW;
    for (int32_t cxi = x0; cxi <= x1; ++cxi) {
      int32_t gi = row + (cxi - th.minCX);
      int32_t cnt = cellCnt[gi];
      if (cnt == 0) continue;
      int32_t off = cellOff[gi];
      for (int32_t i = 0; i < cnt; ++i) {
        int32_t tid = flatTris[off + i];
        bool dup = false;
        for (int k = 0; k < nCands; ++k) if (cands[k] == tid) { dup = true; break; }
        if (dup) continue;
        device const Triangle& tr = tris[tid];
        if (tr.maxY < b2 || b5 < tr.minY) continue;
        if (nCands < 64) cands[nCands++] = tid;
      }
    }
  }
  int hits = 0;
  for (int i = 0; i < nCands && hits < maxHits; ++i) {
    device const Triangle& tr = tris[cands[i]];
    if (triIntersectsObb(tr, center, axes, he)) outNormals[hits++] = tr.normal;
  }
  return hits;
}

// =========================================================================
// Driving State Machine & 2ms Substep Pipeline
// =========================================================================
inline void commitDriftCharge(thread KartState& s, constant Tuning1636& tun) {
  float charge = s.committedGauge + s.pendingGauge;
  s.committedGauge = charge < tun.driftMaxGauge ? charge : tun.driftMaxGauge;
  s.driftGaugeWindow = false; s.driftGaugeElapsed = 0.f; s.pendingGauge = 0.f;
}
inline void clearWallGaugeRefund(thread KartState& s) { s.resetRefillInitial = 0.f; s.resetRefillRemaining = 0.f; }
inline void activateChargerIfReady(thread KartState& s, constant Tuning1636& tun) {
  uint32_t upc = tun.chargerSystemBoosterUseCount;
  if (!tun.chargerEnabled || upc == 0 || s.chargerBoosterUses == 0
      || (s.chargerBoosterUses / upc) <= s.chargerActivations
      || s.chargerExpiryMs > s.nowMs || s.chargerActive || s.chargerPendingUses != upc) return;
  s.chargerActive = true; s.chargerActivations += 1; s.chargerPendingUses = 0;
  int32_t dur = (int32_t)max(1.f, tun.chargerSystemUseTime * tun.chargerDurationScale);
  s.chargerExpiryMs = s.nowMs + (uint32_t)dur;
}
inline int32_t classifyDualReady(thread const KartState& s, constant Tuning1636& tun, int32_t elapsed, int32_t mn, int32_t mx) {
  if (elapsed > mx + 50) return 3;
  if (elapsed < mn) return 2;
  if (tun.dualTransLowSpeed > s.cachedDisplaySpeedKmh) return 4;
  if (s.dualBoosterState == 6) return 6;
  return 8;
}
inline bool refreshDualReady(thread KartState& s, constant Tuning1636& tun, thread int32_t& outRem) {
  if (!tun.dualBoosterEnabled) { s.dualReadyRemainingMs = 0; return false; }
  if (s.dualActiveSpeedLocked && s.physicsState == 3) { s.dualBoosterState = 4; s.dualBoosterMode = 0; s.dualReadyRemainingMs = 0; return false; }
  if (s.physicsState != 3) { s.dualReadyRemainingMs = 0; s.dualBoosterState = (s.physicsState == 0 ? 0 : 1); if (s.dualBoosterMode == 1) s.dualBoosterMode = 0; return false; }
  int32_t dur = tun.normalBoosterTime, elapsed = dur - s.stateRemainingMs;
  float tick = (float)dur / 100.f;
  int32_t mn = (int32_t)(tick * tun.dualBoosterTickMin), mx = (int32_t)(tick * tun.dualBoosterTickMax);
  s.dualBoosterState = classifyDualReady(s, tun, elapsed, mn, mx);
  if (s.dualBoosterState < 6) { s.dualReadyRemainingMs = 0; if (s.dualBoosterMode == 1) s.dualBoosterMode = 0; return false; }
  s.dualBoosterMode = 1; outRem = mx - elapsed; s.dualReadyRemainingMs = max(0, outRem);
  return true;
}
inline void updateDualBooster(thread KartState& s, constant Tuning1636& tun) {
  s.animInPhysState = s.physicsState; s.animInDualMode = s.dualBoosterMode; s.animInSpdKmh = s.cachedDisplaySpeedKmh;
  if (s.physicsState == 10) {
    if (tun.dualTransLowSpeed > s.cachedDisplaySpeedKmh) {
      s.physicsState = 3; s.dualBoosterState = 4; s.dualBoosterMode = 0; s.dualReadyRemainingMs = 0; s.dualActiveSpeedLocked = true; return;
    }
    s.dualBoosterMode = 3; s.dualReadyRemainingMs = 0; return;
  }
  int32_t rem = 0;
  if (refreshDualReady(s, tun, rem) && s.dualBoosterState == 6 && rem <= 0) {
    s.physicsState = 10; s.dualBoosterState = 5; s.dualBoosterMode = 3; s.dualReadyRemainingMs = 0;
  }
}
inline void startNormalBooster(thread KartState& s, constant Tuning1636& tun) {
  if ((s.physicsState != 0 && s.physicsState != 18) || s.forwardSource == 0 || s.speedSlots[0] != 6) return;
  s.speedSlots[0] = s.speedSlots[1]; s.speedSlots[1] = -1;
  s.physicsState = 3; s.dualActiveSpeedLocked = false; s.stateRemainingMs = tun.normalBoosterTime;
  s.resultBoosterCount += 1; s.chargerBoosterUses += 1;
  if (tun.chargerEnabled && !s.chargerActive) s.chargerPendingUses += 1;
  activateChargerIfReady(s, tun);
}
inline void armDualBooster(thread KartState& s, constant Tuning1636& tun) {
  if (s.physicsState != 3) return;
  int32_t rem = 0;
  if (refreshDualReady(s, tun, rem)) s.dualBoosterState = 6;
}
inline void startDriftInstantBoost(thread KartState& s, constant Tuning1636& tun) {
  s.driftLifecycleB50 = 0.f;
  s.driftLifecycleB44 = tun.driftBoostTick ? ((float)tun.driftBoostTick / 1000.f) : 0.5f;
  s.physicsState = 2; s.stateRemainingMs = 0;
}
inline void handleDriftChord(thread KartState& s, bool pressed) {
  if (pressed) {
    if (!s.rawDriftHeld || s.rawSteer == 0 || s.driftStartedThisHold) return;
    s.driftStartedThisHold = true; s.derivedDriftHeld = true;
    if (s.driftDecay <= 0.f) {
      s.activeDrift = true; s.triggerPhase = true; s.driftTailLatch = s.localForwardSpeed > 0.f;
      if (!s.contactWorking) s.delayedDriftRequest = true;
    }
    return;
  }
  s.derivedDriftHeld = s.rawDriftHeld; s.activeDrift = false; s.delayedDriftRequest = false;
}
inline void dispatchEdge(thread KartState& s, constant Tuning1636& tun, uint8_t action, bool down) {
  switch (action) {
    case 0: if (down) { s.rawSteer = 1; s.leftHeld = true; } else { s.leftHeld = false; s.rawSteer = s.rightHeld ? -1 : 0; } handleDriftChord(s, down); return;
    case 1: if (down) { s.rawSteer = -1; s.rightHeld = true; } else { s.rightHeld = false; s.rawSteer = s.leftHeld ? 1 : 0; } handleDriftChord(s, down); return;
    case 2:
      s.forwardSource = down ? 1 : 0;
      if (down) { s.forwardOneShot = true; if (s.driftLifecycleB50 > 0.f) startDriftInstantBoost(s, tun); }
      else { if (s.physicsState < 13 || s.physicsState > 16) { s.physicsState = 0; s.stateRemainingMs = 0; } }
      if (s.nowMs >= 7000 && s.nowMs <= 7100 && s.physicsState == 0) { s.physicsState = 1; s.stateRemainingMs = tun.startBoosterTimeSpeed; }
      return;
    case 3: s.reverseSource = down ? 1 : 0; return;
    case 4: s.rawDriftHeld = down; if (!down) s.driftStartedThisHold = false; handleDriftChord(s, down); return;
    case 5: if (down) { startNormalBooster(s, tun); armDualBooster(s, tun); } return;
    case 8: if (down && tun.instAccelGaugeLength > 0.f && s.instantGauge >= tun.instAccelGaugeMinUsable) s.instantAccelerationActive = true; return;
    default: return;
  }
}
inline void animEnter(thread KartState& s, constant Tuning1636& tun, int32_t st, uint32_t t, uint32_t durOv) {
  if (st < 0 || st >= 7 || tun.animClipMax[st] < 0) return;
  s.animState = st; s.animEnteredAt = t; s.animDurOverride = durOv;
}
inline void updateAnim(thread KartState& s, constant Tuning1636& tun, uint32_t t) {
  int32_t ps = s.animInPhysState, dm = s.animInDualMode;
  float spd = s.animInSpdKmh;
  bool charging = (tun.isTransformAutoCharge && spd > tun.animAutoChargeLowSpeed) || (ps > 2 && ps < 12);
  if (dm == 1 || dm == 2) { if (charging && s.animState == 2) animEnter(s, tun, 4, t, tun.animTransformTime); }
  else if (ps != 10 && (s.animState == 4 || s.animState == 5)) animEnter(s, tun, 6, t, 0);
  if (charging && (s.animState == 0 || s.animState == 3)) animEnter(s, tun, 1, t, tun.animTransformTime);
  else if (!charging && (s.animState == 1 || s.animState == 2)) animEnter(s, tun, 3, t, 0);
  if (s.animState >= 0 && s.animState < 7 && tun.animClipMax[s.animState] >= 0) {
    if (s.animEnteredAt == 0) s.animEnteredAt = t;
    uint32_t el = t >= s.animEnteredAt ? (t - s.animEnteredAt) : 0;
    uint32_t lim = s.animDurOverride > 0 ? s.animDurOverride : (uint32_t)tun.animClipMax[s.animState];
    if (el >= lim) {
      int32_t nxt = (s.animState == 1 || s.animState == 6) ? 2 : (s.animState == 3 ? 0 : (s.animState == 4 ? 5 : -1));
      if (nxt >= 0 && tun.animClipMax[nxt] >= 0) animEnter(s, tun, nxt, t, 0);
    }
  }
  int32_t curPs = s.physicsState;
  if (curPs != s.prevAudioState && curPs == 10 && s.dualBoosterMode == 3 && tun.animDualUse) {
    if (s.animState < 4) animEnter(s, tun, 4, 0, 1);
  }
  s.prevAudioState = curPs;
}

inline void stepSubstep(
    thread KartState& s, constant Tuning1636& tun, constant TrackHeader& th,
    device const Triangle* tris, device const int32_t* cellOff, device const int32_t* cellCnt, device const int32_t* flatTris,
    float sec) {
  if (s.stateRemainingMs <= 0) { if (s.physicsState != 0 && s.physicsState != 2) s.physicsState = 0; }
  else { s.stateRemainingMs = max(0, s.stateRemainingMs - 2); if (s.stateRemainingMs == 0) s.physicsState = 0; }
  if (s.driftLifecycleB50 > 0.f) { float rem = s.driftLifecycleB50 - sec; s.driftLifecycleB50 = rem > 0.f ? rem : 0.f; }
  if (s.driftLifecycleB44 > 0.f || s.physicsState == 2) {
    s.driftLifecycleB44 = s.driftLifecycleB44 - sec;
    if (s.driftLifecycleB44 <= 0.f) { s.driftLifecycleB44 = 0.f; if (s.physicsState == 2) s.physicsState = 0; }
  }

  Vec3 force = { 0.f, 0.f, 0.f }, torque = { 0.f, 0.f, 0.f };
  s.localForwardSpeed = road_dot(s.vel, s.forward);
  s.localRightSpeed = road_dot(s.vel, s.right);
  s.localUpSpeed = road_dot(s.vel, s.up);
  s.bodySpeed = sqrt(road_dot(s.vel, s.vel));

  float oldComp[4] = { s.wheelComp[0], s.wheelComp[1], s.wheelComp[2], s.wheelComp[3] };
  s.contactWorking = false; s.grounded = false; s.wheelAvgNormal = { 0.f, 0.f, 0.f };
  int contacts = 0;
  const float wheelH = 0.5f;
  Vec3 side = v_scale(v_scale(s.right, tun.rawHalfWidth), tun.wheelPosition);
  Vec3 fwdW = v_scale(v_scale(s.forward, tun.rawHalfLength), tun.wheelPosition);
  const float wcX[4] = { 1.f, -1.f, 1.f, -1.f };
  const float wcZ[4] = { 1.f, 1.f, -1.f, -1.f };
  Vec3 upLift = v_scale(s.up, wheelH), rayDir = v_scale(s.up, -1.f);

  for (int w = 0; w < 4; ++w) {
    Vec3 orig = v_add(v_add({ s.pos.x + upLift.x, s.pos.y + upLift.y, s.pos.z + upLift.z }, v_scale(side, wcX[w])), v_scale(fwdW, wcZ[w]));
    Vec3 hPt, hNorm;
    if (!rayQuery(th, tris, cellOff, cellCnt, flatTris, orig, rayDir, false, hPt, hNorm)) {
      s.wheelHit[w] = false; s.wheelComp[w] = 0.f; s.wheelCompDelta[w] = 0.f; s.wheelNormals[w] = { 0.f, 0.f, 0.f };
      continue;
    }
    s.wheelHit[w] = true; s.grounded = true; s.contactWorking = true; contacts++;
    s.wheelNormals[w] = hNorm; s.wheelAvgNormal = v_add(s.wheelAvgNormal, hNorm);
    float pen = road_dot(hPt, s.up) - (road_dot(s.pos, s.up) - wheelH);
    float comp = min(1.f, max(0.f, pen));
    s.wheelComp[w] = comp; s.wheelCompDelta[w] = comp - oldComp[w];
  }
  if (contacts > 0) { float cf = (float)contacts; s.wheelAvgNormal = { s.wheelAvgNormal.x / cf, s.wheelAvgNormal.y / cf, s.wheelAvgNormal.z / cf }; }
  if (contacts > 2) s.freeOrientationLatch = false;

  if (s.grounded) {
    Vec3 wf = { force.x, -force.z, force.y }, wt = { torque.x, -torque.z, torque.y }, wUp = { s.up.x, -s.up.z, s.up.y };
    for (int w = 0; w < 4; ++w) {
      float sf = 0.f;
      if (s.wheelHit[w]) { float cd = s.wheelCompDelta[w]; sf = (tun.suspSpring * s.wheelComp[w]) + ((cd / sec) * (cd > 0.f ? tun.suspPosDamp : tun.suspNegDamp)); }
      float vf = sf > 0.f ? std_dot({ s.wheelNormals[w].x, -s.wheelNormals[w].z, s.wheelNormals[w].y }, wUp) * sf : 0.f;
      wf = v_add(wf, v_scale(wUp, vf));
      Vec3 tc = v_cross({ tun.rawHalfWidth * wcX[w], (-tun.rawHalfLength) * wcZ[w], 0.f }, { 0.f, 0.f, vf });
      const float lev = 0.10000000149011612f;
      wt = v_add(wt, { tc.x * lev, tc.y * lev, tc.z * lev });
    }
    wf = v_add(wf, v_scale({ tun.gravity.x, -tun.gravity.z, tun.gravity.y }, tun.mass));
    force = { wf.x, wf.z, -wf.y }; torque = { wt.x, wt.z, -wt.y };

    Vec3 fwdAxis = cross_road_space(s.right, s.wheelAvgNormal);
    if (s.forwardSource > 0) {
      float df = s.physicsState == 1 ? tun.startForwardAccelSpeed : tun.forwardAccel;
      float bf = 1.f;
      if (s.physicsState >= 1 && s.physicsState <= 11) {
        bool transAnim = s.physicsState != 2 && (s.animState == 2 || s.animState == 4 || s.animState == 5 || s.animState == 6);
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
      force = v_add(force, v_scale(v_scale(fwdAxis, df), bf));
      if (s.localForwardSpeed < 0.f) {
        float recSpd = (s.activeDrift || s.oneSubstepDrift) ? s.bodySpeed : min(5.f, s.bodySpeed);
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
          if (s.reverseAccumulator > 0.2f) { force = v_add(force, v_scale(fwdAxis, -tun.backwardAccel)); braking = false; }
          if (braking && s.reverseAccumulator <= 0.2f && fabs(s.localRightSpeed) < 0.2f) { s.vel = { 0.f, 0.f, 0.f }; braking = false; }
        }
      } else if (s.localForwardSpeed >= -0.5f && s.localForwardSpeed <= 0.5f) s.reverseAccumulator = s.reverseAccumulator + sec;
      if (braking) {
        float vlen = road_len(s.vel);
        Vec3 td = vlen > 0.f ? Vec3{ s.vel.x / vlen, s.vel.y / vlen, s.vel.z / vlen } : Vec3{ 1.f, 1.f, 1.f };
        td = v_sub(td, v_scale(s.up, road_dot(td, s.up)));
        force = v_sub(force, v_scale(td, road_dot(td, fwdAxis) > 0.800000011920929f ? tun.gripBrake : tun.slipBrake));
      }
    }

    if (s.delayedDriftRequest) {
      s.delayedDriftRequest = false;
      if (s.driftDecay <= 0.f) { s.activeDrift = true; s.triggerPhase = true; s.driftTailLatch = s.localForwardSpeed > 0.f; }
    }

    const float PI32 = 3.141592025756836f, HALF_WB = 0.5f;
    float fwdSpd = s.localForwardSpeed, latSpd = s.localRightSpeed;
    float gndSpd = sqrt((fwdSpd * fwdSpd) + (latSpd * latSpd));
    float dir = fwdSpd > 0.f ? 1.f : -1.f;
    float steer = (float)s.rawSteer;
    float maxSteerRad = (PI32 * tun.maxSteerDeg) / 180.f;
    float stAng = steer * maxSteerRad;
    float spdCon = fabs(fwdSpd / tun.steerConstraint);
    stAng = exp_exact_f32(-spdCon) * stAng;
    if (s.forwardSource != 0 && (s.steeringEnvelope * stAng) > 0.f && fabs(s.steeringEnvelope) < fabs(stAng)) stAng = s.steeringEnvelope;
    else s.steeringEnvelope = stAng;
    s.steeringAngle = stAng;

    float fGrip = 0.f, rGrip = 0.f, leanT = 0.f;
    bool ordTurn = false, firstDrift = s.oneSubstepDrift, driftingAtEntry = s.activeDrift || firstDrift;
    s.oneSubstepDrift = false;
    float gForce = tun.massGravityForce;

    if (gndSpd > 5.f) {
      float fYaw = (s.angVel.y * HALF_WB) / gndSpd, rYaw = fYaw, latRatio = latSpd / gndSpd;
      if (!s.activeDrift && !s.triggerPhase && fabs(latSpd) > (fabs(fwdSpd) * 1.2f) && gndSpd > 15.f) s.oneSubstepDrift = true;
      if (s.triggerPhase) {
        fGrip = 0.f;
        rGrip = (((-gForce * tun.frontGripFactor) * (steer * maxSteerRad)) * tun.driftTrigFactor);
        if (s.triggerTimer > 0.f) {
          s.triggerTimer = s.triggerTimer - sec;
          if (!(s.triggerTimer > 0.f)) {
            s.triggerTimer = 0.f; s.triggerPhase = false;
            if (!s.driftGaugeWindow) { s.driftGaugeWindow = true; s.driftGaugeElapsed = 0.f; s.pendingGauge = 0.f; }
          }
        } else { s.triggerTimer = tun.driftTrigTime; s.driftDecay = s.triggerTimer * 2.f; }
      } else if (s.activeDrift || s.driftDecay > 0.f || s.oneSubstepDrift) {
        float effSt = s.activeDrift ? (steer * maxSteerRad) : stAng;
        fGrip = ((gForce * tun.frontGripFactor) * (((effSt * dir) - latRatio) - fYaw)) * tun.driftSlipFactor;
        rGrip = ((gForce * tun.rearGripFactor) * ((-latRatio) + rYaw)) * tun.driftSlipFactor;
        leanT = (-(fGrip + rGrip)) * tun.driftLeanFactor;
        if (!(s.bodySpeed > 10.f)) leanT = leanT * 0.5f;
        float dec = s.driftDecay - sec; s.driftDecay = dec > 0.f ? dec : 0.f;
      } else {
        ordTurn = true;
        fGrip = (gForce * tun.frontGripFactor) * (((stAng * dir) - latRatio) - fYaw);
        rGrip = (gForce * tun.rearGripFactor) * ((-latRatio) + rYaw);
        leanT = (-(fGrip + rGrip)) * tun.steerLeanFactor;
        if (s.driftGaugeWindow) commitDriftCharge(s, tun);
      }
    } else {
      s.activeDrift = false; s.triggerTimer = 0.f; s.driftDecay = 0.f; s.triggerPhase = false; s.driftTailLatch = false;
      if (s.driftGaugeWindow) commitDriftCharge(s, tun);
      float fYaw = (s.angVel.y * HALF_WB) / 5.f, latRatio = latSpd / 5.f, nsAng = gndSpd < 0.5f ? 0.f : (stAng * dir);
      fGrip = (gForce * tun.frontGripFactor) * ((nsAng - latRatio) - fYaw);
      rGrip = (gForce * tun.rearGripFactor) * ((-latRatio) + fYaw);
    }
    float totGrip = fGrip + rGrip, yawT = (HALF_WB * fGrip) - (HALF_WB * rGrip);
    float cDrag = ordTurn ? ((-fabs(totGrip)) * tun.cornerDrawFactor) : 0.f;
    force.x = force.x + ((s.right.x * totGrip) + ((-s.forward.x) * cDrag));
    force.y = force.y + ((s.right.y * totGrip) + ((-s.forward.y) * cDrag));
    force.z = force.z + ((s.right.z * totGrip) + ((-s.forward.z) * cDrag));
    torque.y = torque.y + yawT; torque.z = torque.z - leanT;
    if (s.driftTailLatch && driftingAtEntry && !s.activeDrift && !s.oneSubstepDrift && s.driftLifecycleB50 == 0.f) {
      s.driftTailLatch = fwdSpd > 0.f; s.driftLifecycleB50 = 0.5f;
    }
  } else {
    force.x += tun.gravity.x * tun.mass; force.y += tun.gravity.y * tun.mass; force.z += tun.gravity.z * tun.mass;
    torque = v_sub(torque, v_scale(s.angVel, 30.f));
    if (s.freeOrientationLatch) {
      if (s.up.y < 0.5f) torque.z -= (1.f - s.up.y) * (s.right.y > 0.f ? 90.f : -90.f);
      if (s.forward.y > 0.5f) torque.x += (s.forward.y + 1.f) * 90.f;
      else if (s.forward.y < -0.5f) torque.x -= (1.f - s.forward.y) * 90.f;
    }
    s.activeDrift = false; s.oneSubstepDrift = false; s.triggerPhase = false; s.steeringEnvelope = 0.f;
  }

  s.tachometerIncGauge = (tun.chargeBoostBySpeed != 0.f) && s.contactWorking && s.physicsState == 0 && !s.driftGaugeWindow && (s.cachedDisplaySpeedKmh >= tun.autoChargeLowSpeed);
  Vec3 linDrag = v_scale(s.vel, -tun.airFriction), angDrag = v_scale(s.angVel, -tun.airFriction);
  if (s.grounded) { float vl = road_len(s.vel); linDrag = v_sub(linDrag, v_scale(v_scale(s.vel, vl), tun.dragFactor)); }
  force = v_add(force, linDrag); torque = v_add(torque, angDrag);

  s.vel.x += (force.x / tun.mass) * sec; s.vel.y += (force.y / tun.mass) * sec; s.vel.z += (force.z / tun.mass) * sec;
  float invI = 12.f / tun.mass;
  Vec3 ac = v_sub(torque, v_cross(s.angVel, { invI * s.angVel.x, invI * s.angVel.y, invI * s.angVel.z }));
  s.angVel.x += (invI * ac.x) * sec; s.angVel.y += (invI * ac.y) * sec; s.angVel.z += (invI * ac.z) * sec;

  if (tun.instAccelGaugeLength > 0.f) {
    if (s.instantAccelerationActive) {
      s.instantGauge = max(0.f, s.instantGauge - (1000.f * sec));
      if (!(s.instantGauge > 0.f)) s.instantAccelerationActive = false;
    } else if (s.cachedDisplaySpeedKmh >= tun.autoChargeLowSpeed) {
      float rate = s.physicsState == 0 ? tun.chargeInstAccelGaugeByGrip : tun.chargeInstAccelGaugeByBoost;
      if (s.physicsState != 0 && tun.chargerEnabled && s.chargerActive) rate += tun.chargeInstAccelGaugeByBoostAdded;
      s.instantGauge = min(tun.instAccelGaugeLength, s.instantGauge + (rate * sec) * tun.instAccelGaugeLength);
    }
  }
  if (s.grounded && s.driftGaugeWindow && s.localForwardSpeed >= 0.f) {
    float chg = (s.localRightSpeed * s.localRightSpeed) * sec;
    s.driftGaugeElapsed += sec;
    float wChg = s.driftGaugeElapsed < 0.2f ? (3.f * chg) : (s.driftGaugeElapsed < 0.5f ? (1.5f * chg) : (chg / (2.f * s.driftGaugeElapsed)));
    if (tun.chargerEnabled && s.chargerActive) wChg *= tun.driftGaugeFactor;
    s.pendingGauge += wChg;
  }
  if (s.tachometerIncGauge) {
    s.driftGaugeElapsed += sec;
    float rate = tun.chargeBoostBySpeed + ((tun.chargerEnabled && s.chargerActive) ? tun.chargeBoostBySpeedAdded : 0.f);
    float upd = s.committedGauge + (sec * rate);
    s.committedGauge = upd >= tun.driftMaxGauge ? tun.driftMaxGauge : upd;
  }
  if (tun.wallCollGaugeCooldownTime && s.resetRefillRemaining > 0.f) {
    if (!(s.nowMs < s.resetRefillAnchorMs + tun.wallCollGaugeCooldownTime)) clearWallGaugeRefund(s);
    else {
      float amt;
      if (!(s.nowMs < s.resetRefillAnchorMs + 500)) { amt = s.resetRefillRemaining * tun.driftMaxGauge; clearWallGaugeRefund(s); }
      else {
        float fr = (s.resetRefillInitial * sec) * 2.f;
        if (fr < s.resetRefillRemaining) { amt = fr * tun.driftMaxGauge; s.resetRefillRemaining -= fr; }
        else { amt = s.resetRefillRemaining * tun.driftMaxGauge; clearWallGaugeRefund(s); }
      }
      s.committedGauge = min(tun.driftMaxGauge, s.committedGauge + amt);
    }
  }

  float vOff = tun.rawHeight > 1.f ? (0.4f * tun.rawHeight) : tun.rawHeight;
  Vec3 boxC = v_add(s.pos, v_scale(s.up, vOff));
  Vec3 boxAxes[3] = { s.right, s.forward, s.up };
  float boxHE[3] = { tun.rawHalfWidth * tun.scaleX, tun.rawHalfLength * tun.scaleY, 0.699999988079071f * vOff };
  Vec3 hitNormals[16];
  int nHits = queryObb(th, tris, cellOff, cellCnt, flatTris, boxC, boxAxes, boxHE, hitNormals, 16);
  for (int hi = 0; hi < nHits; ++hi) {
    Vec3 n = hitNormals[hi];
    float incSpd = road_dot(n, s.vel);
    if (incSpd >= 0.f) continue;
    Vec3 incoming = v_scale(n, incSpd), latVel = v_sub(s.vel, incoming);
    s.steeringEnvelope = 0.f;
    if (n.y > 0.65f) {
      float reb = 0.699999988079071f * fabs(road_dot(s.forward, n));
      s.vel = v_sub(latVel, v_scale(incoming, reb));
      Vec3 ax = v_cross(n, s.up);
      s.angVel.x -= road_dot(ax, s.right) * 0.1f;
      s.angVel.z -= road_dot(ax, s.forward) * 0.1f;
      continue;
    }
    s.resultCrashCount += 1;
    if (tun.driftGaugeReset) {
      float pres = tun.driftGaguePreservePercent;
      if (pres == 0.f) { s.driftTailLatch = false; s.driftGaugeWindow = false; s.driftGaugeElapsed = 0.f; }
      s.pendingGauge *= (tun.chargerEnabled && s.chargerActive) ? 100.f : pres;
    }
    if (tun.instAccelGaugeCooldownTime && tun.instAccelGaugeLength > 0.f && s.cachedDisplaySpeedKmh >= tun.instAccelGaugeMinVelBound && s.instantWallCollisionAnchorMs == 0) {
      if (s.nowMs > s.instantWallCooldownAnchorMs + tun.instAccelGaugeCooldownTime) { s.instantWallCooldownAnchorMs = 0; s.instantWallCollisionAnchorMs = s.nowMs; }
    }
    if (tun.wallCollGaugeCooldownTime && s.cachedDisplaySpeedKmh >= tun.wallCollGaugeMinVelBound && s.wallCollisionAnchorMs == 0) {
      if (s.nowMs > s.resetRefillAnchorMs + tun.wallCollGaugeCooldownTime) { s.resetRefillAnchorMs = 0; s.wallCollisionAnchorMs = s.nowMs; }
    }
    float impact = road_len(incoming), slideSpd = road_len(latVel);
    float latRec = min(1.5f * impact, 0.6000000238418579f * slideSpd);
    Vec3 slideDir = slideSpd > 0.f ? Vec3{ latVel.x / slideSpd, latVel.y / slideSpd, latVel.z / slideSpd } : Vec3{ 0.f, 0.f, 0.f };
    Vec3 recoil = v_sub(v_scale(incoming, -1.5f), v_scale(slideDir, latRec)); recoil.y = 0.f;
    if (road_dot(s.vel, s.vel) < 100.f && !s.activeDrift && s.grounded && s.forwardSource == 1 && (s.rawSteer == 1 || s.rawSteer == -1)) {
      Vec3 bwd = v_scale(s.forward, -1.f); float bl = road_len(bwd);
      float al = road_dot(n, { bwd.x / bl, bwd.y / bl, bwd.z / bl });
      float tAmp = road_dot(n, v_scale(s.right, (float)s.rawSteer)) >= 0.f ? ((al * al) * al) : max((al = 2.f - al), 1.5f);
      float sScale = (3.f * al) + 1.f;
      recoil = v_sub(recoil, v_scale({ incoming.x / impact, incoming.y / impact, incoming.z / impact }, sScale));
      float stf = (float)s.rawSteer;
      recoil = v_add(recoil, v_scale(v_scale(s.right, sScale), stf));
      s.angVel.y += ((6.f * tAmp) + 2.f) * stf;
    }
    s.vel = v_add(s.vel, recoil);
    float fc = road_dot(n, s.forward), rc = road_dot(n, s.right);
    float iScale = min(50.f, max(1.f, fabs(road_dot(n, s.vel) * 0.5f)));
    float yaw = fabs(fc * 0.8f) <= fabs(rc) ? ((fc * (rc <= 0.f ? 1.f : -1.f)) * iScale) : ((rc * (fc <= 0.f ? -1.f : 1.f)) * iScale);
    Vec3 imp = { 0.f, yaw, 0.f };
    if (road_dot(imp, s.angVel) <= 1.f) s.angVel = v_add(s.angVel, imp);
  }

  if (s.grounded && contacts > 0 && contacts < 4) {
    int rCnt = contacts;
    Vec3 rDir = { 0.f, -2.f, 0.f };
    for (int w = 0; w < 4; ++w) {
      if (s.wheelHit[w]) continue;
      Vec3 o = v_add(v_add(v_add(s.pos, v_scale(v_scale(v_scale(s.right, tun.rawHalfWidth), wcX[w]), 0.800000011920929f)),
                     v_scale(v_scale(v_scale(s.forward, tun.rawHalfLength), wcZ[w]), 0.800000011920929f)), v_scale(s.up, 0.5f));
      o.y += 1.f;
      Vec3 hp, hn;
      if (rayQuery(th, tris, cellOff, cellCnt, flatTris, o, rDir, false, hp, hn)) rCnt++;
    }
    if (rCnt == 4) s.vel.y += 0.18000000715255737f;
  }

  s.pos.x += s.vel.x * sec; s.pos.y += s.vel.y * sec; s.pos.z += s.vel.z * sec;
  Mat3 origB = bodyBasisMatrix(s);
  for (int att = 0; att < 5; ++att) {
    Mat3 cand = integrateOrientation(origB, { s.angVel.x, -s.angVel.z, s.angVel.y }, sec);
    if (s.freeOrientationLatch || cand.r[2].z >= 0.5f || att == 4) { setBodyBasis(s, cand); break; }
    if (att < 3) { s.angVel.x *= 0.1f; s.angVel.z *= 0.1f; }
    else { s.angVel.x = 0.f; s.angVel.z = 0.f; }
  }
  s.drifting = s.activeDrift || s.driftDecay > 0.f || s.oneSubstepDrift;
}

inline void updateProgress(thread KartState& s, constant TrackHeader& th, device const RoutePt* route) {
  int N = th.nRoute;
  if (N < 2) return;
  float prevZ = s.pos.z - s.vel.z * 0.008f;
  float sfZ = route[0].z;
  bool nearLapEnd = (s.routeIdx > N - 25) || (s.lap >= 1 && s.progress > s.lap * th.trackLength - 150.f);
  if (s.pos.x > 115.f && s.pos.x < 165.f && prevZ > sfZ && s.pos.z <= sfZ) {
    if (s.lap == 0) { s.lap = 1; s.routeIdx = 0; }
    else if (s.elapsedMs > 20000 && nearLapEnd) {
      s.lap += 1; s.routeIdx = 0;
      if (s.lap == 2 && s.lap1Ms == 0) s.lap1Ms = (int32_t)s.elapsedMs;
      if (s.lap == 3 && !s.finished) { s.finished = true; s.finishMs = (int32_t)s.elapsedMs; }
    }
  }
  int best = s.routeIdx;
  float bestFrac = 0.f, bestD2 = 1e30f;
  for (int off = -4; off <= 14; ++off) {
    int raw = s.routeIdx + off;
    if (raw < 0 || raw >= N) continue;
    RoutePt a = route[raw], b = route[(raw + 1) % N];
    float sx = b.x - a.x, sz = b.z - a.z, sl2 = sx * sx + sz * sz;
    float t = sl2 > 1e-4f ? clamp(((s.pos.x - a.x) * sx + (s.pos.z - a.z) * sz) / sl2, 0.f, 1.f) : 0.f;
    float dx = s.pos.x - (a.x + sx * t), dz = s.pos.z - (a.z + sz * t);
    float d2 = dx * dx + dz * dz;
    if (d2 < bestD2) { bestD2 = d2; best = raw; bestFrac = t; }
  }
  s.routeIdx = best;
  RoutePt cur = route[best], nxt = route[(best + 1) % N];
  float segS = (best + 1 < N) ? (nxt.s - cur.s) : (th.trackLength - cur.s);
  float lapS = cur.s + bestFrac * segS;
  if (s.lap == 0 && s.pos.z > sfZ) lapS = -(s.pos.z - sfZ);
  s.progress = s.finished ? (th.trackLength * 2.f + (sfZ - s.pos.z)) : ((s.lap >= 1 ? (s.lap - 1) * th.trackLength : 0.f) + lapS);
}

inline void stepTickBody(
    thread KartState& s, constant Tuning1636& tun, constant TrackHeader& th,
    device const Triangle* tris, device const int32_t* cellOff, device const int32_t* cellCnt,
    device const int32_t* flatTris, device const RoutePt* route) {
  s.nowMs += 8; s.elapsedMs += 8; s.tickIndex += 1;
  if (tun.instAccelGaugeCooldownTime && tun.instAccelGaugeLength > 0.f) {
    if (s.instantWallCollisionAnchorMs == 0) s.instantWallPreSpeedKmh = s.cachedDisplaySpeedKmh;
    else if (s.instantWallCooldownAnchorMs == 0 && s.nowMs >= s.instantWallCollisionAnchorMs + 500) {
      s.instantWallCollisionAnchorMs = 0; s.instantWallCooldownAnchorMs = s.nowMs;
      if ((s.instantWallPreSpeedKmh - s.cachedDisplaySpeedKmh) < tun.instAccelGaugeMinVelLoss) s.instantWallCooldownAnchorMs = 0;
      else {
        float rate = (tun.chargerEnabled && s.chargerActive) ? (tun.chargeInstAccelGaugeByWall + tun.chargeInstAccelGaugeByWallAdded) : tun.chargeInstAccelGaugeByWall;
        s.instantGauge = min(tun.instAccelGaugeLength, s.instantGauge + (rate * tun.instAccelGaugeLength));
      }
    }
  }
  uint32_t prevCrash = s.resultCrashCount;
  for (int sub = 0; sub < 4; ++sub) stepSubstep(s, tun, th, tris, cellOff, cellCnt, flatTris, 0.002f);
  if (s.chargerExpiryMs != 0 && s.chargerActive && tun.chargerEnabled && s.nowMs > s.chargerExpiryMs) {
    s.chargerActive = false; s.chargerExpiryMs = 0; s.chargerPendingUses = 0;
  }
  float spdSq = ((s.vel.x * s.vel.x) + (s.vel.z * s.vel.z)) + (s.vel.y * s.vel.y);
  s.cachedDisplaySpeedKmh = sqrt(spdSq) * 3.5999999046325684f;
  updateDualBooster(s, tun);
  if (tun.wallCollGaugeCooldownTime) {
    if (s.wallCollisionAnchorMs == 0) s.wallCollisionPreSpeedKmh = s.cachedDisplaySpeedKmh;
    else if (s.resetRefillAnchorMs == 0 && s.nowMs >= s.wallCollisionAnchorMs + 500) {
      s.wallCollisionAnchorMs = 0; s.resetRefillAnchorMs = s.nowMs;
      float loss = s.wallCollisionPreSpeedKmh - s.cachedDisplaySpeedKmh;
      if (loss >= tun.wallCollGaugeMaxVelLoss) { s.resetRefillInitial = 1.01f; s.resetRefillRemaining = 1.01f; }
      else if (loss < tun.wallCollGaugeMinVelLoss) s.resetRefillAnchorMs = 0;
      else { float fr = (loss - tun.wallCollGaugeMinVelLoss) / (tun.wallCollGaugeMaxVelLoss - tun.wallCollGaugeMinVelLoss); s.resetRefillInitial = fr; s.resetRefillRemaining = fr; }
    }
  }
  updateAnim(s, tun, s.nowMs);
  if (s.committedGauge == tun.driftMaxGauge) {
    clearWallGaugeRefund(s); s.committedGauge -= tun.driftMaxGauge;
    if (s.speedSlots[0] == -1) s.speedSlots[0] = 6;
    else if (s.speedSlots[1] == -1) s.speedSlots[1] = 6;
  }
  float speedKmh = sqrt(s.vel.x * s.vel.x + s.vel.z * s.vel.z) * 3.6f;
  if (s.resultCrashCount > prevCrash) {
    float drop = max(0.f, s.prevSpeedKmh - speedKmh);
    if (s.chargerActive && speedKmh >= 200.f && drop < 25.f) s.chargerGrazes += 1;
    else s.hardCrashes += 1;
  }
  s.prevSpeedKmh = speedKmh;
  updateProgress(s, th, route);
}

// =========================================================================
// KERNEL 1: Replay Verification & Multi-Thread Throughput Benchmark
// =========================================================================
struct BenchParams {
  int32_t nThreads;
  int32_t nTicks;
};

kernel void bench_replay(
    constant TrackHeader& th [[buffer(0)]],
    constant Tuning1636& tun [[buffer(1)]],
    device const Triangle* tris [[buffer(2)]],
    device const int32_t* cellOff [[buffer(3)]],
    device const int32_t* cellCnt [[buffer(4)]],
    device const int32_t* flatTris [[buffer(5)]],
    device const RoutePt* route [[buffer(6)]],
    device const KartState* initStates [[buffer(7)]],
    device const int32_t* evOff [[buffer(8)]],
    device const int32_t* evCnt [[buffer(9)]],
    device const EdgeEvent* events [[buffer(10)]],
    constant BenchParams& bp [[buffer(11)]],
    device KartState* outStates [[buffer(12)]],
    uint tid [[thread_position_in_grid]]) {
  if ((int32_t)tid >= bp.nThreads) return;
  KartState s = initStates[0];
  for (int32_t t = 0; t < bp.nTicks; ++t) {
    int32_t o = evOff[t], c = evCnt[t];
    for (int32_t j = 0; j < c; ++j) dispatchEdge(s, tun, events[o + j].action, events[o + j].down != 0);
    stepTickBody(s, tun, th, tris, cellOff, cellCnt, flatTris, route);
    if (s.finished) break;
  }
  outStates[tid] = s;
}

// =========================================================================
// KERNEL 2: Massive Parallel Multi-Donor Beam Expansion (131,072+ children/wave!)
// =========================================================================
struct BeamPrimGPU {
  int32_t kind; // -1=seed REF, -2..-11=WR donor (idx = -kind-1), >=0=free, 100/101=SUPER50, 200..205=SEED+DELTA
  int32_t L, R, D, ov, isHalf, nitro, ex, forceSb;
};

struct AccSnapGPU {
  uint8_t leftHeld, rightHeld, rawDriftHeld;
  int8_t rawSteer;
  uint8_t forwardSource, pad0, pad1, pad2;
};

struct DonorMeta {
  int32_t tickBase; // offset into flat donorOff/donorCnt/donorStations/donorAccs
  int32_t nTicks;
  int32_t evBase;   // offset into flat donorEv
  int32_t pad;
};

struct ExpandParams {
  int32_t nParents;
  int32_t nPrims;
  int32_t chunkTicks;
  int32_t nDonors;
  float gTarget;
  int32_t isFinal;
  float L2;
  int32_t exMaxKmh; // 0 = no cap, e.g. 200 or 260
};

struct ExpandOut {
  KartState st;
  float exactCrossMs; // >0 if crossed gate or finished!
  uint8_t crashed;
  uint8_t crossed;
  uint8_t isRef;
  uint8_t pad;
  int32_t refTick;
  int32_t donorTickUsed;
  int32_t usedTicks;
};

inline void reconcileGPU(thread KartState& s, constant Tuning1636& tun, AccSnapGPU tgt) {
  if (s.rawDriftHeld && !tgt.rawDriftHeld) dispatchEdge(s, tun, 4, false);
  else if (!s.rawDriftHeld && tgt.rawDriftHeld) dispatchEdge(s, tun, 4, true);
  if (s.forwardSource > 0 && tgt.forwardSource == 0) dispatchEdge(s, tun, 2, false);
  else if (s.forwardSource == 0 && tgt.forwardSource > 0) dispatchEdge(s, tun, 2, true);
  if (s.leftHeld && !tgt.leftHeld) dispatchEdge(s, tun, 0, false);
  if (s.rightHeld && !tgt.rightHeld) dispatchEdge(s, tun, 1, false);
  if (tgt.leftHeld && tgt.rightHeld) {
    if (tgt.rawSteer > 0) { if (!s.rightHeld) dispatchEdge(s, tun, 1, true); dispatchEdge(s, tun, 0, true); }
    else { if (!s.leftHeld) dispatchEdge(s, tun, 0, true); dispatchEdge(s, tun, 1, true); }
  } else {
    if (!s.leftHeld && tgt.leftHeld) dispatchEdge(s, tun, 0, true);
    if (!s.rightHeld && tgt.rightHeld) dispatchEdge(s, tun, 1, true);
  }
}

inline int32_t tickAtSGPU(device const float* stations, int32_t base, int32_t n, float targetS) {
  int32_t lo = 0, hi = n;
  while (lo < hi) {
    int32_t mid = (lo + hi) >> 1;
    if (stations[base + mid] < targetS) lo = mid + 1;
    else hi = mid;
  }
  return clamp(lo, 0, n - 1);
}

kernel void beam_expand_wave(
    constant TrackHeader& th [[buffer(0)]],
    constant Tuning1636& tun [[buffer(1)]],
    device const Triangle* tris [[buffer(2)]],
    device const int32_t* cellOff [[buffer(3)]],
    device const int32_t* cellCnt [[buffer(4)]],
    device const int32_t* flatTris [[buffer(5)]],
    device const RoutePt* route [[buffer(6)]],
    device const KartState* parents [[buffer(7)]],
    device const uint8_t* parIsRef [[buffer(8)]],
    device const int32_t* parRefTick [[buffer(9)]],
    device const BeamPrimGPU* prims [[buffer(10)]],
    device const DonorMeta* donors [[buffer(11)]],
    device const int32_t* donorOff [[buffer(12)]],
    device const int32_t* donorCnt [[buffer(13)]],
    device const EdgeEvent* donorEv [[buffer(14)]],
    device const float* donorStations [[buffer(15)]],
    device const AccSnapGPU* donorAccs [[buffer(16)]],
    constant ExpandParams& ep [[buffer(17)]],
    device ExpandOut* outBuf [[buffer(18)]],
    uint gid [[thread_position_in_grid]]) {
  int32_t total = ep.nParents * ep.nPrims;
  if ((int32_t)gid >= total) return;
  int32_t ni = (int32_t)gid / ep.nPrims;
  int32_t pi = (int32_t)gid - ni * ep.nPrims;

  KartState s = parents[ni];
  bool isRef = parIsRef[ni] != 0;
  int32_t refTick = parRefTick[ni];
  BeamPrimGPU pr = prims[pi];

  ExpandOut res;
  res.crashed = 1; res.crossed = 0; res.exactCrossMs = 0.f; res.isRef = 0;
  res.refTick = refTick; res.donorTickUsed = -1; res.usedTicks = 0;

  int32_t sl = (s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0);
  if (pr.nitro && (sl <= 0 || s.physicsState == 3 || s.physicsState == 10)) { outBuf[gid] = res; return; }
  if (pr.ex) {
    if (s.instantGauge < tun.instAccelGaugeMinUsable || s.instantAccelerationActive) { outBuf[gid] = res; return; }
    if (ep.exMaxKmh > 0 && s.cachedDisplaySpeedKmh > (float)ep.exMaxKmh) { outBuf[gid] = res; return; }
    if (pr.ex == 2 && s.cachedDisplaySpeedKmh >= 200.f) { outBuf[gid] = res; return; } // 2.58x low-speed EX only!
  }
  if (pr.forceSb && pr.kind < 100 && !(s.driftLifecycleB50 > 0.f && (s.physicsState == 3 || s.physicsState == 10 || (s.physicsState == 2 && s.driftLifecycleB44 < 0.35f)))) { outBuf[gid] = res; return; }
  if (pr.kind == 205 && !(s.driftLifecycleB50 > 0.f && (s.physicsState != 2 || s.driftLifecycleB44 < 0.35f))) { outBuf[gid] = res; return; }
  if (pr.kind >= 100 && pr.kind < 200) {
    float absR = fabs(s.localRightSpeed) / max(5.f, fabs(s.localForwardSpeed));
    if (absR < 0.15f && !s.drifting) { outBuf[gid] = res; return; }
  }

  int32_t hc0 = s.hardCrashes;
  float prevP = s.progress;
  int32_t donorIdx = -1;
  if (pr.kind == -1 || pr.kind >= 200) donorIdx = 0;
  else if (pr.kind <= -2) {
    donorIdx = (-pr.kind) - 1;
    if (donorIdx >= ep.nDonors) { outBuf[gid] = res; return; }
  }
  int32_t donorT = -1;
  DonorMeta dm{};
  if (donorIdx >= 0) {
    dm = donors[donorIdx];
    int32_t baseT = (donorIdx == 0 && isRef) ? refTick : tickAtSGPU(donorStations, dm.tickBase, dm.nTicks, s.progress);
    if (pr.kind == 200) donorT = max(0, baseT - 1);
    else if (pr.kind == 201) donorT = min(dm.nTicks - 1, baseT + 1);
    else donorT = baseT;
    res.donorTickUsed = donorT;
  }

  res.crashed = 0;
  for (int32_t k = 0; k < ep.chunkTicks; ++k) {
    if (donorIdx >= 0) {
      int32_t dt = donorT + k;
      if (k == 0 && !(pr.kind == -1 && isRef) && dt < dm.nTicks) reconcileGPU(s, tun, donorAccs[dm.tickBase + dt]);
      if (dt >= 0 && dt < dm.nTicks) {
        int32_t o = dm.evBase + donorOff[dm.tickBase + dt];
        int32_t c = donorCnt[dm.tickBase + dt];
        for (int32_t j = 0; j < c; ++j) dispatchEdge(s, tun, donorEv[o + j].action, donorEv[o + j].down != 0);
      }
      if (pr.kind == 202 && k == 0) { dispatchEdge(s, tun, 1, false); dispatchEdge(s, tun, 0, true); }
      else if (pr.kind == 203 && k == 0) { dispatchEdge(s, tun, 0, false); dispatchEdge(s, tun, 1, true); }
      else if (pr.kind == 204 && k == 0) { dispatchEdge(s, tun, 0, false); dispatchEdge(s, tun, 1, false); }
      else if (pr.kind == 205 && s.driftLifecycleB50 > 0.f) { dispatchEdge(s, tun, 2, true); }
    } else if (pr.kind == 100 || pr.kind == 101) {
      if (s.forwardSource == 0) dispatchEdge(s, tun, 2, true);
      float fwd = max(5.f, fabs(s.localForwardSpeed));
      float sr = (pr.kind == 100) ? (-s.localRightSpeed / fwd) : (s.localRightSpeed / fwd);
      bool wD = (sr < 0.90f);
      if (s.rawDriftHeld != wD) dispatchEdge(s, tun, 4, wD);
      bool wL = false, wR = false;
      float tR = (s.physicsState == 2 && s.driftLifecycleB44 < 0.14f && s.driftLifecycleB50 <= 0.f) ? 1.15f : 1.24f;
      if (sr < tR) { if (pr.kind == 100) wL = true; else wR = true; }
      else if (sr > tR + 0.08f) { if (pr.kind == 100) wR = true; else wL = true; }
      if (s.leftHeld != wL) dispatchEdge(s, tun, 0, wL);
      if (s.rightHeld != wR) dispatchEdge(s, tun, 1, wR);
      if (s.driftLifecycleB50 > 0.f && (s.physicsState != 2 || s.driftLifecycleB44 < 0.30f)) dispatchEdge(s, tun, 2, true);
    } else {
      if (s.forwardSource == 0) dispatchEdge(s, tun, 2, true);
      bool wL = pr.L && (!pr.isHalf || k == 0), wR = pr.R && (!pr.isHalf || k == 0), wD = pr.D != 0;
      if (s.rawDriftHeld != wD) dispatchEdge(s, tun, 4, wD);
      if (pr.ov == 1) { if (!s.rightHeld) dispatchEdge(s, tun, 1, true); if (!s.leftHeld || s.rawSteer <= 0) dispatchEdge(s, tun, 0, true); }
      else if (pr.ov == 2) { if (!s.leftHeld) dispatchEdge(s, tun, 0, true); if (!s.rightHeld || s.rawSteer >= 0) dispatchEdge(s, tun, 1, true); }
      else { if (s.leftHeld != wL) dispatchEdge(s, tun, 0, wL); if (s.rightHeld != wR) dispatchEdge(s, tun, 1, wR); }
      if (s.driftLifecycleB50 > 0.f && (pr.forceSb || s.physicsState == 0 || (s.physicsState == 2 && s.driftLifecycleB44 < 0.08f))) dispatchEdge(s, tun, 2, true);
      if (s.dualBoosterMode == 1 || s.dualBoosterMode == 2) { dispatchEdge(s, tun, 5, true); dispatchEdge(s, tun, 5, false); }
      else if (pr.nitro && k == 0 && ((s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0)) > 0 && s.physicsState != 3 && s.physicsState != 10) {
        dispatchEdge(s, tun, 5, true); dispatchEdge(s, tun, 5, false);
      }
      if (pr.ex && k == 0 && s.instantGauge >= tun.instAccelGaugeMinUsable && !s.instantAccelerationActive) {
        dispatchEdge(s, tun, 8, true); dispatchEdge(s, tun, 8, false);
      }
    }
    stepTickBody(s, tun, th, tris, cellOff, cellCnt, flatTris, route);
    refTick++;
    res.usedTicks = k + 1;
    if (s.hardCrashes > hc0) { res.crashed = 1; break; }
    if (ep.isFinal ? s.finished : (s.progress >= ep.gTarget)) {
      res.crossed = 1;
      float dp = max(0.01f, s.progress - prevP);
      res.exactCrossMs = ep.isFinal
        ? ((float)s.finishMs - (max(0.f, s.progress - ep.L2) / dp) * 8.f)
        : ((float)s.elapsedMs - ((s.progress - ep.gTarget) / dp) * 8.f);
      break;
    }
    prevP = s.progress;
  }
  res.st = s;
  res.isRef = (isRef && pr.kind == -1) ? 1 : 0;
  res.refTick = refTick;
  outBuf[gid] = res;
}

// =========================================================================
// KERNEL 3: Massive Parallel Full-Race Seed-Tail Closure Evaluator!
// Evaluates N candidate states from endS all the way to the REAL finish line!
// =========================================================================
struct TailParams {
  int32_t nCands;
  int32_t nVariants; // e.g. 5 (dt offset -2,-1,0,+1,+2 ticks!)
  int32_t seedNTicks;
  int32_t maxTicks;
  float L2;
  int32_t pad0, pad1, pad2;
};

struct TailOut {
  float exactFinishMs; // 1e9 if failed/crashed
  int32_t finishMs;
  int32_t lap1Ms;
  int32_t hardCrashes;
  int32_t startDonorT;
  int32_t totalTicks;
};

kernel void tail_rejoin_eval(
    constant TrackHeader& th [[buffer(0)]],
    constant Tuning1636& tun [[buffer(1)]],
    device const Triangle* tris [[buffer(2)]],
    device const int32_t* cellOff [[buffer(3)]],
    device const int32_t* cellCnt [[buffer(4)]],
    device const int32_t* flatTris [[buffer(5)]],
    device const RoutePt* route [[buffer(6)]],
    device const KartState* cands [[buffer(7)]],
    device const int32_t* seedOff [[buffer(8)]],
    device const int32_t* seedCnt [[buffer(9)]],
    device const EdgeEvent* seedEv [[buffer(10)]],
    device const float* seedStations [[buffer(11)]],
    device const AccSnapGPU* seedAccs [[buffer(12)]],
    constant TailParams& tp [[buffer(13)]],
    device TailOut* outBuf [[buffer(14)]],
    uint gid [[thread_position_in_grid]]) {
  int32_t total = tp.nCands * tp.nVariants;
  if ((int32_t)gid >= total) return;
  int32_t ci = (int32_t)gid / tp.nVariants;
  int32_t vi = (int32_t)gid - ci * tp.nVariants;

  KartState s = cands[ci];
  int32_t baseT = tickAtSGPU(seedStations, 0, tp.seedNTicks, s.progress);
  int32_t dtOff = vi - (tp.nVariants / 2); // e.g. -2, -1, 0, +1, +2
  int32_t startT = clamp(baseT + dtOff, 0, tp.seedNTicks - 1);

  TailOut res;
  res.exactFinishMs = 1e9f; res.finishMs = 0; res.lap1Ms = 0; res.hardCrashes = 999;
  res.startDonorT = startT; res.totalTicks = 0;

  int32_t hc0 = s.hardCrashes;
  float prevP = s.progress;
  reconcileGPU(s, tun, seedAccs[startT]);

  for (int32_t k = 0; k < tp.maxTicks; ++k) {
    int32_t dt = startT + k;
    if (dt < tp.seedNTicks) {
      int32_t o = seedOff[dt], c = seedCnt[dt];
      for (int32_t j = 0; j < c; ++j) dispatchEdge(s, tun, seedEv[o + j].action, seedEv[o + j].down != 0);
    } else {
      if (s.forwardSource == 0) dispatchEdge(s, tun, 2, true);
    }
    stepTickBody(s, tun, th, tris, cellOff, cellCnt, flatTris, route);
    if (s.hardCrashes > hc0) { res.hardCrashes = s.hardCrashes; break; }
    if (s.finished) {
      float dp = max(0.01f, s.progress - prevP);
      res.exactFinishMs = (float)s.finishMs - (max(0.f, s.progress - tp.L2) / dp) * 8.f;
      res.finishMs = s.finishMs;
      res.lap1Ms = s.lap1Ms;
      res.hardCrashes = s.hardCrashes;
      res.totalTicks = k + 1;
      break;
    }
    prevP = s.progress;
  }
  outBuf[gid] = res;
}

// =========================================================================
// KERNEL 4: Massive Parallel 8ms Macro-Evolution & Crash-Walking Evaluator!
// Evaluates B=4,096..8,192 independent 8ms mutated trajectories in parallel
// from checkpoint ckpt[tStart] all the way to the REAL 2-lap finish line!
// =========================================================================
struct EvoParams {
  int32_t nCands;
  int32_t tStart;      // checkpoint tick index
  int32_t maxTicks;    // max ticks to simulate after tStart
  float L2;
  int32_t refStopTick; // optional early stop tick (0 = run to finish!)
  int32_t pad0, pad1, pad2;
};

struct EvoCandDesc {
  int32_t tickBase;    // offset into flat candOff / candCnt
  int32_t nModTicks;   // length of modified prefix [tStart .. tStart + nModTicks)
  int32_t evBase;      // offset into flat candEv
  int32_t tailStartT;  // seed tick index to resume after nModTicks (-1 = no tail!)
};

struct EvoOut {
  float exactFinishMs; // 1e9 if did not finish cleanly
  float crashProgress; // progress reached before crash (or at finish)
  int32_t finishMs;
  int32_t lap1Ms;
  int32_t crashTick;   // absolute tick where first hardCrash occurred (or 999999 if clean)
  int32_t totalTicks;
  float endSpeedKmh;
  int32_t endSl;
  Vec3 endPos;
  Vec3 endFwd;
  Vec3 endVel;
  float endElapsedMs;
  float endEx;
  int32_t endDr;
  float endGauge;
  int32_t endPhysState;
  float endB50;
  float endAngVy;
  float endB44;
  int32_t endStateRem;
};

kernel void eval_window_batch(
    constant TrackHeader& th [[buffer(0)]],
    constant Tuning1636& tun [[buffer(1)]],
    device const Triangle* tris [[buffer(2)]],
    device const int32_t* cellOff [[buffer(3)]],
    device const int32_t* cellCnt [[buffer(4)]],
    device const int32_t* flatTris [[buffer(5)]],
    device const RoutePt* route [[buffer(6)]],
    constant KartState& startState [[buffer(7)]],
    device const EvoCandDesc* descs [[buffer(8)]],
    device const int32_t* candOff [[buffer(9)]],
    device const int32_t* candCnt [[buffer(10)]],
    device const EdgeEvent* candEv [[buffer(11)]],
    device const int32_t* seedOff [[buffer(12)]],
    device const int32_t* seedCnt [[buffer(13)]],
    device const EdgeEvent* seedEv [[buffer(14)]],
    device const AccSnapGPU* seedAccs [[buffer(15)]],
    constant int32_t& seedNTicks [[buffer(16)]],
    constant EvoParams& ep [[buffer(17)]],
    device EvoOut* outBuf [[buffer(18)]],
    uint gid [[thread_position_in_grid]]) {
  if ((int32_t)gid >= ep.nCands) return;
  EvoCandDesc d = descs[gid];
  KartState s = startState;
  int32_t hc0 = s.hardCrashes;
  float prevP = s.progress;

  EvoOut res;
  res.exactFinishMs = 1e9f;
  res.crashProgress = s.progress;
  res.finishMs = 0;
  res.lap1Ms = 0;
  res.crashTick = 999999;
  res.totalTicks = 0;
  res.endSpeedKmh = 0.f;
  res.endSl = 0;

  for (int32_t k = 0; k < ep.maxTicks; ++k) {
    if (k < d.nModTicks) {
      int32_t o = d.evBase + candOff[d.tickBase + k];
      int32_t c = candCnt[d.tickBase + k];
      for (int32_t j = 0; j < c; ++j) dispatchEdge(s, tun, candEv[o + j].action, candEv[o + j].down != 0);
    } else if (d.tailStartT >= 0) {
      int32_t dt = d.tailStartT + (k - d.nModTicks);
      if (k == d.nModTicks && dt >= 0 && dt < seedNTicks) {
        reconcileGPU(s, tun, seedAccs[dt]);
      }
      if (dt >= 0 && dt < seedNTicks) {
        int32_t o = seedOff[dt], c = seedCnt[dt];
        for (int32_t j = 0; j < c; ++j) dispatchEdge(s, tun, seedEv[o + j].action, seedEv[o + j].down != 0);
      } else {
        if (s.forwardSource == 0) dispatchEdge(s, tun, 2, true);
      }
    } else {
      break;
    }
    stepTickBody(s, tun, th, tris, cellOff, cellCnt, flatTris, route);
    res.totalTicks = k + 1;
    res.crashProgress = s.progress;
    res.endSpeedKmh = s.cachedDisplaySpeedKmh;
    res.endSl = (s.speedSlots[0] == 6 ? 1 : 0) + (s.speedSlots[1] == 6 ? 1 : 0);
    res.endPos = s.pos;
    res.endFwd = s.forward;
    res.endVel = s.vel;
    res.endElapsedMs = (float)s.elapsedMs;
    res.endEx = s.instantGauge;
    res.endDr = s.drifting ? 1 : 0;
    res.endGauge = s.committedGauge;
    res.endPhysState = s.physicsState;
    res.endB50 = s.driftLifecycleB50;
    res.endAngVy = s.angVel.y;
    res.endB44 = s.driftLifecycleB44;
    res.endStateRem = s.stateRemainingMs;
    if (s.hardCrashes > hc0) {
      res.crashTick = ep.tStart + k;
      break;
    }
    if (s.finished) {
      float dp = max(0.01f, s.progress - prevP);
      res.exactFinishMs = (float)s.finishMs - (max(0.f, s.progress - ep.L2) / dp) * 8.f;
      res.finishMs = s.finishMs;
      res.lap1Ms = s.lap1Ms;
      break;
    }
    if (ep.refStopTick > 0 && k + 1 >= ep.refStopTick) break;
    prevP = s.progress;
  }
  outBuf[gid] = res;
}
