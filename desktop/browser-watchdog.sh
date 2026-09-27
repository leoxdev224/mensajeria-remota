#!/bin/bash
set -u

# If every Chromium app window is minimized, Openbox's empty black root window
# becomes visible. Restore one service without disturbing normal app switching.
while sleep 1; do
  mapfile -t window_ids < <(wmctrl -lx 2>/dev/null | awk 'tolower($0) ~ /chromium/ { print $1 }')
  [ "${#window_ids[@]}" -gt 0 ] || continue
  normal_window=''
  for window_id in "${window_ids[@]}"; do
    if xprop -id "$window_id" WM_STATE 2>/dev/null | grep -q 'Normal'; then
      normal_window="$window_id"
      break
    fi
  done
  if [ -z "$normal_window" ]; then wmctrl -ia "${window_ids[0]}" 2>/dev/null || true; fi
done
