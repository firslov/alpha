#!/usr/bin/env bash
#
# alpha macOS installer:
#   curl -fsSL https://raw.githubusercontent.com/firslov/ashub/main/install.sh | bash

set -euo pipefail

REPO="firslov/ashub"
COS="https://legacy-release-0000000000.cos.ap-beijing.myqcloud.com"
APP="alpha.app"
LEGACY_APP="asHub.app"
TRANSITION_APP="Alpah.app"
BUNDLE_ID="com.ashub.app"
DEST="/Applications"

red()   { printf '\033[31m%s\033[0m\n' "$1"; }
green() { printf '\033[32m%s\033[0m\n' "$1"; }
bold()  { printf '\033[1m%s\033[0m\n' "$1"; }

fail() { red "error: $1" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "this installer is for macOS only."
# Apple Silicon ships -arm64, Intel ships -x64 (see electron-builder.yml mac.target).
case "$(uname -m)" in
  arm64)  ARCH="arm64" ;;
  x86_64) ARCH="x64" ;;
  *)      fail "unsupported CPU architecture: $(uname -m)" ;;
esac
command -v curl >/dev/null || fail "curl is required."
command -v unzip >/dev/null || fail "unzip is required."

tmp=$(mktemp -d "${TMPDIR:-/tmp}/ashub-download.XXXXXXXX") || fail "could not create a temporary download directory."
app_path="$DEST/$APP"
previous_path="$app_path"
stage=""
backup=""
installed=0
install_lock="$DEST/.asHub-install.lock"
lock_held=0

path_exists() { [ -e "$1" ] || [ -L "$1" ]; }

# A matching filename alone does not identify an installation of this app.
is_our_app() {
  local id
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  id=$(plutil -extract CFBundleIdentifier raw -expect string -o - -- "$1/Contents/Info.plist" 2>/dev/null) || return 1
  [ "$id" = "$BUNDLE_ID" ]
}

