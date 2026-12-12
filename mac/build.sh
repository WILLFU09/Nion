#!/bin/bash
set -euo pipefail
[[ $(uname -m) == arm64 && $(uname -s) == Darwin ]]
out=$(mktemp -d)
app="$out/image/Nion.app"
bin="$app/Contents/MacOS"
res="$app/Contents/Resources"
rt="$res/runtime"
mkdir -p "$bin" "$rt/core" "$rt/grow" "$out/Nion.iconset" artifacts
cp mac/Info.plist "$app/Contents/"
plutil -lint "$app/Contents/Info.plist"
swiftc -swift-version 5 -target arm64-apple-macos14.0 -O mac/main.swift -o "$bin/Nion"
clang -mmacosx-version-min=14 -Wall -Werror -O2 mac/guard.c -o "$bin/nion-guard"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" shell-rust/icons/icon.png --out "$out/Nion.iconset/icon_${size}x${size}.png" >/dev/null
  sips -z $((2*size)) $((2*size)) shell-rust/icons/icon.png --out "$out/Nion.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$out/Nion.iconset" -o "$res/Nion.icns"
cp -R shell-rust/dist "$res/opening"
sed -i '' 's|</head>|<style>.drag-bar{display:none!important}</style></head>|' "$res/opening/index.html"
swift mac/frames.swift "$res/opening"
cp mac/opening.js "$res/opening/"
sed -i '' '/^  <script>$/,$d' "$res/opening/index.html"
echo '<script src="film.js"></script><script src="opening.js"></script></body></html>' >> "$res/opening/index.html"
cp -R grow/AGENTS.md grow/brains grow/ui "$rt/grow/"
cp mac/start.mjs package.json tsconfig.json bun.lock "$rt/"
for source in core/*.ts; do
  [[ $source == *.test.ts ]] || cp "$source" "$rt/core/"
done
cp -R engine "$rt/"
curl -fLsS --retry 2 https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-darwin-aarch64.zip -o "$out/bun.zip"
echo "b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10  $out/bun.zip" | shasum -a 256 -c -
unzip -q "$out/bun.zip" -d "$out"
install -m755 "$out/bun-darwin-aarch64/bun" "$bin/bun"
curl -fLsS --retry 2 https://github.com/spacering-net/codeg/releases/download/v0.52.0/codeg-server-darwin-arm64.tar.gz -o "$out/server.tgz"
echo "e1a5e8a309e6dd1a202d067aff1df02b72ea0b36a382afc777d86b3098f67da1  $out/server.tgz" | shasum -a 256 -c -
mkdir "$out/server"
tar xzf "$out/server.tgz" -C "$out/server"
install -m755 "$out/server/codeg-server-darwin-arm64/codeg-server" "$bin/codeg-server"
ln -s ../../../MacOS/codeg-server "$rt/engine/codeg-server.exe"
test -x "$rt/engine/codeg-server.exe"
for exe in "$bin"/*; do
  file "$exe"
  lipo "$exe" -verify_arch arm64
  codesign --verify "$exe" 2>/dev/null || codesign --force --sign - "$exe"
done
(cd "$rt" && "$bin/bun" install --frozen-lockfile --ignore-scripts)
test ! -e "$rt/data" && test ! -e "$rt/grow/memory" || exit 1
codesign --force --sign - "$app"
codesign --verify --deep --strict --verbose=2 "$app"
ln -s /Applications "$out/image/Applications"
hdiutil create -volname 'Nion Preview' -srcfolder "$out/image" -format UDZO artifacts/Nion-1.0.1-preview-arm64.dmg
shasum -a 256 artifacts/*.dmg | tee artifacts/SHA256SUMS.txt
