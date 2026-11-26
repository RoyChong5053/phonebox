#!/usr/bin/env bash
# Keep the compute collector's adb reverse alive:
#     phone tcp:8799  ->  PC tcp:8765
# i.e. 127.0.0.1:8799 on the phone reaches this agent's no-auth local HTTP port.
#
# adb wipes EVERY reverse rule on each USB (re)connect, and the agent only re-asserts
# its own panel reverse (tcp:8765) — it does not know about the collector's port. So we
# re-assert the collector's reverse on a short cadence. This is a PC-side keeper: adb is
# controlled by the computer over USB, the phone itself has no adb.
#
# Safe no-ops when the phone is not connected (adb just fails and we sleep).
set -u
: "${ADB:=adb}"
while true; do
  "$ADB" reverse --remove tcp:8799 2>/dev/null || true
  "$ADB" reverse tcp:8799 tcp:8765 2>/dev/null || true
  sleep 10
done
