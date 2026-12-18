#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

requested_revision=${KARTSIM_REVISION:-}
revision=${requested_revision:-c964a6e7b6bd08315396c6ffef197be216ab81ed}
tracks=(village_R01 desert_R01 ice_R01 forest_R02 village_R02 beach_R01 village_R06 factory_R01)
node -e 'const [m,n]=process.versions.node.split(".").map(Number); if (m<22 || (m===22 && n<15)) throw Error("Requires Node.js 22.15 or newer")'
git lfs version

if [[ ! -e KartSim ]]; then
  clone_dir=$(mktemp -d ./.kartsim-clone.XXXXXX)
  trap 'rm -rf "$clone_dir"' EXIT
  git clone --no-checkout --depth 1 --filter=blob:none https://github.com/kbl13350/KartSim.git "$clone_dir/KartSim"
  checkout_revision=$revision
  if ! git -C "$clone_dir/KartSim" cat-file -e "$revision^{commit}" 2>/dev/null; then
    git -C "$clone_dir/KartSim" fetch --depth 1 origin "$revision"
    checkout_revision=FETCH_HEAD
  fi
  patterns=('/*' '!/*/' '/client/' '/mirror/__p3553/')
  for track in "${tracks[@]}"; do patterns+=("/mirror/p3553/track_${track}.rho"); done
  GIT_LFS_SKIP_SMUDGE=1 git -C "$clone_dir/KartSim" sparse-checkout set --no-cone "${patterns[@]}"
  GIT_LFS_SKIP_SMUDGE=1 git -C "$clone_dir/KartSim" checkout --detach "$checkout_revision"
  mv "$clone_dir/KartSim" ./KartSim
  requested_revision=$(git -C KartSim rev-parse HEAD)
  rmdir "$clone_dir"
  trap - EXIT
fi
cd KartSim
revision=$(git rev-parse HEAD)
if [[ -n "$requested_revision" && "$(git rev-parse "$requested_revision^{commit}")" != "$revision" ]]; then
  echo "Current KartSim checkout is inconsistent with KARTSIM_REVISION, please switch versions in independent checkout." >&2
  exit 1
fi
git lfs install --local

# GitHub's LFS media endpoint serves the bytes named by the pinned Git pointer.
# Verify each download before replacing the pointer, including on a retried setup.
staging=$(mktemp -d ./mirror/p3553/.download.XXXXXX)
trap 'rm -rf "$staging"' EXIT
for track in "${tracks[@]}"; do
  file="mirror/p3553/track_${track}.rho"
  expected=$(git show "HEAD:$file" | awk -F: '/^oid sha256:/ {print $2}')
  if [[ "$(shasum -a 256 "$file" | cut -d' ' -f1)" == "$expected" ]]; then continue; fi
  if ! git diff --cached --quiet HEAD -- "$file" || ! git show "HEAD:$file" | cmp -s - "$file"; then
    echo "$file has changed. Check your local edits before continuing." >&2
    exit 1
  fi
  curl -fsSL --retry 3 --max-time 180 -o "$staging/track.rho" \
    "https://media.githubusercontent.com/media/kbl13350/KartSim/$revision/$file"
  echo "$expected  $staging/track.rho" | shasum -a 256 -c -
  # The clean filter must map the hydrated bytes to the very same Git blob.
  if [[ "$(git hash-object --path="$file" "$staging/track.rho")" != "$(git rev-parse "HEAD:$file")" ]]; then
    echo "Git LFS filter is inconsistent with track pointer: $file" >&2
    exit 1
  fi
  mv "$staging/track.rho" "$file"
  git add -- "$file"
done
(cd client && npm ci --no-audit --no-fund)
(cd ../apps/training-lab && npm ci --no-audit --no-fund && npm run build:ui)
if [[ ! -e ../apps/training-lab/.env ]]; then
  echo KART_AI_WORKERS=1 > ../apps/training-lab/.env
fi

(cd .. && node tools/assets/prepare-telemetry.mjs)
