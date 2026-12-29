#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$ROOT/.cache/research/YaneuraOu"
REV="82dc23c24e7a2f94c6131499974924322c73771e"
JOBS="${JOBS:-$(nproc)}"

if [ ! -d "$REPO/.git" ]; then
  mkdir -p "$(dirname "$REPO")"
  git clone --filter=blob:none https://github.com/yaneurao/YaneuraOu.git "$REPO"
fi

git -C "$REPO" fetch --depth 1 origin "$REV"
git -C "$REPO" checkout --detach "$REV"
# 📝 Makefile の既定は clang++。g++ しか無い環境に合わせて g++ を使う。版を変えたときに古い .o が混ざらないよう clean する
MAKE_ARGS=(COMPILER=g++ YANEURAOU_EDITION=YANEURAOU_MATE_ENGINE TARGET_CPU=AVX2)
make -C "$REPO/source" clean "${MAKE_ARGS[@]}"
make -C "$REPO/source" -j"$JOBS" tournament "${MAKE_ARGS[@]}"

ENGINE="$REPO/source/YaneuraOu-by-gcc"
if [ ! -x "$ENGINE" ]; then
  echo "Expected engine was not built: $ENGINE" >&2
  exit 1
fi
echo "Official mate engine ready: $ENGINE"
