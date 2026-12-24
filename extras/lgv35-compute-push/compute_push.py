#!/usr/bin/env python3
"""PhoneBox compute-units collector for Termux.

Runs on an Android phone (Termux) and pushes CPU, memory, battery and temperature of
other machines into a PhoneBox agent:

    POST /api/push/compute?ttl=30
    {"v":1,"ts":1700000000,"nodes":[{"id":"loq","name":"Lenovo LOQ","online":true,...}]}

The agent keeps the last payload; the panel's <compute> widget reads it. Nothing is
polled on the computer itself, and no SSH server is needed on the phone.

Linux nodes are sampled over SSH with a single command per node: two /proc/stat reads
0.7 s apart for the CPU percentage, then memory, battery, thermal/hwmon sensors and
nvidia-smi. Android/Termux nodes report the same set: CPU comes from two /proc/stat
reads when the kernel lets us in, otherwise from summing `top`'s per-process %CPU
column — the top aggregate header reports a constant "800%idle" on many builds and is
therefore not trusted. On a non-rooted node the sandboxed `top` only sees the Termux
account's own processes (the programs launched over ssh), which is the deliberate
reference reading there. The local node, when the sandbox hides /proc/stat, probes the
phone through its own sshd over loopback, which runs outside the sandbox and reports
the whole system. Temperature falls back to the thermal service's live HAL block, then
the battery sensor, when the thermal zones are hidden. A field the machine cannot
report is null.

An Android node opted in with "shizuku": true is probed first through Shizuku's rish
(the ADB shell identity): /proc/stat and the power_supply sysfs then report the whole
system on phones whose Termux sandbox hides them (e.g. gt20 on Android 16). A failed
rish probe — Shizuku not running, not opened yet after a reboot, unauthorized, or
killed in the background — falls back to the plain Termux probe above and is retried
after a cooldown, so a dead Shizuku never stalls the round. The source that served a
node is reported as "src": "shizuku" or "termux".

Usage:
    python3 compute_push.py --once --dry-run     # print the payload, push nothing
    python3 compute_push.py --once               # collect and push once
    python3 compute_push.py --interval 5         # loop (default from nodes.json)

Only the Python standard library is used; it works in Termux without pip.
"""

import argparse
import concurrent.futures
import getpass
import json
import os
import re
import shutil
import signal
import ssl
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
LOGDIR = os.path.join(HERE, "logs")
LOGFILE = os.path.join(LOGDIR, "compute.log")
MAXLOG = 1_000_000  # rotate the log past ~1 MB, keeping two backups, so it never grows without bound
STOP = False


def rotate_log():
    try:
        if os.path.exists(LOGFILE) and os.path.getsize(LOGFILE) > MAXLOG:
            if os.path.exists(LOGFILE + ".1"):
                os.replace(LOGFILE + ".1", LOGFILE + ".2")
            os.replace(LOGFILE, LOGFILE + ".1")
    except OSError:
        pass


def log(msg):
    # write to our own rotating file (not stdout) so the supervisor never has to touch the same log and there is no
    # race between two writers; the supervisor keeps its own logs/supervisor.log for restarts and tracebacks only
    try:
        os.makedirs(LOGDIR, exist_ok=True)
    except OSError:
        pass
    rotate_log()
    try:
        with open(LOGFILE, "a", encoding="utf-8") as f:
            f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S} {msg}\n")
    except OSError:
        pass


def run(cmd, timeout=6, stdin=None):
    """Run a shell command locally, returning stdout+stderr (never raises)."""
    try:
        p = subprocess.run(cmd, shell=isinstance(cmd, str), input=stdin, capture_output=True,
                           text=True, timeout=timeout)
        return (p.stdout or "") + (p.stderr or "")
    except Exception as ex:
        return f"__ERROR__ {ex}"


# ------------------------------------------------------------------ sensor snippets
PWR = (
    '[ -e /sys/class/power_supply/AC/online ] && echo "AC:$(cat /sys/class/power_supply/AC/online 2>/dev/null)"; '
    '[ -e /sys/class/power_supply/ACAD/online ] && echo "AC:$(cat /sys/class/power_supply/ACAD/online 2>/dev/null)"; '
    '[ -e /sys/class/power_supply/ADP0/online ] && echo "AC:$(cat /sys/class/power_supply/ADP0/online 2>/dev/null)"; '
    '[ -e /sys/class/power_supply/ADP1/online ] && echo "AC:$(cat /sys/class/power_supply/ADP1/online 2>/dev/null)"; '
    '[ -e /sys/class/power_supply/BAT0/capacity ] && echo "BAT:$(cat /sys/class/power_supply/BAT0/capacity 2>/dev/null):$(cat /sys/class/power_supply/BAT0/status 2>/dev/null)"; '
    '[ -e /sys/class/power_supply/BAT1/capacity ] && echo "BAT:$(cat /sys/class/power_supply/BAT1/capacity 2>/dev/null):$(cat /sys/class/power_supply/BAT1/status 2>/dev/null)"; '
    'echo "USB:$(cat /sys/class/power_supply/usb/online 2>/dev/null)"'
)