cleanup() {
  local status=$?
  trap - EXIT
  trap '' HUP INT TERM
  if [ -n "$stage" ]; then
    if [ "$installed" -eq 0 ] && path_exists "$backup"; then
      if path_exists "$previous_path" || ! mv "$backup" "$previous_path"; then
        red "error: could not restore the previous install; backup kept at $backup" >&2
        # Do not clean up the only known-good copy of the app.
        stage=""
        status=1
      fi
    fi
    if [ -n "$stage" ]; then rm -rf "$stage" || true; fi
  fi
  if [ "$lock_held" -eq 1 ]; then rmdir "$install_lock" || true; fi
  rm -rf "$tmp" || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

bold "Looking up the latest alpha release..."
expected_hash=""
# The public catalog advances only after every platform has been published.
# Fall back to GitHub only before the first COS-only publication, not on a
# partial transfer or a catalog that cannot be read or lacks this platform.
status=$(curl -sSL --max-time 30 --max-filesize 65536 -o "$tmp/catalog.json" \
  --proto '=https' --proto-redir '=https' -w '%{http_code}' "$COS/downloads.json") \
  || fail "could not fetch the published alpha catalog. Check your connection and try again."
case "$status" in
  200)
    command -v plutil >/dev/null && command -v shasum >/dev/null || fail "plutil and shasum are required."
    catalog_value() { plutil -extract "$1" raw -expect "$2" -o - -- "$tmp/catalog.json" 2>/dev/null; }
    version=$(catalog_value version string) || fail "invalid alpha catalog version."
    component='(0|[1-9][0-9]*)'
    [[ ${#version} -le 48 && $version =~ ^${component}\.${component}\.${component}$ ]] || fail "invalid alpha catalog version."
    count=$(catalog_value assets array) || fail "invalid alpha catalog asset list."
    [[ $count =~ ^[0-9]{1,2}$ && $count -le 24 ]] || fail "invalid alpha catalog asset list."
    name="asHub-$version-$ARCH.zip"
    for ((i=0; i<count; i++)); do
      key="assets.$i"
      [[ $(catalog_value "$key.os" string) = mac && $(catalog_value "$key.arch" string) = "$ARCH" && $(catalog_value "$key.ext" string) = zip ]] || continue
      [[ -z $expected_hash && $(catalog_value "$key.name" string) = "$name" && $(catalog_value "$key.url" string) = "$COS/$name" ]] \
        || fail "invalid or duplicate $ARCH ZIP record in the alpha catalog."
      expected_hash=$(catalog_value "$key.sha256" string) || fail "missing SHA-256 in the alpha catalog."
      [[ $expected_hash =~ ^[0-9a-f]{64}$ ]] || fail "invalid SHA-256 in the alpha catalog."
    done
    [ -n "$expected_hash" ] || fail "no ${ARCH} .zip asset found in the published alpha catalog."
    url="$COS/$name"
    ;;
  404)
    # Ignore partial output even when the transfer contains a matching URL.
    release=$(curl -fsSL --max-time 30 "https://api.github.com/repos/$REPO/releases/latest") \
      || fail "could not fetch the latest alpha release. Check your connection and try again."
    if matches=$(grep -o "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*-${ARCH}\.zip\"" <<< "$release"); then
      first=${matches%%$'\n'*}
      url=${first#*:}
      url=${url#*\"}
      url=${url%\"}
    else
      [ "$?" -eq 1 ] || fail "could not read asset URLs from the latest alpha release."
      fail "no ${ARCH} .zip asset found in the latest release."
    fi
    ;;
  *) fail "could not fetch the published alpha catalog (HTTP $status)." ;;
esac

bold "Downloading $(basename "$url")..."
curl -fSL --progress-bar "$url" -o "$tmp/ashub.zip" --proto '=https' --proto-redir '=https'
if [ -n "$expected_hash" ]; then
  actual=$(shasum -a 256 "$tmp/ashub.zip") || fail "could not verify the downloaded archive."
  [ "${actual%% *}" = "$expected_hash" ] || fail "downloaded archive SHA-256 mismatch."
fi

bold "Unpacking..."
unzip -q "$tmp/ashub.zip" -d "$tmp"
bundle="$tmp/$APP"
if ! path_exists "$bundle"; then bundle="$tmp/$TRANSITION_APP"; fi
if ! path_exists "$bundle"; then bundle="$tmp/$LEGACY_APP"; fi
[ -d "$bundle" ] && [ ! -L "$bundle" ] || fail "archive did not contain a supported application bundle."

bold "Installing to $app_path..."
# ditto preserves the bundle signature. Stage next to the destination so
# publishing the complete bundle uses a same-volume rename, not a copy.
stage=$(mktemp -d "$DEST/.asHub-install.XXXXXXXX") || fail "could not create an install staging directory in $DEST."
backup="$stage/previous-$APP"
if ! ditto "$bundle" "$stage/$APP" || [ ! -d "$stage/$APP" ]; then
  fail "could not copy $APP into the staging directory."
fi

is_our_app "$stage/$APP" || fail "staged app does not have the expected bundle identifier $BUNDLE_ID."

# The destination check, swap and rollback must have one owner. Without
# this lock, mv can report success by nesting the staged bundle in a bundle
# published by another installer just after our destination check.
lock_signal=0
trap 'lock_signal=129' HUP
trap 'lock_signal=130' INT
trap 'lock_signal=143' TERM
if mkdir "$install_lock" 2>/dev/null; then lock_held=1; fi
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
[ "$lock_signal" -eq 0 ] || exit "$lock_signal"
[ "$lock_held" -eq 1 ] || fail "could not lock $app_path. If another installation is running, wait and retry. If it was forcibly stopped, inspect $DEST for retained backups before clearing $install_lock."

# Prefer the current name. Migrate at most one older installation under
# the same lock and keep its original path for rollback.
if ! path_exists "$app_path"; then
  for candidate in "$DEST/$TRANSITION_APP" "$DEST/$LEGACY_APP"; do
    path_exists "$candidate" || continue
    # Keep an unmatched path for the refusal below if neither name is ours.
    previous_path="$candidate"
    if is_our_app "$candidate"; then break; fi
  done
fi
if path_exists "$previous_path"; then
  is_our_app "$previous_path" || fail "cannot confirm $previous_path belongs to $BUNDLE_ID; refusing to replace it."
  mv "$previous_path" "$backup" || fail "could not move the previous install aside."
fi
# Keep a pending signal from running cleanup until the rename outcome is
# known. The rename child also ignores these signals so a process-group
# interruption cannot hide a successful rename from its parent.
activation_signal=0
trap 'activation_signal=129' HUP
trap 'activation_signal=130' INT
trap 'activation_signal=143' TERM
if path_exists "$app_path" || ! (trap '' HUP INT TERM; exec mv "$stage/$APP" "$app_path"); then
  [ "$activation_signal" -eq 0 ] || exit "$activation_signal"
  fail "could not move the staged app to $app_path."
fi
installed=1

/usr/bin/xattr -dr com.apple.quarantine "$DEST/$APP" 2>/dev/null || true

trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if [ "$activation_signal" -ne 0 ]; then
  printf 'alpha was installed before the interruption: %s\n' "$app_path" >&2
  exit "$activation_signal"
fi

green "alpha installed to $DEST/$APP"
echo "Launch it from Spotlight or: open \"$DEST/$APP\""
