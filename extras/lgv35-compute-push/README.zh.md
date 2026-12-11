# LG-V35 计算节点采集器（Termux）

把几台机器的 CPU、内存、电池、温度推到 PhoneBox agent，供面板上的 **Compute units** widget 显示。
采集完全跑在这台 LG-V35 的 Termux 里：主力电脑只负责接收并保存最后一份 JSON，不轮询、不跑脚本。

```
LG-V35 (Termux)  --ssh-->  LOQ / M6400 / D3180 / GT20 / 本机
      |
      |  POST /api/push/compute?ttl=30
      |    USB：http://127.0.0.1:8765（adb reverse，无需 token）
      |    充电器：https://<电脑IP>:8766（需开 agent Wi-Fi 模式 + webhook token）
      v
PhoneBox agent（电脑） --/api/push--> <compute> widget
```

## 目录内容

| 文件 | 作用 |
|---|---|
| `compute_push.py` | 采集 + 上报（纯标准库，无需 pip） |
| `nodes.json` | 节点列表和上报设置（含内网 IP，不要提交到公开仓库） |
| `run.sh` | 常驻守护：wake-lock、崩溃后只重启 `compute_push.py` |
| `service.d/phonebox-compute` | root 层守护（Magisk）：开机 + 采集进程被杀后自动拉起 |
| `start.sh` / `stop.sh` | 后台启动 / 停止 |
| `logs/compute.log` | 采集器自己的运行日志（自动轮转，约 1MB 保留两份备份） |
| `logs/supervisor.log` | 守护重启记录 + 未捕获异常堆栈 |

## 依赖

- Termux 里已装：`openssh`、`python`、`ping`
- Android 节点（含本机）要能执行 `termux-battery-status`（Termux:API）
- 本机到各节点的 SSH 免密：`~/.ssh/id_compute` 已加到各节点 `authorized_keys`
- **本机**节点的 CPU：采集机自己的 sshd 要在运行，且 `~/.ssh/id_compute.pub` 要加进它自己的
  `~/.ssh/authorized_keys` —— 沙箱里读不到 `/proc/stat`，采集器会改走 loopback 经自己的 sshd 探测本机（见「已知限制」）

## 首次部署

```sh
mkdir -p ~/phonebox && cd ~/phonebox
chmod +x run.sh start.sh stop.sh

# 专用密钥（只用于采集，不要复用 gt20 的私钥）
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_compute -C phonebox-compute
cat ~/.ssh/id_compute.pub     # 追加到各节点的 ~/.ssh/authorized_keys

cp nodes.example.json nodes.json   # 按实际 IP 修改
python3 compute_push.py --once --dry-run   # 只看 payload，不上报
python3 compute_push.py --once             # 真上报
curl -s http://127.0.0.1:8765/api/push/compute | head -c 500
```

## 启动 / 停止

```sh
./start.sh          # 后台运行（内部 nohup + run.sh）
./stop.sh
tail -f logs/compute.log      # 采集日志（自动轮转，不会无限增长）
# logs/supervisor.log —— 守护重启记录和异常堆栈（由 run.sh 写）
```

`run.sh` 会持有 `termux-wake-lock`，避免息屏后 Termux 被冻结；退出时释放。
`compute_push.py` 把运行日志写进自己的 `logs/compute.log`（自动轮转），`run.sh` 只把重启记录和
未捕获的堆栈写进 `logs/supervisor.log`，两个文件互不干扰。
另外建议把 Termux 加入电池优化白名单：

```sh
adb shell dumpsys deviceidle whitelist +com.termux
```

### 常驻 / 开机自启（推荐：root 层 Magisk 守护）

手机已 root 的话，`service.d/phonebox-compute`（Magisk 模块的 `service.d/` 钩子）最稳：它以 root 在开机时拉起
一个守护，每 30 秒重新执行一次幂等的 `./start.sh`——即使 Android 把 Termux 整个进程杀掉，也会自动回来。