TEMP = (
    'i=0; while [ $i -le 15 ]; do z=/sys/class/thermal/thermal_zone$i; '
    '[ -e $z/temp ] && echo "TZ:$(cat $z/type 2>/dev/null):$(cat $z/temp 2>/dev/null)"; i=$((i+1)); done; '
    'for f in /sys/class/hwmon/hwmon*/temp*_input; do [ -e "$f" ] && '
    'echo "HWN:$(cat $(dirname $f)/name 2>/dev/null):$(cat $f 2>/dev/null)"; done'
)

# nvidia-smi is surprisingly expensive: each invocation asks the kernel for several 2 MiB
# transparent huge pages. On a fragmented host (one that has been up for a while) those
# high-order allocations wake kswapd, which reclaims clean page cache — including the mmap'd
# weights of a local llama-server, whose decode speed then collapses from ~30 t/s to a few
# t/s. Probing the GPU every round is not worth that: cache the one-line answer per host for
# a minute (the key is per user, so shared /tmp hosts don't collide).
GPU_CACHE_SECONDS = 60

GPU = (
    'command -v nvidia-smi >/dev/null 2>&1 && { '
    'g="${TMPDIR:-/tmp}/.phonebox-gpu-$(id -u)"; '
    'if [ ! -s "$g" ] || [ "$(( $(date +%s) - $(stat -c %Y "$g" 2>/dev/null || echo 0) ))" -ge '
    + str(GPU_CACHE_SECONDS) + ' ]; then '
    'o=$(nvidia-smi --query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total '
    '--format=csv,noheader,nounits 2>/dev/null | head -n 1); '
    '[ -n "$o" ] || o=NOGPU; printf "%s\\n" "$o" > "$g"; '
    'fi; head -n 1 "$g"; } || echo NOGPU'
)

PWR_ANDROID = (
    'echo "USB:$(cat /sys/class/power_supply/usb/online 2>/dev/null)"; '
    'for d in battery BAT0; do [ -e /sys/class/power_supply/$d/capacity ] && '
    'echo "BTS:$(cat /sys/class/power_supply/$d/capacity 2>/dev/null):$(cat /sys/class/power_supply/$d/status 2>/dev/null)"; done; '
    'command -v termux-battery-status >/dev/null 2>&1 && termux-battery-status 2>/dev/null'
)

LINUX_CMD = (
    "cat /proc/stat | head -1; sleep 0.7; cat /proc/stat | head -1; "
    "echo ---MEM; head -3 /proc/meminfo; "
    "echo ---SYS; nproc; cat /proc/loadavg; cat /proc/uptime; "
    "echo ---PWR; " + PWR + "; "
    "echo ---TEMP; " + TEMP + "; "
    "echo ---GPU; " + GPU
)

# A /proc/stat two-read block (accurate when the kernel lets us in) plus a full
# `top -n 2` dump whose per-process %CPU we sum ourselves: on many Android builds the
# top aggregate header is broken (always ~100% idle), but the per-process column is fine.
STAT_BLOCK = "cat /proc/stat 2>/dev/null | head -1; sleep 0.7; cat /proc/stat 2>/dev/null | head -1"

ANDROID_CMD = (
    "echo ---HEAD; " + STAT_BLOCK + "; echo ---TOP; "
    "top -n 2 -d 1 -b 2>/dev/null; "
    "echo ---MEM; head -3 /proc/meminfo; "
    "echo ---SYS; nproc; "
    "echo ---PWR; " + PWR_ANDROID + "; "
    "echo ---TEMP; " + TEMP + "; "
    # Thermal zones are hidden from the app sandbox on some devices, but a few
    # still let an app-uid dump the thermal service (gt20 does; EMUI denies it).
    # Keep the section headers too: the dump lists a "Cached temperatures" block
    # that can sit frozen at boot values for hours, then the live "Current
    # temperatures from HAL" block; the parser needs both to tell them apart.
    "/system/bin/dumpsys thermalservice 2>/dev/null | grep -E \"temperatures(:| from)|mName=\""
)

