#!/bin/bash
# 组装 spike 的 .app bundle（SwiftPM 产物 + Info.plist）
set -e
cd "$(dirname "$0")/.."
swift build -c release --disable-sandbox
BIN=$(swift build -c release --disable-sandbox --show-bin-path)
APP="build/KeepMyEyesNative.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$BIN/KeepMyEyesNative" "$APP/Contents/MacOS/"
cp Info.plist "$APP/Contents/Info.plist"
echo "OK: $PWD/$APP"
