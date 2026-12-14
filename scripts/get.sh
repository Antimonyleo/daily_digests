#!/bin/sh
# Install DailyDigest on macOS or Linux with one line in Terminal:
#
#   curl -LsSf https://raw.githubusercontent.com/Antimonyleo/daily_digests/main/scripts/get.sh | sh
#
# (no curl? use:  wget -qO- https://raw.githubusercontent.com/Antimonyleo/daily_digests/main/scripts/get.sh | sh)
#
# It puts DailyDigest in ~/DailyDigest, adds a "DailyDigest" launcher to your
# Applications (macOS) or app menu (Linux), and opens it in your browser.
# Running it again just starts DailyDigest; your reading data is never touched.
set -eu

DEST="${DAILYDIGEST_HOME:-$HOME/DailyDigest}"
ARCHIVE="${DAILYDIGEST_ARCHIVE:-https://codeload.github.com/Antimonyleo/daily_digests/tar.gz/refs/heads/main}"

say() { printf '\n==> %s\n' "$1"; }
fetch() {  # fetch URL-or-local-path FILE, with whichever downloader this computer has
  if [ -f "$1" ]; then cp "$1" "$2"
  elif command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else echo "DailyDigest needs curl or wget to download itself." >&2; exit 1; fi
}

if [ -f "$DEST/pyproject.toml" ]; then
  say "DailyDigest is already in $DEST"
else
  if [ -d "$DEST" ] && [ -n "$(ls -A "$DEST" 2>/dev/null)" ]; then
    echo "$DEST already exists and is not DailyDigest. Move it, or choose another folder:" >&2
    echo "  DAILYDIGEST_HOME=\$HOME/Apps/DailyDigest sh get.sh" >&2
    exit 1
  fi
  say "Downloading DailyDigest into $DEST"
  tmp="$(mktemp -d)"
  fetch "$ARCHIVE" "$tmp/dailydigest.tar.gz"
  mkdir -p "$DEST"
  tar -xzf "$tmp/dailydigest.tar.gz" -C "$DEST" --strip-components=1
  rm -rf "$tmp"
fi

# uv runs DailyDigest's Python; it installs into your home folder, no admin rights.
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if ! command -v uv >/dev/null 2>&1; then
  say "Installing uv, the Python tool DailyDigest runs on (one time)"
  tmp="$(mktemp -d)"
  fetch https://astral.sh/uv/install.sh "$tmp/uv-install.sh"
  if ! sh "$tmp/uv-install.sh" --quiet >"$tmp/uv-install.log" 2>&1; then
    cat "$tmp/uv-install.log" >&2
    echo "Installing uv failed. Check your internet connection and run the same line again." >&2
    exit 1
  fi
  rm -rf "$tmp"
fi

say "Adding a DailyDigest launcher"
case "$(uname -s)" in
  Darwin)
    app="$HOME/Applications/DailyDigest.app"
    mkdir -p "$app/Contents/MacOS"
    cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>DailyDigest</string>
  <key>CFBundleIdentifier</key><string>io.github.antimonyleo.dailydigest</string>
  <key>CFBundleExecutable</key><string>DailyDigest</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
    # Opens a Terminal window that runs DailyDigest; closing it stops DailyDigest.
    printf '#!/bin/sh\nopen -a Terminal "%s/scripts/DailyDigest.command"\n' "$DEST" > "$app/Contents/MacOS/DailyDigest"
    chmod +x "$app/Contents/MacOS/DailyDigest"
    echo "Open it any time from Applications > DailyDigest."
    ;;
  *)
    apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    mkdir -p "$apps"
    cat > "$apps/dailydigest.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=DailyDigest
Comment=Your daily research digest
Exec="$DEST/scripts/start.sh"
Terminal=true
Categories=Education;Science;
DESKTOP
    echo "Open it any time from your app menu: DailyDigest."
    ;;
esac

say "Starting DailyDigest. It opens in your browser at http://127.0.0.1:8765"
echo "Keep this window open while you use it; close it to stop DailyDigest."
exec "$DEST/scripts/start.sh"