# Shizuku path: the same section format, but executed on the phone through rish, i.e.
# as the ADB shell user (uid 2000) instead of the Termux sandbox. That unlocks
# /proc/stat (real whole-system CPU), the power_supply sysfs (battery level/status/
# temperature) and a full thermalservice dump. The inner script runs under Android's
# /system/bin/sh, so it must avoid anything the outer Termux shell would expand inside
# the double-quoted rish argument: no $() expansions, no embedded double quotes.
# Markers and labels use the fully-qualified /system/bin/echo (and id) rather than
# mksh builtins, and _shizuku_remote redirects the whole output to a file first:
# streaming it through rish reorders the chunks (binder forwarding plus mksh's
# buffered builtin echo), which would scramble every section.
ANDROID_SHIZUKU_INNER = (
    "/system/bin/echo ---SRC; /system/bin/echo SHIZUKU_OK; /system/bin/id -u; "
    "/system/bin/echo ---HEAD; cat /proc/stat 2>/dev/null | head -1; sleep 1; cat /proc/stat 2>/dev/null | head -1; "
    "/system/bin/echo ---MEM; head -3 /proc/meminfo; "
    "/system/bin/echo ---SYS; grep -c ^processor /proc/cpuinfo 2>/dev/null; "
    "/system/bin/echo ---PWR; /system/bin/echo CAP; cat /sys/class/power_supply/battery/capacity 2>/dev/null; "
    "/system/bin/echo STATUS; cat /sys/class/power_supply/battery/status 2>/dev/null; "
    "/system/bin/echo TEMPB; cat /sys/class/power_supply/battery/temp 2>/dev/null; "
    "/system/bin/echo ---TEMP; /system/bin/dumpsys thermalservice 2>/dev/null"
)

TEMP_PREFS = ("x86_pkg", "k10temp", "coretemp", "cpu", "core", "pkg", "acpi", "soc", "tsens", "therm")


# ------------------------------------------------------------------ parsers
def split_sections(out):
    marks = {"HEAD", "MEM", "SYS", "PWR", "TEMP", "GPU", "SRC"}
    parts, cur, buf = {}, "HEAD", []
    for line in out.splitlines():
        tag = line.strip()
        if tag.startswith("---") and tag[3:] in marks:
            parts[cur] = "\n".join(buf)
            cur, buf = tag[3:], []
        else:
            buf.append(line)
    parts[cur] = "\n".join(buf)
    return parts


def cpu_pair(head):
    rows = [ln.split() for ln in head.splitlines() if ln.startswith("cpu ")]
    if len(rows) < 2:
        return None
    try:
        a = [int(x) for x in rows[0][1:9]]
        b = [int(x) for x in rows[1][1:9]]
        idle = (b[3] + b[4]) - (a[3] + a[4])
        total = sum(b) - sum(a)
        if total <= 0:
            return None
        return max(0.0, min(100.0, 100.0 - idle * 100.0 / total))
    except Exception:
        return None


# States toybox `top` puts in the S (state) column, right before the per-process %CPU.
_TOP_STATES = frozenset("RSDIZTW")


def cpu_from_top(out):
    """Total CPU use across all cores from a toybox/busybox `top -n N -b` dump.

    The aggregate header line is unreliable on many Android builds (it reports ~100%
    idle even under load), so we sum the per-process %CPU column of the LAST sample
    instead. On a non-rooted node whose shell runs in the Termux sandbox, that view
    holds the account's own processes — the programs launched over ssh — so the sum
    is a deliberate reference reading of this workload rather than the whole system
    (better than nothing by design). Returns 0..100 (a value past a core's speed is
    possible on multi-core), or None when top gave us nothing we could read.
    """
    blocks, cur = [], []
    for ln in out.splitlines():
        # an aggregate line looks like "800%cpu   0%user ... 800%idle ..."
        if "%cpu" in ln and "%idle" in ln:
            blocks.append(cur); cur = []
        else:
            cur.append(ln)
    if cur:
        blocks.append(cur)
    if not blocks:
        return None
    total = 0.0
    got = False
    for ln in blocks[-1]:
        toks = ln.split()
        for i, t in enumerate(toks):
            if t in _TOP_STATES and i + 1 < len(toks):
                try:
                    pct = float(toks[i + 1])
                except ValueError:
                    break
                if pct > 0:
                    total += pct
                    got = True
                break
    return max(0.0, min(100.0, total)) if got else None


