#!/data/data/com.termux/files/usr/bin/bash
# PhoneBox compute collector supervisor: keeps compute_push.py running and restarts
# it if it exits, with a wake lock so Android does not freeze Termux while charging.
set -u
cd "$(dirname "$0")" || exit 1
mkdir -p logs
termux-wake-lock 2>/dev/null || true
child=0
cleanup() {
  [ "$child" != 0 ] && kill "$child" 2>/dev/null
  termux-wake-unlock 2>/dev/null || true
  exit 0
}
trap cleanup TERM INT HUP
while :; do
  # compute_push.py owns logs/compute.log (its own rotating file); here we only keep the supervisor's own status
  # and any uncaught traceback, so two processes never write the same file
  python3 compute_push.py "$@" 2>> logs/supervisor.log &
  child=$!
  wait "$child"
  rc=$?
  echo "$(date '+%F %T') collector exited ($rc), restarting in 10s" >> logs/supervisor.log
  sleep 10
done