安装（新建或复用 Magisk 模块，把文件拷进 `service.d/` 并设可执行，然后重启）：

```sh
adb push service.d/phonebox-compute /data/adb/modules/<模块名>/service.d/phonebox-compute
adb shell chmod 0755 /data/adb/modules/<模块名>/service.d/phonebox-compute
```

采集目录默认 `~/phonebox`，改名请改 `service.d/phonebox-compute` 顶部的 `COLLECT_DIR`。不 root 时改用下面。



#### Termux 方案（不 root 的备选）

1. **Termux:Boot**：新建 `~/.termux/boot/00-phonebox`：

   ```sh
   #!/data/data/com.termux/files/usr/bin/sh
   termux-wake-lock
   cd ~/phonebox && ./start.sh
   ```

2. **termux-services**：`~/.termux/service/phonebox-compute/run` 里 `exec ~/phonebox/run.sh`，然后
   `sv-enable phonebox-compute`。
3. 都没有：打开 Termux 手动 `~/phonebox/start.sh`。只要设备醒着，采集就一直跑。

## 配置说明

`nodes.json`：

| 字段 | 说明 |
|---|---|
| `id` / `name` | widget 里显示的名字 |
| `host` / `user` / `port` | SSH 地址 |
| `kind` | `linux`（走 `/proc/stat` 算 CPU）或 `android`（内存/电池/温度，CPU 可读时也有） |
| `local: true` | 本机，不走 SSH |
| `enabled: false` | 保留配置但不采集 |
| `ping` | 延迟探测地址，默认用 `host` |
| `key` | 私钥路径，默认 `~/.ssh/id_compute` |
| `shizuku: true` | 仅 Android：先走 Shizuku 的 `rish`（ADB shell 身份）探测，失败回落 Termux 模式。可选 `rish`（启动器路径，默认 `~/rish`）和 `rish_app`（终端包名，默认 `com.termux`） |

顶层字段：

- `interval`：轮询秒数，默认 5
- `ttl`：agent 保留秒数，默认 30；超时后 widget 显示无数据
- `endpoints`：按顺序尝试（2026-12-11 起 https 直连优先，手机完全不需要 adb）
  1. `https://192.168.100.200:8766` —— agent 启用 Wi-Fi 模式时的 HTTPS 端口 + webhook token，日常通道
  2. `http://127.0.0.1:8799` —— 旧 adb reverse 映射，仅作回滚备援
- `token_file`：webhook token 文件（仅非 loopback 端点使用）。
- `ca_file`：agent 自签证书的 PEM（可选，设了就钉选验证，取代跳过验证）。

```sh
mkdir -p ~/.config/phonebox-compute
printf %s '<agent 设置里的 webhook token>' > ~/.config/phonebox-compute/token
chmod 600 ~/.config/phonebox-compute/token
```

## PC 侧 reverse 守护（已退役）

采集器过去推到手机上的 `http://127.0.0.1:8799`，经 `adb reverse tcp:8799 -> tcp:8765` 映射回 agent 的本地免认证
HTTP 端口，并由 PC 侧守护 `maintain_reverse.sh` 每 10 秒重新声明。这让采集器寄生在 PC 的 adb server 上
（与其他手机的 scrcpy 等用途共用一个 server），也要求采集手机的 Wi-Fi adb 常开。

2026-12-11 已退役：采集器改为直连 `https://<agent>:8766`（webhook token + `ca_file` 钉选），手机不需要任何
adb 连接；`phonebox-compute-reverse.service` 应停用。`maintain_reverse.sh` 现在默认直接退出，必须显式设
`PHONEBOX_RESTORE_REVERSE=1` 才恢复旧行为，避免旧 unit 误触其他手机的 reverse 规则。回滚看 git 历史即可。

## 已知限制

