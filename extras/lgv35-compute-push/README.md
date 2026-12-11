# Compute-units collector for Termux

Pushes CPU, memory, battery and temperature of several machines into a PhoneBox agent, so the panel's
**Compute units** widget can show them. The collection runs on an Android phone in Termux — the computer that
runs the agent is not polled and does no extra work beyond storing the last JSON payload.

```
phone (Termux)  --ssh-->  Linux / Android nodes
      |
      |  POST /api/push/compute?ttl=30   (https://<agent>:8766 + webhook token; adb reverse only as a legacy fallback,
      |                                   see "PC-side reverse keeper" below)
      v
PhoneBox agent (PC)  --/api/push-->  <compute> widget
```

Only the Python standard library is used; nothing has to be installed with pip.

## Requirements

- Termux with `openssh` (`pkg install openssh`), `python` and `ping`.
- `termux-api` for `termux-battery-status` on Android nodes (the phone that collects and any Android node).
- SSH access from the collecting phone to the nodes (a key in each node's `authorized_keys`).
- For the **local** node's CPU: the collecting phone's own sshd running and `~/.ssh/id_compute.pub`
  in its own `~/.ssh/authorized_keys` — the sandbox hides `/proc/stat` there, so the collector
  probes the phone through its own sshd over loopback (see Limits).
- The PhoneBox agent running on the computer with its Wi-Fi mode enabled (HTTPS LAN port, default 8766). USB/`adb reverse` is not needed.

## Setup

```sh
mkdir -p ~/phonebox && cd ~/phonebox
# copy compute_push.py, nodes.json, run.sh, start.sh, stop.sh here
chmod +x run.sh start.sh stop.sh

# one key for the collector, then add id_compute.pub to every node
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_compute -C phonebox-compute
cat ~/.ssh/id_compute.pub
```

Copy `nodes.example.json` to `nodes.json` and edit the hosts:

| field | meaning |
|---|---|
| `id`, `name` | shown in the widget (`name` is optional) |
| `host`, `user`, `port` | SSH target |
| `kind` | `linux` (CPU from `/proc/stat`) or `android` (memory/battery/temperature, plus CPU when readable) |
| `local: true` | probe the phone itself, no SSH |
| `key` | private key (default `~/.ssh/id_compute`) |
| `ping` | address to ping for latency (defaults to `host`) |
| `shizuku: true` | Android only: probe through Shizuku's `rish` first (ADB shell identity), Termux probe as fallback. Optional `rish` (launcher path, default `~/rish`) and `rish_app` (terminal package id, default `com.termux`) fields tune it |
| `enabled: false` | keep the entry but do not collect it |

Top-level settings:

- `interval` seconds between rounds (default 5).
- `ttl` seconds the agent keeps the value; after that the widget shows "no data" (default 30).
- `endpoints` tried in order. Put the agent's Wi-Fi HTTPS endpoint first (`https://<agent-ip>:8766`); the phone
  needs no adb connection at all. `http://127.0.0.1:8799` (an `adb reverse` back to the agent's local port) remains
  only as a legacy fallback for installs that still use the keeper below.
- `token_file` with the agent's **webhook token**, used only for non-loopback endpoints. Keep it out of git:
  `mkdir -p ~/.config/phonebox-compute && printf %s '<token>' > ~/.config/phonebox-compute/token && chmod 600 ...`

The webhook token is in the agent's settings (`Settings › General › Webhooks`) or in `config.json` as
`lan.webhookToken`. The laptop HTTPS certificate is self-signed: export the agent's public certificate (from
its `lan-cert.pfx`) to `~/.config/phonebox-compute/lan.pem` and set `ca_file` so the push verifies that exact
certificate; without `ca_file` the collector skips verification because only the token authenticates the request.

## Run

```sh
python3 compute_push.py --once --dry-run   # print the payload
python3 compute_push.py --once             # collect and push once
./start.sh                                 # background + wake lock
./stop.sh
tail -f logs/compute.log     # collector's own rotating log (~1MB keeps two backups)
# logs/supervisor.log — supervisor restarts + any uncaught traceback
```

`run.sh` is the supervisor (`start.sh` starts it with `nohup`): it keeps a Termux wake lock so Android does not
freeze the collector, restarts it after a crash, and releases the lock on exit. A single failed node or a bad
round is logged and skipped — it never kills the collector; it only backs off (up to 60s apart) while pushes
keep failing. Add Termux to the battery optimisation whitelist as well (`adb shell dumpsys deviceidle whitelist
+com.termux`).

### Autostart

- If the phone is **rooted**, `service.d/phonebox-compute` (a Magisk `service.d/` hook) is the most robust:
  it runs as root at boot and re-runs the idempotent `./start.sh` every 30s, so the collector comes back
  even if Android kills Termux entirely. Install (make or reuse a Magisk module, drop the file into
  `service.d/`, make it executable, then reboot) — the collector dir defaults to `~/phonebox`, change
  `COLLECT_DIR` at the top of the file otherwise:

  ```sh
  adb push service.d/phonebox-compute /data/adb/modules/<module>/service.d/phonebox-compute
  adb shell chmod 0755 /data/adb/modules/<module>/service.d/phonebox-compute
  ```

- With **Termux:Boot** installed (if not rooted), put a launcher in `~/.termux/boot/`:

  ```sh
  #!/data/data/com.termux/files/usr/bin/sh
  termux-wake-lock
  cd ~/phonebox && ./start.sh
  ```

- With **termux-services**: create `~/.termux/service/phonebox-compute/run` that `exec`s `./run.sh`, then
  `sv-enable phonebox-compute`.
- Without either, starting Termux and running `~/phonebox/start.sh` is enough; the collector then keeps running
  while the device is awake.

## PC-side reverse keeper (retired)

The collector used to push to `http://127.0.0.1:8799` on the phone, mapped back to the agent's no-auth local HTTP
port over USB via `adb reverse tcp:8799 -> tcp:8765`, with `maintain_reverse.sh` re-asserting the rule every 10s.
That made the collector depend on the PC's adb server (shared with e.g. scrcpy sessions for other phones) and on
Wi-Fi adb staying up on the collecting phone.

It is retired: push straight to `https://<agent-ip>:8766` instead (endpoints + `token_file` + `ca_file` above) and
stop/disable the `phonebox-compute-reverse.service` unit. `maintain_reverse.sh` now exits immediately unless
`PHONEBOX_RESTORE_REVERSE=1` is set, so an old installed unit cannot silently reconnect Wi-Fi adb or touch other
phones' reverse rules; set the variable only to roll back to the adb-reverse setup.

## Payload

```json
{
  "v": 1,
  "ts": 1700000000,
  "nodes": [
    { "id": "loq", "name": "Lenovo LOQ", "kind": "linux", "online": true, "ping": 3,
      "cpu": 42.1, "cores": 16, "load": 1.2, "uptime": 12345,
      "ram_used": 8234, "ram_total": 16384,
      "bat": 87, "bat_state": "Discharging", "ac": false, "temp": 71,
      "gpu": 58, "gpu_temp": 77, "gpu_mem_used": 1200, "gpu_mem_total": 8188 },
    { "id": "gt20", "name": "GT20", "kind": "android", "online": true, "ping": 4,
      "cpu": null, "cores": 8, "ram_used": 4100, "ram_total": 11442,
      "bat": 100, "bat_state": "Charging", "ac": true, "temp": null }
  ]
}
```

Memory is in MB. A value the node cannot report is `null`, never `0`.

## Limits

- **Android CPU.** Nodes whose `/proc/stat` is accessible report the true whole-system load. On non-rooted
  nodes the Termux sandbox (Android 12+) denies `/proc/stat`, so `cpu` falls back to summing the per-process
  `%CPU` column of the last `top` block — on a sandboxed shell that view holds the Termux account's own
  processes, i.e. the programs you launch over ssh, so the number is a deliberate reference reading of that
  workload rather than the whole system (better than nothing by design). The **local** node instead probes
  the phone through its own sshd over loopback (`u0_a…@127.0.0.1:8022`), which runs outside the sandbox and
  reports the real system; that needs the collector's key in its own `authorized_keys` and sshd running (a
  Magisk-service or SvcHub-style sshd qualifies). PC nodes are unaffected.
