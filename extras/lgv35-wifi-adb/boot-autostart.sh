#!/data/data/com.termux/files/usr/bin/sh
# Started at boot as the Termux user by /data/adb/service.d/99-phonebox.sh
# (via Termux's RUN_COMMAND service). Starts sshd and the compute collector.
# Install as ~/phonebox/boot-autostart.sh.
PREFIX=/data/data/com.termux/files/usr
HOME=/data/data/com.termux/files/home
export PREFIX HOME
export PATH="$PREFIX/bin:$PATH"
export LD_LIBRARY_PATH="$PREFIX/lib"
export TMPDIR="$PREFIX/tmp"
mkdir -p "$HOME/phonebox/logs"
exec >>"$HOME/phonebox/logs/boot-autostart.log" 2>&1
echo "=== $(date '+%F %T') boot-autostart ==="
"$PREFIX/bin/termux-wake-lock" 2>/dev/null || true
if ! "$PREFIX/bin/pgrep" -f "$PREFIX/bin/sshd" >/dev/null 2>&1; then
  "$PREFIX/bin/sshd" || true
fi
cd "$HOME/phonebox" || exit 1

# .pid survives reboots, but a PID may be reused by an unrelated process;
# only trust it when the process still runs our supervisor.
pid=$(cat .pid 2>/dev/null || true)
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null &&
   tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'run\.sh'; then
  echo "collector supervisor already running: $pid"
elif "$PREFIX/bin/pgrep" -f 'compute_push[.]py' >/dev/null 2>&1; then
  echo "collector process already running"
else
  rm -f .pid
  ./start.sh
  echo "start.sh rc=$?"
fi