def cpu_from_head(head):
    """CPU % for one node: /proc/stat two reads when readable (accurate), else top."""
    stat = [ln for ln in head.splitlines()
            if ln.startswith("cpu ") and re.search(r"\d+", ln.split(" ", 1)[1])]
    if len(stat) >= 2:
        return cpu_pair("\n".join(stat[:2]))
    return cpu_from_top(head)


def cpu_stat_local():
    """CPU % from /proc/stat, read twice on the local machine (works in Termux as the
    owning user). None if /proc/stat is not readable here (some Android sandboxes hide
    it); callers then fall back to top."""
    try:
        with open("/proc/stat", encoding="utf-8", errors="ignore") as f:
            a = [int(x) for x in f.read().splitlines()[0].split()[1:9]]
        time.sleep(0.5)
        with open("/proc/stat", encoding="utf-8", errors="ignore") as f:
            b = [int(x) for x in f.read().splitlines()[0].split()[1:9]]
    except Exception:
        return None
    idle = (b[3] + b[4]) - (a[3] + a[4])
    total = sum(b) - sum(a)
    if total <= 0:
        return None
    return max(0.0, min(100.0, 100.0 - idle * 100.0 / total))


def meminfo(text):
    total = avail = None
    for line in text.splitlines():
        if line.startswith("MemTotal:"):
            m = re.search(r"\d+", line)
            if m:
                total = int(m.group())
        elif line.startswith("MemAvailable:"):
            m = re.search(r"\d+", line)
            if m:
                avail = int(m.group())
    if not total:
        return None, None
    used = total - (avail if avail is not None else 0)
    return round(used / 1024), round(total / 1024)


def system_info(text):
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    cores = load = uptime = None
    for ln in lines:
        if cores is None and re.fullmatch(r"\d+", ln):
            cores = int(ln)
        elif load is None and re.fullmatch(r"[\d.]+ [\d.]+ [\d.]+ \S+ \S+", ln):
            load = float(ln.split()[0])
        elif uptime is None and re.fullmatch(r"[\d.]+ [\d.]+", ln):
            uptime = int(float(ln.split()[0]))
    return cores, load, uptime


def parse_battery(text):
    pct = state = None
    ac = False
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith(("AC:", "USB:")):
            val = line.split(":", 1)[1].strip()
            if val == "1":
                ac = True
        elif line.startswith(("BAT:", "BTS:")):
            bits = line.split(":")
            if len(bits) >= 2:
                m = re.search(r"\d+", bits[1])
                if m and pct is None and 0 <= int(m.group()) <= 100:
                    pct = int(m.group())
            if len(bits) >= 3 and bits[2].strip() in ("Charging", "Full"):
                ac = True
                state = bits[2].strip()
            elif len(bits) >= 3 and bits[2].strip():
                state = bits[2].strip()
    m = re.search(r'"percentage":\s*(\d+)', text)
    if m:
        pct = int(m.group(1))
    m = re.search(r'"plugged":\s*"([A-Z_]+)"', text)
    if m:
        if m.group(1) != "UNPLUGGED":
            ac = True
            state = "Charging"
        else:
            state = "Discharging"
    return pct, (state or ("AC" if ac else None)), ac


def parse_battery_shizuku(text):
    """(pct, state, ac, battery temp °C) from the labelled sysfs lines of the Shizuku
    probe's PWR section (CAP/STATUS/TEMPB each followed by its value), else Nones."""
    vals, cur = {}, None
    for raw in (text or "").splitlines():
        line = raw.strip()
        if line in ("CAP", "STATUS", "TEMPB"):
            cur = line
            continue
        if cur and line:
            vals[cur] = line
            cur = None
    pct = None
    m = re.search(r"\d+", vals.get("CAP", ""))
    if m and 0 <= int(m.group()) <= 100:
        pct = int(m.group())
    state = vals.get("STATUS") or None
    bat_temp = temp_c(vals["TEMPB"]) if vals.get("TEMPB") else None
    return pct, state, state in ("Charging", "Full"), (round(bat_temp) if bat_temp is not None else None)


def temp_c(raw):
    try:
        v = float(raw)
    except Exception:
        return None
    if v > 1000:
        v /= 1000.0
    elif v > 150:
        v /= 10.0
    return v if 0 < v < 125 else None


