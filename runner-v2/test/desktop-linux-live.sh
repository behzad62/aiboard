#!/usr/bin/env bash
# Run from the repository root on Linux with the GTK/AT-SPI runtime, Xvfb, metacity and csd-clipboard.
set -euo pipefail
if [[ ${1:-} != --isolated-session ]]; then
  exec dbus-run-session -- bash "$0" --isolated-session
fi

runtime=$(mktemp -d)
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait || true
  rm -rf -- "$runtime"
}
trap cleanup EXIT
unset WAYLAND_DISPLAY AT_SPI_BUS_ADDRESS
export XDG_RUNTIME_DIR="$runtime" XDG_SESSION_TYPE=x11 GIO_USE_VFS=local GDK_BACKEND=x11
export XAUTHORITY="$runtime/Xauthority"
touch "$XAUTHORITY"
# The cookie is display-independent here, since the server chooses its own unused display number.
xauth -f "$XAUTHORITY" add :0 . "$(mcookie)"
"${AIBOARD_XVFB:-Xvfb}" -auth "$XAUTHORITY" -displayfd 3 -screen 0 1000x700x24 -nolisten tcp \
  3>"$runtime/display" >"$runtime/xvfb.log" 2>&1 &
pids+=("$!")
for attempt in {1..80}; do
  [[ -s "$runtime/display" ]] && break
  kill -0 "${pids[0]}" 2>/dev/null || { cat "$runtime/xvfb.log"; exit 1; }
  sleep .05
done
export DISPLAY=":$(cat "$runtime/display")"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(xauth -f "$XAUTHORITY" list :0 | awk '{print $NF}')"
metacity --sm-disable >"$runtime/wm.log" 2>&1 &
pids+=("$!")
"${AIBOARD_CLIPBOARD_MANAGER:-/usr/libexec/csd-clipboard}" >"$runtime/clipboard.log" 2>&1 &
pids+=("$!")
/usr/bin/python3 -IB runner-v2/test/fixtures/desktop-linux-fixture.py >"$runtime/fixture.log" 2>&1 &
pids+=("$!")
for attempt in {1..60}; do
  wmctrl -l 2>/dev/null | grep -q 'AIBoard Linux desktop fixture' && break
  sleep .1
done
AIBOARD_LINUX_DESKTOP_LIVE=1 node --import tsx --test --test-concurrency=1 runner-v2/test/desktop-linux.test.ts || {
  cat "$runtime/"{xvfb,wm,clipboard,fixture}.log
  exit 1
}
