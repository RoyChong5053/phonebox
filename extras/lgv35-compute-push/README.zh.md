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
| `kind` | `linux`（走 `/proc/stat` 算 CPU）或 `android`（只有内存/电池/温度） |
| `local: true` | 本机，不走 SSH |
| `enabled: false` | 保留配置但不采集 |
| `ping` | 延迟探测地址，默认用 `host` |
| `key` | 私钥路径，默认 `~/.ssh/id_compute` |

顶层字段：

- `interval`：轮询秒数，默认 5
- `ttl`：agent 保留秒数，默认 30；超时后 widget 显示无数据
- `endpoints`：按顺序尝试
  1. `http://127.0.0.1:8765` —— USB 连接电脑时可用（adb reverse）
  2. `https://192.168.100.200:8766` —— 手机只插充电器、电脑开着且启用了 Wi-Fi 模式时可用
- `token_file`：webhook token 文件（仅非 loopback 端点使用）。

```sh
mkdir -p ~/.config/phonebox-compute
printf %s '<agent 设置里的 webhook token>' > ~/.config/phonebox-compute/token
chmod 600 ~/.config/phonebox-compute/token
```

## PC 侧 reverse 守护

采集器推到手机上的 `http://127.0.0.1:8799`，需经 USB 用 `adb reverse tcp:8799 -> tcp:8765` 映射回 agent 的本地免认证
HTTP 端口。这个映射有两个天敌，所以需要一个极小的 **PC 侧** 守护（手机没有 adb，只能由电脑维护）：

- `adb` 每次 USB 重连都会**清空所有** reverse 规则，而且
- agent 只重新声明自己的 panel reverse（`tcp:8765`），不声明采集器的 `tcp:8799`。

`maintain_reverse.sh` 每 10 秒移除并重新添加 `tcp:8799 -> tcp:8765`——手机没插时是安全的空操作。它以
`systemctl --user` 单元 `phonebox-compute-reverse.service`（`Restart=always`，见 `service.d/`）运行，配合：

```sh
loginctl enable-linger "$USER"
```

即可在登出后、PC 重启后持续运行，跨 USB 重连和 PC 重启都能持续上报，手机端无需任何改动。

## 已知限制

- **Android 节点可采集 CPU**：`/proc/stat` 可读的节点直接读取负载；当 `/proc/stat` 被拒、toybox `top` 恒报假的
  `800%idle`（市售 `u0_a…` 设备）时，`cpu` 改为取最后一次 `top` 采样里各进程的 `%CPU` 列求和——即使 `top` 的聚合行
  不准，逐进程求和仍准确。真正无法上报 CPU 的节点仍发 `null`（widget 显示 `—`）。PC 节点不受影响。
- GT20 的温度传感器不可读，`temp` 为 `null`。
- GPU 只支持 `nvidia-smi`（LOQ 的 RTX 4060），AMD/Intel 不采集。
- 电脑关机或手机插充电器但没开 Wi-Fi 模式时，上报会失败并**退避重试**（间隔逐渐加大，最高 60s），
  减少空转耗电；agent 的 TTL 会把旧值清掉，面板显示“无数据”，不会显示过期数字。
- **单个节点失败、或某轮出错都不会让采集器停**：每个节点独立探测，单轮异常会被记录并跳过，采集进程
  持续运行。真正让它停的是 Termux 进程被系统杀掉——用上面的 root 层守护即可自动恢复。
- widget 的“仅显示这些设备”现在是**下拉勾选**（Settings › Pages › Compute units › Only these nodes），
  选项来自最近有过上报的机器；一个都不选则显示全部。