def parse_temp(text):
    zones = []
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("TZ:"):
            bits = line.split(":", 2)
            if len(bits) == 3:
                v = temp_c(bits[2])
                if v is not None:
                    zones.append((bits[1].lower(), v))
        elif line.startswith("HWN:"):
            bits = line.split(":", 2)
            if len(bits) == 3:
                v = temp_c(bits[2])
                if v is not None:
                    zones.append((bits[1].lower(), v))
    for pref in TEMP_PREFS:
        for kind, v in zones:
            if pref in kind:
                return round(v)
    return round(zones[0][1]) if zones else None


def dumpsys_temp(text):
    """SoC temperature parsed from `dumpsys thermalservice` output, else None.

    Devices that hide the thermal sysfs from the app sandbox sometimes still
    allow an app-uid dump of the thermal service (gt20 lists real CPU/SOC/SKIN
    entries; EMUI denies the dump). Same preference order as parse_temp.

    The dump carries the readings twice: a "Cached temperatures" block the
    service only refreshes when something asks for it — which can leave it
    frozen at boot values for hours (gt20 sat at a flat 75.2 °C there) — and
    the live "Current temperatures from HAL" block. Take the live one; fall
    back to the cache only on builds that dump no live block.
    """
    live, cached = [], []
    section = cached
    for line in (text or "").splitlines():
        if "Current temperatures from HAL" in line:
            section = live
        elif "Cached temperatures" in line:
            section = cached
        m = re.search(r"mValue=([\d.]+).*?mName=([A-Za-z_]+)", line)
        if not m:
            continue
        v = temp_c(m.group(1))
        if v is not None:
            section.append((m.group(2).lower(), v))
    for zones in (live, cached):
        for pref in TEMP_PREFS:
            for kind, v in zones:
                if pref in kind:
                    return round(v)
        if zones:
            return round(zones[0][1])
    return None


def battery_temp_c(text):
    """Battery temperature (°C) from termux-battery-status JSON, else None.

    Phones that hide the thermal zones and power_supply sysfs from the app
    sandbox (Android 12+, EMUI) still report this through the battery API: an
    indirect but real device temperature, better than nothing.
    """
    m = re.search(r'"temperature":\s*([\d.]+)', text or "")
    v = temp_c(m.group(1)) if m else None
    return round(v) if v is not None else None


def parse_gpu(text):
    line = (text.strip().splitlines() or [""])[0]
    if not line or "NOGPU" in line or "Not Supported" in line or "N/A" in line:
        return None
    nums = []
    for cell in [c.strip() for c in line.split(",")][:4]:
        m = re.search(r"[\d.]+", cell)
        nums.append(float(m.group()) if m else None)
    if len(nums) < 4 or nums[0] is None:
        return None
    return {"gpu": round(nums[0]), "gpu_temp": round(nums[1]) if nums[1] is not None else None,
            "gpu_mem_used": round(nums[2]) if nums[2] is not None else None,
            "gpu_mem_total": round(nums[3]) if nums[3] is not None else None}


def ping_ms(host):
    if not host:
        return None
    out = run(["ping", "-c", "1", "-W", "1", "-q", host], timeout=3)
    m = re.search(r"time[=<]([\d.]+)\s*ms", out) or re.search(r"rtt min/avg/max/mdev = [\d.]+/([\d.]+)/", out)
    return round(float(m.group(1))) if m else None


# ------------------------------------------------------------------ probes
def ssh(node, remote, timeout=7):
    key = os.path.expanduser(node.get("key") or "~/.ssh/id_compute")
    cmd = [
        "ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=2",
        "-o", "StrictHostKeyChecking=accept-new", "-o", "LogLevel=ERROR",
        "-o", "ControlMaster=auto", "-o", f"ControlPath={HERE}/.ssh-%r@%h:%p",
        "-o", "ControlPersist=120", "-p", str(node.get("port", 22)),
    ]
    if os.path.exists(key):
        cmd += ["-i", key]
    cmd.append(f"{node.get('user', 'root')}@{node['host']}")
    cmd.append(remote)
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return (p.stdout or "") + (p.stderr or "")
    except Exception:
        return None


def probe_linux(node):
    out = ssh(node, LINUX_CMD)
    if not out:
        return {"online": False}
    sec = split_sections(out)
    cpu = cpu_pair(sec.get("HEAD", ""))
    used, total = meminfo(sec.get("MEM", ""))
    cores, load, uptime = system_info(sec.get("SYS", ""))
    bat, state, ac = parse_battery(sec.get("PWR", ""))
    res = {
        "online": cpu is not None or total is not None,
        "cpu": None if cpu is None else round(cpu, 1),
        "cores": cores, "load": load, "uptime": uptime,
        "ram_used": used, "ram_total": total,
        "bat": bat, "bat_state": state, "ac": ac,
        "temp": parse_temp(sec.get("TEMP", "")),
    }
    gpu = parse_gpu(sec.get("GPU", ""))
    if gpu:
        res.update(gpu)
    return res


