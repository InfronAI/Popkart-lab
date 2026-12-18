#include <Accelerate/Accelerate.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <numeric>
#include <random>
#include <vector>

// Binary dataset layout:
// Header: int32 N, int32 inDim, int32 H, int32 outDim (9)
// X: float32[N * inDim]
// Labels: uint8[N * 8] = [steerMode, driftHeld, shortBoostTap, boostPulse, exPulse, canTap, canBoost, canEx]
// Weights: float32[N]

static inline float fast_sigmoid(float x) {
  return x >= 0.0f ? 1.0f / (1.0f + std::exp(-x)) : std::exp(x) / (1.0f + std::exp(x));
}

struct Tensor {
  std::vector<float> w, g, m, v;
  void init(size_t n) {
    w.assign(n, 0.0f);
    g.assign(n, 0.0f);
    m.assign(n, 0.0f);
    v.assign(n, 0.0f);
  }
};

struct AdamState {
  int step = 0;
  void update(Tensor& t, float invW, float lr, float wd, bool isWeight) {
    const float b1 = 0.9f, b2 = 0.999f, eps = 1e-8f;
    const float bc1 = 1.0f - std::pow(b1, (float)step);
    const float bc2 = 1.0f - std::pow(b2, (float)step);
    const float decay = isWeight ? wd : 0.0f;
    const size_t n = t.w.size();
    for (size_t i = 0; i < n; i++) {
      float gi = t.g[i] * invW;
      float mi = b1 * t.m[i] + (1.0f - b1) * gi;
      float vi = b2 * t.v[i] + (1.0f - b2) * gi * gi;
      t.m[i] = mi;
      t.v[i] = vi;
      float mh = mi / bc1;
      float vh = vi / bc2;
      t.w[i] -= lr * (mh / (std::sqrt(vh) + eps) + decay * t.w[i]);
    }
  }
};