- **Android nodes with `"shizuku": true`.** The node is probed through Shizuku's `rish` (the ADB shell
  identity, uid 2000) first: `/proc/stat` then reports the true whole-system CPU, the thermalservice HAL
  dump gives the CPU temperature, and the power_supply sysfs gives the battery level — the same fields the
  widget already shows, now real on phones whose sandbox hides all three (gt20, Android 16 / XOS). When
  `rish` fails — Shizuku was killed in the background, was not opened yet after a reboot (a non-root
  Shizuku must be re-activated by hand after every reboot), or is unauthorized — the probe falls back to
  the plain Termux reading above and retries Shizuku after a 60s cooldown instead of every round, so a
  dead Shizuku neither stalls the round nor re-triggers its authorization dialog every few seconds. Each
  node reports which source served it as `src` (`"shizuku"` or `"termux"`; only present on opted-in
  nodes). Prerequisites on the Android node: Shizuku running and authorized for the terminal app, the
  `rish` + `rish_shizuku.dex` files from the Shizuku APK placed in the terminal's private home directory
  (the app's "Use in terminal apps" export does this), and the usual keepalive treatment for the Shizuku
  package on aggressive OEMs (battery unrestricted, Doze whitelist, `RUN_ANY_IN_BACKGROUND` allow —
  on gt20 additionally the TranUsf hiber policy must stay off, see `~/.termux/boot/01-usf-hiber` there;
  that boot script also switches off USF policy 9 (low-power), whose null-config NPE crashes USF every
  few minutes — each restart re-enables hiber from `hiber.json` until the next re-apply. Even so, a
  backgrounded Shizuku app (no foreground service of its own) can still be frozen by TranHiber while
  the screen is on; keeping its floating bubble visible is the reliable exemption, and the collector's
  Termux fallback covers the frozen windows (1–2 minutes at a time) in the meantime).
- **Temperature.** Thermal zones / hwmon when readable. Phones that hide both from the app sandbox next try
  `dumpsys thermalservice` — some devices allow an app-uid dump and report real CPU/SOC/SKIN temperatures
  (gt20 does); EMUI denies the dump (mate10). That dump lists the readings twice: a
  `Cached temperatures` block the service only refreshes on request — which can leave it frozen at
  boot values for hours (gt20 sat at a flat 75.2 °C there) — and the live `Current temperatures from
  HAL` block, so the parser reads the live one. The last resort is the **battery temperature** from
  `termux-battery-status` — indirect but real. A node with none of these reports `temp: null`.
- `nvidia-smi` is used when present; AMD/Intel GPUs are not polled.
- When neither endpoint is reachable (PC off, or phone on a charger without Wi-Fi mode), the collector keeps
  running and retries with backoff (up to 60s apart); the agent's TTL removes the stale value.
- The widget's "Only these nodes" field is now a **dropdown** (Settings › Pages › Compute units › Only these
  nodes), listing machines that have pushed recently; leave it empty to show all nodes.
