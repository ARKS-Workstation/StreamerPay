#!/usr/bin/env bash
# Checks the Unity SDK on a machine without Unity: compiles it, runs its tests, and puts it through
# every scenario of the conformance suite. Ends with 0 if all of that is right, and with 1 if not.
#
#   sdks/unity/Check~/check.sh                         everything
#   sdks/unity/Check~/check.sh update,older-manifest   only these scenarios at the end
#
# It needs the .NET 8 SDK, and Node with pnpm for the suite. PORT is the runner's (4110).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
port=${PORT:-4110}
only=${1:-}
export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 VSTEST_ARTIFACTS_DIRECTORY="$here/artifacts/vstest"
# Nothing of it runs on when it is done.
export MSBUILDDISABLENODEREUSE=1 UseSharedCompilation=false

build() {
  echo "   $*"
  dotnet build "$@" -nologo -v q -clp:NoSummary
}

cd "$here"
echo "== Compiling, as Unity 2022.3 does it, against stand-ins of the engine"
build Core/Core.csproj
for input in none new both; do build Engine/Engine.csproj "-p:INPUT=$input"; done
build Editor/Editor.csproj
build Samples/SampleGame.csproj -p:RELEASE=yes
build Samples/SampleGame.csproj
build Samples/Readme.csproj
build Samples/Conformance.csproj
build Player/Player.csproj

echo "== Tests"
dotnet test Tests/Tests.csproj -nologo -v q

echo "== Conformance"
cd "$root"
[ -x node_modules/.bin/tsx ] || pnpm install --frozen-lockfile
log="$here/artifacts/conformance.log"
# The one of the last run would say that this runner is ready.
rm -f "$log"
pnpm --silent conformance run --port "$port" ${only:+--only "$only"} > "$log" 2>&1 &
runner=$!
trap 'kill "$runner" 2> /dev/null || true' EXIT
for _ in $(seq 120); do
  grep -q 'as its runner' "$log" && break
  kill -0 "$runner" 2> /dev/null || break
  sleep 0.5
done

# On a system that counts its years from another one, so that no date is ever written the player's way.
player=0
dotnet "$here/artifacts/bin/Player/debug/StreamerPay.Conformance.dll" "http://127.0.0.1:$port" th-TH || player=$?
[ "$player" -eq 0 ] || kill "$runner" 2> /dev/null || true
suite=0
wait "$runner" || suite=$?
trap - EXIT
cat "$log"
if [ "$player" -ne 0 ] || [ "$suite" -ne 0 ]; then
  echo "The Unity SDK does not pass its check."
  exit 1
fi
echo "The Unity SDK passes its check. What only Unity can show is in README.md, \"First look in the editor\"."