int main(int argc, char** argv) {
  if (argc < 9) {
    std::fprintf(stderr, "Usage: %s <data.bin> <weights_in.bin|none> <weights_out.bin> <epochs> <batch> <lr_start> <lr_end> <seed> [wd]\n", argv[0]);
    return 1;
  }
  const char* dataPath = argv[1];
  const char* weightsInPath = argv[2];
  const char* weightsOutPath = argv[3];
  int epochs = std::atoi(argv[4]);
  int batchSize = std::atoi(argv[5]);
  float lrStart = std::atof(argv[6]);
  float lrEnd = std::atof(argv[7]);
  uint32_t seed = (uint32_t)std::strtoul(argv[8], nullptr, 10);
  float wd = argc >= 10 ? std::atof(argv[9]) : 1e-4f;

  std::ifstream fin(dataPath, std::ios::binary);
  if (!fin) { std::fprintf(stderr, "Cannot open %s\n", dataPath); return 2; }
  int32_t hdr[4];
  fin.read(reinterpret_cast<char*>(hdr), sizeof(hdr));
  const int N = hdr[0], D = hdr[1], H = hdr[2], K = hdr[3];
  if (K != 9) { std::fprintf(stderr, "Expected outDim=9, got %d\n", K); return 3; }

  std::vector<float> X((size_t)N * D);
  std::vector<uint8_t> Y((size_t)N * 8);
  std::vector<float> SW((size_t)N);
  fin.read(reinterpret_cast<char*>(X.data()), X.size() * sizeof(float));
  fin.read(reinterpret_cast<char*>(Y.data()), Y.size() * sizeof(uint8_t));
  fin.read(reinterpret_cast<char*>(SW.data()), SW.size() * sizeof(float));
  fin.close();

  // 3-hidden-layer Residual MLP: D -> H -> H (+res) -> H (+res) -> K
  Tensor W1, b1, W2, b2, W3, b3, W4, b4;
  W1.init((size_t)D * H); b1.init(H);
  W2.init((size_t)H * H); b2.init(H);
  W3.init((size_t)H * H); b3.init(H);
  W4.init((size_t)H * K); b4.init(K);

  std::mt19937 rng(seed);
  auto initNormal = [&](Tensor& t, float scale) {
    std::normal_distribution<float> dist(0.0f, scale);
    for (auto& v : t.w) v = dist(rng);
  };

  if (std::strcmp(weightsInPath, "none") != 0) {
    std::ifstream win(weightsInPath, std::ios::binary);
    if (!win) { std::fprintf(stderr, "Cannot open weights %s\n", weightsInPath); return 4; }
    auto rd = [&](Tensor& t) { win.read(reinterpret_cast<char*>(t.w.data()), t.w.size() * sizeof(float)); };
    rd(W1); rd(b1); rd(W2); rd(b2); rd(W3); rd(b3); rd(W4); rd(b4);
  } else {
    initNormal(W1, std::sqrt(1.0f / D));
    initNormal(W2, std::sqrt(0.5f / H));
    initNormal(W3, std::sqrt(0.5f / H));
    initNormal(W4, std::sqrt(1.0f / H));
  }

  std::vector<int> order(N);
  std::iota(order.begin(), order.end(), 0);

  // Batch scratch buffers
  std::vector<float> xb((size_t)batchSize * D);
  std::vector<float> h1((size_t)batchSize * H);
  std::vector<float> t2((size_t)batchSize * H), h2((size_t)batchSize * H);
  std::vector<float> t3((size_t)batchSize * H), h3((size_t)batchSize * H);
  std::vector<float> logits((size_t)batchSize * K);
  std::vector<float> dOut((size_t)batchSize * K);
  std::vector<float> dH3((size_t)batchSize * H), dZ3((size_t)batchSize * H);
  std::vector<float> dH2((size_t)batchSize * H), dZ2((size_t)batchSize * H);
  std::vector<float> dH1((size_t)batchSize * H), dZ1((size_t)batchSize * H);

  AdamState adam;
  double lastLoss = 0.0;

  for (int ep = 0; ep < epochs; ep++) {
    std::shuffle(order.begin(), order.end(), rng);
    float frac = epochs > 1 ? (float)ep / (float)(epochs - 1) : 1.0f;
    float lr = lrEnd + 0.5f * (lrStart - lrEnd) * (1.0f + std::cos(3.1415926535f * frac));
    double epLoss = 0.0, epW = 0.0;

    for (int start = 0; start < N; start += batchSize) {
      int B = std::min(batchSize, N - start);
      for (int i = 0; i < B; i++) {
        int idx = order[start + i];
        std::memcpy(&xb[(size_t)i * D], &X[(size_t)idx * D], D * sizeof(float));
      }

      // Layer 1: h1 = tanh(xb * W1 + b1)
      cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, B, H, D, 1.0f, xb.data(), D, W1.w.data(), H, 0.0f, h1.data(), H);
      for (int i = 0; i < B; i++) {
        float* row = &h1[(size_t)i * H];
        for (int j = 0; j < H; j++) row[j] = std::tanh(row[j] + b1.w[j]);
      }

      // Layer 2 (Residual): t2 = tanh(h1 * W2 + b2); h2 = h1 + t2
      cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, B, H, H, 1.0f, h1.data(), H, W2.w.data(), H, 0.0f, t2.data(), H);
      for (int i = 0; i < B; i++) {
        float* r1 = &h1[(size_t)i * H];
        float* rt = &t2[(size_t)i * H];
        float* r2 = &h2[(size_t)i * H];
        for (int j = 0; j < H; j++) {
          float th = std::tanh(rt[j] + b2.w[j]);
          rt[j] = th;
          r2[j] = r1[j] + th;
        }
      }

      // Layer 3 (Residual): t3 = tanh(h2 * W3 + b3); h3 = h2 + t3
      cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, B, H, H, 1.0f, h2.data(), H, W3.w.data(), H, 0.0f, t3.data(), H);
      for (int i = 0; i < B; i++) {
        float* r2 = &h2[(size_t)i * H];
        float* rt = &t3[(size_t)i * H];
        float* r3 = &h3[(size_t)i * H];
        for (int j = 0; j < H; j++) {
          float th = std::tanh(rt[j] + b3.w[j]);
          rt[j] = th;
          r3[j] = r2[j] + th;
        }
      }

      // Output: logits = h3 * W4 + b4
      cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, B, K, H, 1.0f, h3.data(), H, W4.w.data(), K, 0.0f, logits.data(), K);
      float batchW = 0.0f;
      for (int i = 0; i < B; i++) {
        int idx = order[start + i];
        const uint8_t* lbl = &Y[(size_t)idx * 8];
        float w = SW[idx];
        batchW += w;
        epW += w;

        float* L = &logits[(size_t)i * K];
        float* dO = &dOut[(size_t)i * K];
        for (int k = 0; k < K; k++) L[k] += b4.w[k];

        // 1. SteerMode (5-way Softmax CE)
        int ySteer = lbl[0];
        float maxL = L[0];
        for (int k = 1; k < 5; k++) if (L[k] > maxL) maxL = L[k];
        float sumE = 0.0f;
        for (int k = 0; k < 5; k++) { dO[k] = std::exp(L[k] - maxL); sumE += dO[k]; }
        float invS = 1.0f / sumE;
        for (int k = 0; k < 5; k++) dO[k] *= invS;
        epLoss += -std::log(std::max(1e-7f, dO[ySteer])) * w;
        for (int k = 0; k < 5; k++) dO[k] = (dO[k] - (k == ySteer ? 1.0f : 0.0f)) * w;

        // 2. DriftHeld BCE
        float yDr = (float)lbl[1];
        float pDr = fast_sigmoid(L[5]);
        float wDr = 0.9f * w;
        epLoss += -(yDr > 0.5f ? std::log(std::max(1e-7f, pDr)) : std::log(std::max(1e-7f, 1.0f - pDr))) * wDr;
        dO[5] = (pDr - yDr) * wDr;

        // 3. ShortBoostTap Masked BCE
        if (lbl[5]) {
          float yT = (float)lbl[2];
          float pT = fast_sigmoid(L[6]);
          float wT = (yT > 0.5f ? 3.5f : 1.0f) * w;
          epLoss += -(yT > 0.5f ? std::log(std::max(1e-7f, pT)) : std::log(std::max(1e-7f, 1.0f - pT))) * wT;
          dO[6] = (pT - yT) * wT;
        } else dO[6] = 0.0f;

        // 4. BoostPulse Masked BCE
        if (lbl[6]) {
          float yB = (float)lbl[3];
          float pB = fast_sigmoid(L[7]);
          float wB = (yB > 0.5f ? 4.0f : 1.0f) * w;
          epLoss += -(yB > 0.5f ? std::log(std::max(1e-7f, pB)) : std::log(std::max(1e-7f, 1.0f - pB))) * wB;
          dO[7] = (pB - yB) * wB;
        } else dO[7] = 0.0f;

        // 5. ExPulse Masked BCE
        if (lbl[7]) {
          float yE = (float)lbl[4];
          float pE = fast_sigmoid(L[8]);
          float wE = (yE > 0.5f ? 8.0f : 1.0f) * w;
          epLoss += -(yE > 0.5f ? std::log(std::max(1e-7f, pE)) : std::log(std::max(1e-7f, 1.0f - pE))) * wE;
          dO[8] = (pE - yE) * wE;
        } else dO[8] = 0.0f;
      }

      // Backprop Layer 4: gW4 = h3^T * dOut, dH3 = dOut * W4^T
      cblas_sgemm(CblasRowMajor, CblasTrans, CblasNoTrans, H, K, B, 1.0f, h3.data(), H, dOut.data(), K, 0.0f, W4.g.data(), K);
      std::fill(b4.g.begin(), b4.g.end(), 0.0f);
      for (int i = 0; i < B; i++) for (int k = 0; k < K; k++) b4.g[k] += dOut[(size_t)i * K + k];
      cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, B, H, K, 1.0f, dOut.data(), K, W4.w.data(), K, 0.0f, dH3.data(), H);

      // Backprop Layer 3 (Residual): dZ3 = dH3 * (1 - t3^2), dH2 = dH3 + dZ3 * W3^T
      std::fill(b3.g.begin(), b3.g.end(), 0.0f);
      for (int i = 0; i < B; i++) {
        float* rt = &t3[(size_t)i * H];
        float* dh = &dH3[(size_t)i * H];
        float* dz = &dZ3[(size_t)i * H];
        for (int j = 0; j < H; j++) {
          float v = dh[j] * (1.0f - rt[j] * rt[j]);
          dz[j] = v;
          b3.g[j] += v;
        }
      }
      cblas_sgemm(CblasRowMajor, CblasTrans, CblasNoTrans, H, H, B, 1.0f, h2.data(), H, dZ3.data(), H, 0.0f, W3.g.data(), H);
      std::memcpy(dH2.data(), dH3.data(), (size_t)B * H * sizeof(float));
      cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, B, H, H, 1.0f, dZ3.data(), H, W3.w.data(), H, 1.0f, dH2.data(), H);

      // Backprop Layer 2 (Residual): dZ2 = dH2 * (1 - t2^2), dH1 = dH2 + dZ2 * W2^T
      std::fill(b2.g.begin(), b2.g.end(), 0.0f);
      for (int i = 0; i < B; i++) {
        float* rt = &t2[(size_t)i * H];
        float* dh = &dH2[(size_t)i * H];
        float* dz = &dZ2[(size_t)i * H];
        for (int j = 0; j < H; j++) {
          float v = dh[j] * (1.0f - rt[j] * rt[j]);
          dz[j] = v;
          b2.g[j] += v;
        }
      }
      cblas_sgemm(CblasRowMajor, CblasTrans, CblasNoTrans, H, H, B, 1.0f, h1.data(), H, dZ2.data(), H, 0.0f, W2.g.data(), H);
      std::memcpy(dH1.data(), dH2.data(), (size_t)B * H * sizeof(float));
      cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, B, H, H, 1.0f, dZ2.data(), H, W2.w.data(), H, 1.0f, dH1.data(), H);

      // Backprop Layer 1: dZ1 = dH1 * (1 - h1^2), gW1 = xb^T * dZ1
      std::fill(b1.g.begin(), b1.g.end(), 0.0f);
      for (int i = 0; i < B; i++) {
        float* rh = &h1[(size_t)i * H];
        float* dh = &dH1[(size_t)i * H];
        float* dz = &dZ1[(size_t)i * H];
        for (int j = 0; j < H; j++) {
          float v = dh[j] * (1.0f - rh[j] * rh[j]);
          dz[j] = v;
          b1.g[j] += v;
        }
      }
      cblas_sgemm(CblasRowMajor, CblasTrans, CblasNoTrans, D, H, B, 1.0f, xb.data(), D, dZ1.data(), H, 0.0f, W1.g.data(), H);

      adam.step++;
      float invW = 1.0f / std::max(1e-6f, batchW);
      adam.update(W1, invW, lr, wd, true); adam.update(b1, invW, lr, wd, false);
      adam.update(W2, invW, lr, wd, true); adam.update(b2, invW, lr, wd, false);
      adam.update(W3, invW, lr, wd, true); adam.update(b3, invW, lr, wd, false);
      adam.update(W4, invW, lr, wd, true); adam.update(b4, invW, lr, wd, false);
    }
    lastLoss = epLoss / std::max(1e-8, epW);
  }

  std::ofstream fout(weightsOutPath, std::ios::binary);
  auto wr = [&](const Tensor& t) { fout.write(reinterpret_cast<const char*>(t.w.data()), t.w.size() * sizeof(float)); };
  wr(W1); wr(b1); wr(W2); wr(b2); wr(W3); wr(b3); wr(W4); wr(b4);
  fout.close();

  std::printf("%.6f\n", lastLoss);
  return 0;
}