_SHIZUKU_COOLDOWN_S = 60
_shizuku_state = {}


def _shizuku_remote(node):
    """The remote command for the Shizuku probe: run ANDROID_SHIZUKU_INNER through the
    node's rish launcher (default $HOME/rish in its Termux), guarded by timeout(1) so a
    dead Shizuku cannot stall the round — rish's own request timeout is slow, and the
    fallback below is cheaper than waiting for it every round.

    The inner script redirects its stdout to a temp file on the phone and the Termux
    shell cats that file after rish exits. Streaming the output through rish itself is
    not an option: the Shizuku server forwards stdout in binder chunks that arrive
    reordered (section markers show up hundreds of bytes late), which would scramble
    the section format. A regular file written by one sequential shell process cannot
    reorder."""
    rish = node.get("rish") or "$HOME/rish"
    app = node.get("rish_app") or "com.termux"
    return (
        f"F=/data/local/tmp/phonebox-probe.$$.txt; "
        f'RISH_APPLICATION_ID={app} timeout 10 {rish} -c "exec >$F 2>&1; {ANDROID_SHIZUKU_INNER}"; '
        f"cat $F 2>/dev/null; rm -f $F"
    )


def probe_android_shizuku(node):
    """Whole-system probe over rish (ADB shell identity). Returns the node dict with
    src="shizuku", or None when rish is unavailable or its output does not validate
    (marker + uid 2000 + a CPU pair + memory) — callers then fall back to Termux."""
    out = ssh(node, _shizuku_remote(node), timeout=14)
    if not out:
        return None
    sec = split_sections(out)
    src = sec.get("SRC", "")
    if "SHIZUKU_OK" not in src or not re.search(r"(^|\n)2000\s*(\n|$)", src):
        return None
    cpu = cpu_pair(sec.get("HEAD", ""))
    used, total = meminfo(sec.get("MEM", ""))
    if cpu is None or total is None:
        return None
    cores, _, _ = system_info(sec.get("SYS", ""))
    bat, state, ac, bat_temp = parse_battery_shizuku(sec.get("PWR", ""))
    temp = dumpsys_temp(sec.get("TEMP", ""))  # CPU temperature, live HAL block preferred
    if temp is None:
        temp = bat_temp
    return {
        "online": True,
        "cpu": round(cpu, 1),
        "cores": cores, "load": None, "uptime": None,
        "ram_used": used, "ram_total": total,
        "bat": bat, "bat_state": state, "ac": ac,
        "temp": temp,
        "src": "shizuku",
    }


def probe_android(node):
    """Android probe with the Shizuku path in front for opted-in nodes: rish first,
    the plain Termux probe (_probe_android_termux) as the fallback. A failed rish
    probe puts the node on cooldown so a Shizuku that was killed in the background or
    not opened after a reboot is retried at most once a minute instead of every round
    (and its authorization dialog is not re-triggered every few seconds)."""
    if not node.get("shizuku"):
        return _probe_android_termux(node)
    nid = node.get("id") or node.get("name") or node.get("host")
    st = _shizuku_state.setdefault(nid, {"next": 0.0, "src": None})
    if time.monotonic() >= st["next"]:
        res = probe_android_shizuku(node)
        if res is not None:
            if st["src"] != "shizuku":
                log(f"{nid}: shizuku (rish) probe ok")
            st["src"] = "shizuku"
            st["next"] = 0.0
            return res
        st["next"] = time.monotonic() + _SHIZUKU_COOLDOWN_S
        if st["src"] != "termux":
            log(f"{nid}: shizuku (rish) probe failed; termux fallback for {_SHIZUKU_COOLDOWN_S}s")
        st["src"] = "termux"
    res = _probe_android_termux(node)
    if isinstance(res, dict):
        res["src"] = "termux"
    return res


