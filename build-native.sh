#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Native ClickYes notifications are available on macOS only."
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "swiftc was not found. Install Xcode Command Line Tools with: xcode-select --install" >&2
  exit 1
fi

build_app() {
  local agent="$1"
  local bundle_id="$2"
  local icon_source="$3"
  local app_dir="$ROOT_DIR/build/ClickYes-$agent.app"
  local contents_dir="$app_dir/Contents"
  local macos_dir="$contents_dir/MacOS"
  local resources_dir="$contents_dir/Resources"
  local iconset_dir="$ROOT_DIR/build/${agent}Icon.iconset"
  local master_icon="$ROOT_DIR/build/${agent}Icon-1024.png"

  mkdir -p "$macos_dir" "$resources_dir" "$iconset_dir"
  sed \
    -e "s/__DISPLAY_NAME__/ClickYes $agent/g" \
    -e "s/__BUNDLE_ID__/$bundle_id/g" \
    "$ROOT_DIR/native/Info.plist" > "$contents_dir/Info.plist"

  swiftc \
    "$ROOT_DIR/native/ClickYesNotifier.swift" \
    -o "$macos_dir/ClickYes" \
    -framework AppKit \
    -framework UserNotifications

  sips -s format png "$icon_source" --out "$master_icon" >/dev/null
  for size in 16 32 128 256 512; do
    local double=$((size * 2))
    sips -z "$size" "$size" "$master_icon" --out "$iconset_dir/icon_${size}x${size}.png" >/dev/null
    sips -z "$double" "$double" "$master_icon" --out "$iconset_dir/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$iconset_dir" -o "$resources_dir/AppIcon.icns"
  codesign --force --deep --sign - "$app_dir" >/dev/null
  echo "Built native notifier: $app_dir"
}

build_app "Claude" "com.clickyes.notifier.claude" "$ROOT_DIR/native/ClaudeIcon.svg"
build_app "Codex" "com.clickyes.notifier.codex" "$ROOT_DIR/native/CodexIcon.svg"
