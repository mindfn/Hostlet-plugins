#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT
for arch in arm64 x86_64; do
  xcrun swiftc -swift-version 5 -O -parse-as-library -target "$arch-apple-macos14.0" native/*.swift -o "$build_dir/$arch"
done
mkdir -p bin
xcrun lipo -create "$build_dir/arm64" "$build_dir/x86_64" -output "$build_dir/desktop"
/usr/bin/codesign --force --sign - --identifier local.hostlet.computer-use "$build_dir/desktop"
mv "$build_dir/desktop" bin/desktop