def _probe_android_termux(node):
    out = ssh(node, ANDROID_CMD, timeout=12)
    if not out:
        return {"online": False}
    sec = split_sections(out)
    used, total = meminfo(sec.get("MEM", ""))
    cores, _, _ = system_info(sec.get("SYS", ""))
    bat, state, ac = parse_battery(sec.get("PWR", ""))
    cpu = cpu_from_head(sec.get("HEAD", ""))
    temp = parse_temp(sec.get("TEMP", ""))
    if temp is None:  # thermal sysfs hidden from the sandbox: try the thermal service
        temp = dumpsys_temp(sec.get("TEMP", ""))
    if temp is None:  # and no service dump either: the battery sensor still answers
        temp = battery_temp_c(sec.get("PWR", ""))
    return {
        "online": total is not None,
        # Android may hide /proc/stat (then top's per-process sum is used); the load
        # field is unused by the widget, `cpu` (0..100) is what gets displayed.
        "cpu": None if cpu is None else round(cpu, 1),
        "cores": cores, "load": None, "uptime": None,
        "ram_used": used, "ram_total": total,
        "bat": bat, "bat_state": state, "ac": ac,
        "temp": temp,
    }


# This phone's own sshd (Termux openssh; when started through a Magisk service it
# runs outside the app sandbox) is reachable over loopback. Its /proc/stat covers the
# whole system and termux-battery-status works in a login shell, so it is the local
# node's fallback when the sandbox hides /proc/stat. Port 8022 unless overridden.
LOCAL_SSH_PORT = int(os.environ.get("PHONEBOX_LOCAL_SSH_PORT") or 8022)


def probe_loopback():
    """(cpu, bat, state, ac, battery temp °C) for this phone via its own sshd
    over loopback; None when sshd is unreachable or refuses the key."""
    try:
        out = ssh({"host": "127.0.0.1", "port": LOCAL_SSH_PORT, "user": getpass.getuser()},
                  "echo ---HEAD; " + STAT_BLOCK + "; echo ---PWR; " + PWR_ANDROID, timeout=8)
    except Exception:
        return None
    if not out:
        return None
    sec = split_sections(out)
    cpu = cpu_pair(sec.get("HEAD", ""))
    bat, state, ac = parse_battery(sec.get("PWR", ""))
    return cpu, bat, state, ac, battery_temp_c(sec.get("PWR", ""))


def probe_local(node):
    used, total = meminfo(open("/proc/meminfo", encoding="utf-8", errors="ignore").read())
    bat_text = run("termux-battery-status", timeout=8) if shutil.which("termux-battery-status") else ""
    bat, state, ac = parse_battery(bat_text)
    zones = []
    for base in ("/sys/class/thermal",):
        try:
            for name in os.listdir(base):
                if not name.startswith("thermal_zone"):
                    continue
                d = os.path.join(base, name)
                try:
                    t = open(os.path.join(d, "temp"), encoding="utf-8").read().strip()
                    kind = open(os.path.join(d, "type"), encoding="utf-8").read().strip()
                except OSError:
                    continue
                zones.append(f"TZ:{kind}:{t}")
        except OSError:
            pass
    cpu = cpu_stat_local()
    temp = parse_temp("\n".join(zones))
    if temp is None:  # sensors hidden from the sandbox: the battery sensor still answers
        temp = battery_temp_c(bat_text)
    if cpu is None:
        # Sandboxed here (the Termux app on Android 12+ hides /proc/stat, and top
        # would only see this app's own processes): probe the phone through its own
        # sshd over loopback, which runs outside the sandbox and reports the whole
        # system. It also fills in the battery, which termux-battery-status cannot
        # deliver to this detached process.
        lb = probe_loopback()
        if lb is not None:
            cpu, lb_bat, lb_state, lb_ac, lb_temp = lb
            if bat is None:
                bat, state, ac = lb_bat, lb_state, lb_ac
            if temp is None:
                temp = lb_temp
    return {
        "online": True,
        "cpu": None if cpu is None else round(cpu, 1),
        "cores": os.cpu_count(),
        "load": None, "uptime": None,
        "ram_used": used, "ram_total": total,
        "bat": bat, "bat_state": state, "ac": ac,
        "temp": temp,
    }


def probe(node):
    kind = node.get("kind", "linux")
    try:
        res = probe_local(node) if node.get("local") else (probe_android(node) if kind == "android" else probe_linux(node))
    except Exception as ex:
        res = {"online": False, "error": str(ex)}
    if node.get("local"):
        res["ping"] = None
    else:
        res["ping"] = ping_ms(node.get("ping") or node.get("host"))
    res["id"] = node.get("id") or node.get("name")
    res["name"] = node.get("name") or node.get("id")
    res["kind"] = kind
    res["local"] = bool(node.get("local"))
    return res


