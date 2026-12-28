#!/usr/bin/env bash
# Everything about the Unreal SDK that can be checked without Unreal, from a clean checkout:
#
#     sdks/unreal/check/check.sh
#
# 1. The core compiles under the limits that Unreal sets, as C++17 and as C++20, with warnings as errors.
#    The engine layer compiles against small stand-ins for Unreal's types, for Windows, macOS and Linux.
#    That finds a typing mistake, and proves no more: nobody has seen the plugin in Unreal by that.
# 2. The core tests hold: every signed TEST vector, the storage, and what the scenarios cannot reach.
#    They run once as they are, and once with the address and undefined-behaviour sanitizers.
# 3. The core passes every scenario of `sdks/conformance`, with storage that the system protects and
#    with storage that it encrypts itself.
#
# It ends with 0 if all of that holds, and with 1 if not. SP_PORT is the port of the runner (4210).
set -euo pipefail

check=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repository=$(cd "$check/../../.." && pwd)
build=${SP_BUILD:-$check/build}
port=${SP_PORT:-4210}
runner=

fail() {
  echo
  echo "FAILED: $*" >&2
  exit 1
}
stop_runner() {
  if [ -n "$runner" ]; then
    kill "$runner" 2>/dev/null || true
    wait "$runner" 2>/dev/null || true
    runner=
  fi
}
trap stop_runner EXIT

for tool in cmake clang++ node pnpm; do
  command -v "$tool" >/dev/null || fail "there is no $tool. On Ubuntu 24.04: apt-get install clang \
libclang-rt-18-dev cmake libssl-dev libcurl4-openssl-dev, and node and pnpm as in the README."
done
if [ ! -d "$repository/node_modules" ]; then
  (cd "$repository" && pnpm install --frozen-lockfile)
fi

compile() {
  local folder=$build/$1
  shift
  cmake -S "$check" -B "$folder" -DCMAKE_CXX_COMPILER=clang++ -DCMAKE_BUILD_TYPE=RelWithDebInfo "$@" >"$build/cmake.log" ||
    { cat "$build/cmake.log"; fail "CMake does not find what it needs"; }
  cmake --build "$folder" --parallel "$(nproc)" >"$build/build.log" 2>&1 ||
    { grep -vE '^\[|^gmake|^make' "$build/build.log" | head -100; fail "it does not compile ($folder)"; }
}

# conformance <build> <storage>: the runner in one process, and the game in another.
conformance() {
  local log=$build/conformance.log files
  files=$(mktemp -d)
  (cd "$repository" && exec node --import tsx sdks/conformance/src/main.ts run --port "$port") >"$log" 2>&1 &
  runner=$!
  for _ in $(seq 120); do
    if grep -q 'Start the sample project' "$log" || ! kill -0 "$runner" 2>/dev/null; then break; fi
    sleep 0.25
  done
  grep -q 'Start the sample project' "$log" || { cat "$log"; fail "the runner does not start on port $port"; }
  # shellcheck disable=SC2086 # there is no second word without protected storage
  "$build/$1/conformance-sample" "http://127.0.0.1:$port" "$files" $2 || { cat "$log"; fail "the sample broke off"; }
  local ended=0
  wait "$runner" || ended=$?
  runner=
  rm -rf "$files"
  [ "$ended" = 0 ] || { grep -v '^ok ' "$log"; fail "it does not pass the conformance suite (${2:-encrypted storage})"; }
  tail -1 "$log"
}

mkdir -p "$build"

echo "== Compile"
compile plain
compile sanitized -DSANITIZE=ON

echo "== Core tests"
"$build/plain/core-tests" || fail "core tests"
"$build/sanitized/core-tests" || fail "core tests with the sanitizers"

echo "== Conformance"
conformance plain --protected
conformance sanitized ""

echo
echo "All of it holds."
