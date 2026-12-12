#!/bin/bash
set -euo pipefail
tmp=$(mktemp -d)
tmp=$(cd "$tmp" && pwd -P)
mkdir "$tmp/mount"
hdiutil attach -readonly -nobrowse -mountpoint "$tmp/mount" artifacts/*.dmg
ditto "$tmp/mount/Nion.app" "$tmp/Nion.app"
hdiutil detach "$tmp/mount"
codesign --verify --deep --strict "$tmp/Nion.app"
bin="$tmp/Nion.app/Contents/MacOS"
"$bin/Nion" --smoke > artifacts/run.log &
pid=$!
echo "window=$pid"
trap 'kill "$pid" 2>/dev/null || true' EXIT
for i in {1..480}; do
  kill -0 "$pid" 2>/dev/null || break
  ps -axww -o pid=,ppid=,pgid=,comm= | awk -v path="/$(basename "$tmp")/Nion.app/" 'index($0,path)' >> "$tmp/tree"
  sleep .25
done
kill -0 "$pid" 2>/dev/null && exit 1
trap - EXIT
rc=0
wait "$pid" || rc=$?
sort -u "$tmp/tree" | tee artifacts/processes.txt
cat artifacts/run.log
echo "window_exit=$rc"
while IFS= read -r shot; do
  [[ "$shot" == "$TMPDIR"* && -f "$shot" ]] && cp "$shot" artifacts/
done < <(sed -n 's/^snapshot=//p' artifacts/run.log)
test "$rc" = 0
grep -qx 'guard_exit=0' artifacts/run.log
grep -qx 'codeg=ready' artifacts/run.log
dir=$(sed -n 's/^evidence=//p' artifacts/run.log)
cp "$dir/opening.png" "$dir/canvas.png" artifacts/
for exe in Nion nion-guard bun; do grep -Fq "/Nion.app/Contents/MacOS/$exe" artifacts/processes.txt; done
ps -axo pid=,ppid=,pgid=,comm= > "$tmp/after"
awk 'NR==FNR {p[$1]=1; if ($0 ~ /\/bun$/) g[$3]=1; next} ($1 in p || $3 in g) {print; bad=1} END {exit bad}' artifacts/processes.txt "$tmp/after"
echo '已核对进程退出'