- **Android CPU**：`/proc/stat` 可读的节点直接读取负载，报真实的全机占用。非 root 节点的 Termux 沙箱
  （Android 12+）拒绝 `/proc/stat`，`cpu` 退回对最后一次 `top` 采样里各进程 `%CPU` 列求和——沙箱 shell 里
  这个视野只包含 Termux 账户自己的进程（也就是你 ssh 进去跑的程序），所以这个数是刻意保留的「该负载参考值」，
  不是全机负载（聊胜于无）。**本机**节点则经 loopback 走自己的 sshd（`u0_a…@127.0.0.1:8022`）探测：那个会话
  在沙箱之外，报的是真实系统负载——前提是采集器的钥匙在自己的 `authorized_keys` 里且 sshd 在运行
  （Magisk service / SvcHub 一类的 sshd 都符合）。PC 节点不受影响。
- **带 `"shizuku": true` 的 Android 节点**：先经 Shizuku 的 `rish`（ADB shell 身份，uid 2000）探测——
  `/proc/stat` 报真实全机 CPU，thermalservice HAL 给 CPU 温度，power_supply sysfs 给电池电量，widget
  显示的字段不变，只是数字变真。`rish` 失败时（Shizuku 被杀后台、重启后还没手动打开、未授权）回落
  到上面的 Termux 参考值模式，60 秒冷却后重试，不会每轮都撞授权超时拖慢整轮。节点 payload 里带
  `src` 标记当前数据源（`"shizuku"` / `"termux"`，仅 opt-in 节点有）。前置条件：节点上 Shizuku 在运行且
  已授权终端应用，`rish` + `rish_shizuku.dex`（从 Shizuku APK 的 assets 解出，或用应用内"在终端中使用"
  导出）放在终端私有目录；OEM 杀后台激进的机器还要给 Shizuku 包本身做保活（电池不限制、Doze 白名单、
  `RUN_ANY_IN_BACKGROUND` allow；GT20 还需要 TranUsf hiber 策略保持关闭，见该机
  `~/.termux/boot/01-usf-hiber`，该脚本同时关掉 USF policy 9（low-power）——它因配置为 null
  每隔几分钟让 USF 崩溃重启一次，每次重启都按 `hiber.json` 把 hiber 重新打开。即使如此，
  退到后台的 Shizuku App（自身没有前台服务）仍可能被 TranHiber 冻住几分钟；气泡浮窗可见时
  是可靠的豁免，冻结窗口则由采集器的 Termux 回落覆盖）。
- **温度**：thermal_zone / hwmon 可读时照读。沙箱里两者都被隐藏时，先试 `dumpsys thermalservice`——
  有的机器允许 app uid dump，能拿到真实 CPU/SOC/SKIN 温度（GT20 可以）；EMUI 则拒绝 dump（Mate10）。
  注意 dump 里读数出现两次：`Cached temperatures` 块只在有人请求时才刷新，可能几小时冻结在开机值
  （GT20 曾恒定 75.2 °C），`Current temperatures from HAL` 块才是实时值——解析只取后者。
  最后退回 `termux-battery-status` 的**电池温度**——间接但真实。全都没有的节点报 `temp: null`。
- GPU 只支持 `nvidia-smi`（LOQ 的 RTX 4060），AMD/Intel 不采集。
- 电脑关机或手机插充电器但没开 Wi-Fi 模式时，上报会失败并**退避重试**（间隔逐渐加大，最高 60s），
  减少空转耗电；agent 的 TTL 会把旧值清掉，面板显示“无数据”，不会显示过期数字。
- **单个节点失败、或某轮出错都不会让采集器停**：每个节点独立探测，单轮异常会被记录并跳过，采集进程
  持续运行。真正让它停的是 Termux 进程被系统杀掉——用上面的 root 层守护即可自动恢复。
- widget 的“仅显示这些设备”现在是**下拉勾选**（Settings › Pages › Compute units › Only these nodes），
  选项来自最近有过上报的机器；一个都不选则显示全部。