def collect(nodes):
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(nodes))) as ex:
        return list(ex.map(probe, nodes))


# ------------------------------------------------------------------ push
def read_token(cfg):
    path = os.path.expanduser(cfg.get("token_file") or "~/.config/phonebox-compute/token")
    try:
        return open(path, encoding="utf-8").read().strip()
    except OSError:
        return None


def post(url, body, token, timeout=3, ca_file=None):
    headers = {"Content-Type": "application/json", "User-Agent": "phonebox-compute/1"}
    host = urllib.parse.urlparse(url).hostname or ""
    if token and host not in ("127.0.0.1", "localhost", "::1"):
        headers["Authorization"] = "Bearer " + token
    ctx = None
    if url.startswith("https:"):
        # The agent's LAN certificate is self-signed for this PC only, so pin it when a ca_file is configured
        # (export the agent's public cert, e.g. from its lan-cert.pfx). Hostname checks stay off: the cert carries
        # no SAN for the LAN address, and trusting exactly that one certificate is the pin.
        ctx = ssl.create_default_context(cafile=os.path.expanduser(ca_file)) if ca_file else ssl._create_unverified_context()
        ctx.check_hostname = False
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
        return r.status


def push(payload, cfg, state):
    body = json.dumps(payload, separators=(",", ":")).encode()
    endpoints = cfg.get("endpoints") or ["http://127.0.0.1:8765"]
    ttl = int(cfg.get("ttl", 30))
    token = read_token(cfg)
    order = endpoints[state.get("good", 0):] + endpoints[:state.get("good", 0)]
    last = None
    for base in order:
        url = base.rstrip("/") + f"/api/push/compute?ttl={ttl}"
        try:
            code = post(url, body, token, ca_file=cfg.get("ca_file"))
            state["good"] = endpoints.index(base)
            return True, f"{base} ({code})"
        except Exception as ex:
            last = f"{base}: {ex}"
    return False, last


# ------------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser(description="Push compute-node stats into a PhoneBox agent.")
    ap.add_argument("--config", default=os.path.join(HERE, "nodes.json"))
    ap.add_argument("--interval", type=float, default=None, help="seconds between rounds (default: nodes.json)")
    ap.add_argument("--once", action="store_true", help="one round, then exit")
    ap.add_argument("--dry-run", action="store_true", help="print the payload instead of pushing it")
    args = ap.parse_args()

    with open(args.config, encoding="utf-8") as f:
        cfg = json.load(f)
    nodes = [n for n in cfg.get("nodes", []) if n.get("enabled", True)]
    interval = args.interval if args.interval is not None else float(cfg.get("interval", 5))
    state = {"good": 0, "fail": 0}

    def stop(*_):
        # raise so the in-flight time.sleep() is interrupted now instead of being retried for the whole backoff
        # (PEP 475); the collector must stop promptly when run.sh is told to shut down
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    backoff = 0.0
    nodes_out = []
    while True:
        t0 = time.time()
        try:
            nodes_out = collect(nodes)
            payload = {"v": 1, "ts": int(time.time()), "nodes": nodes_out}
            online = sum(1 for n in nodes_out if n.get("online"))
            if args.dry_run:
                print(json.dumps(payload, indent=2, ensure_ascii=False))
            else:
                ok, detail = push(payload, cfg, state)
                if ok:
                    state["fail"] = 0
                    if backoff:
                        log(f"recovered -> {detail}")
                    backoff = 0.0
                    log(f"{online}/{len(nodes_out)} online -> {detail}")
                else:
                    state["fail"] += 1
                    # back off (capped) while the PC or the endpoint is away, so we do not hammer failing
                    # USB/Wi-Fi connect attempts every few seconds
                    backoff = min(60.0, backoff + interval if backoff else interval)
                    # one line a minute is enough while the phone is on a charger or the PC is off
                    if state["fail"] == 1 or state["fail"] % 12 == 0:
                        log(f"{online}/{len(nodes_out)} online, push failed: {detail}")
        except Exception as ex:
            # one bad round (a bad node, a network hiccup) must never kill the collector
            log(f"round error: {ex!r}")
        if args.once:
            return 0 if nodes_out and any(n.get("online") for n in nodes_out) else 1
        time.sleep(backoff if backoff else max(0.2, interval - (time.time() - t0)))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        # a fatal error (bad config, etc.) should be visible in the log, not silently vanish
        log(f"fatal: {traceback.format_exc()}")
        sys.exit(1)
