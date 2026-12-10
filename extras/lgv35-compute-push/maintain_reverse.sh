#!/usr/bin/env bash
# RETIRED (2026-12-11): the collector no longer rides an adb reverse. It pushes
# straight to the agent's HTTPS LAN port (https://<pc>:8766/api/push/compute
# with the webhook token; see nodes.json "endpoints"/"ca_file"), so no keeper
# is needed and the phone needs no Wi-Fi adb at all. This script is kept only
# so the old setup can be restored from git history; run it by hand with
# PHONEBOX_RESTORE_REVERSE=1 if you ever roll back. Do not run it as a service:
# it reconnects Wi-Fi adb and re-asserts reverse rules on every device, which
# is exactly the shared-server churn this deployment moved away from (other
# phones on the same adb server, e.g. for scrcpy, must stay untouched).
#
# Historical behaviour kept below: keep phone tcp:8799 -> PC tcp:8765 alive.
set -u
if [ "${PHONEBOX_RESTORE_REVERSE:-}" != "1" ]; then
  echo "maintain_reverse.sh is retired: the collector uses https://<pc>:8766 directly." >&2
  echo "Set PHONEBOX_RESTORE_REVERSE=1 to restore the old adb-reverse keeper." >&2
  exit 0
fi
: "${ADB:=adb}"

# Reuse the ssh alias so there is only one place that knows the phone's address.
WIFI_SERIAL="${WIFI_SERIAL:-}"
if [ -z "$WIFI_SERIAL" ]; then
  host=$(ssh -G lgv35 2>/dev/null | awk '/^hostname /{print $2; exit}')
  WIFI_SERIAL="${host:-192.168.100.252}:9999"
fi

while true; do
  "$ADB" connect "$WIFI_SERIAL" >/dev/null 2>&1 || true
  for device in $("$ADB" devices | awk 'NR>1 && $2=="device" {print $1}'); do
    "$ADB" -s "$device" reverse --remove tcp:8799 2>/dev/null || true
    "$ADB" -s "$device" reverse tcp:8799 tcp:8765 2>/dev/null || true
  done
  sleep 10
done
