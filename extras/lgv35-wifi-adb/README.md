# LG V35：Wi-Fi ADB（已退役，2026-12-11）

> **当前终态（2026-12-11 起）**：这台手机的 Wi-Fi adb 已关闭，`/data/adb/post-fs-data.d/99-adb-wifi.sh`
> 已从手机删除并备份。面板与 compute 采集器全部走 agent 的 HTTPS LAN 端口（8766，钉选证书 + token），
> 平时不需要任何 adb 连接；只有需要装 APK / 维护时才插 USB 数据线临时走 USB adb。PC 的 adb server
> 因此只服务其他手机（如 scrcpy），互不干扰。本文件与脚本保留仅供回滚参考，照本文重新安装即可恢复
> 下方描述的旧链路。`service.d/99-phonebox.sh`（开机拉起 Termux 的 sshd + 采集器）**不在退役范围**，
> 仍在手机上运行。

把 LG V35 的 adb 从 USB 换成 Wi-Fi（TCP 9999），并让手机重启后自动恢复整条链路：

- 开机时 adbd 监听 `0.0.0.0:9999`（默认 shell 权限，不是 root）
- 开机后以 Termux 用户身份启动 `sshd` 和 PhoneBox 采集器
- 电脑端 `maintain_reverse.sh` 自动 `adb connect`，并恢复 `tcp:8799 -> tcp:8765`

> 端口用 9999 而不是 5555：这台手机的 `127.0.0.1:5555` 已被 SvcHub 的 HTTP 服务占用。

## 组成

| 文件 | 安装到 | 作用 |
|---|---|---|
| `post-fs-data.d/99-adb-wifi.sh` | `/data/adb/post-fs-data.d/` | 在 adbd 启动前设置 `service.adb.tcp.port=9999` |
| `service.d/99-phonebox.sh` | `/data/adb/service.d/` | 等系统启动完成，用 Termux 的 `RUN_COMMAND` 服务拉起下面的脚本 |
| `boot-autostart.sh` | `~/phonebox/` | 以 Termux 用户启动 `sshd` + `./start.sh`（幂等） |
| `maintain_reverse.sh` | 电脑仓库（已修改） | 自动重连 Wi-Fi adb，并对所有已连接设备恢复 8799 reverse |

## 安装 / 更新

手机已 root（Magisk）。`/data/adb` 只能在 root adbd 或 Magisk 自己的命名空间里写；本机 Magisk 的
superuser 策略是「仅 ADB」，所以 Termux 里的 `su` 会被拒绝，用 root adbd 最省事：

```sh
# 手机侧（Termux / ssh）：让 adbd 以 root 重启一次
setprop service.adb.root 1
setprop service.adb.tcp.port 9999
setprop sys.usb.config none; sleep 1; setprop sys.usb.config adb

# 电脑侧
adb connect <手机IP>:9999
adb push post-fs-data.d/99-adb-wifi.sh /data/local/tmp/
adb push service.d/99-phonebox.sh /data/local/tmp/
adb shell 'mkdir -p /data/adb/post-fs-data.d /data/adb/service.d
  cp /data/local/tmp/99-adb-wifi.sh /data/adb/post-fs-data.d/
  cp /data/local/tmp/99-phonebox.sh /data/adb/service.d/
  chmod 755 /data/adb/post-fs-data.d/99-adb-wifi.sh /data/adb/service.d/99-phonebox.sh'

# Termux 侧：安装开机启动脚本
scp boot-autostart.sh lgv35:phonebox/boot-autostart.sh
ssh lgv35 'chmod 755 ~/phonebox/boot-autostart.sh'

# Termux 必须允许外部 App 触发 RUN_COMMAND
ssh lgv35 'grep -q "^allow-external-apps" ~/.termux/termux.properties ||
  echo "allow-external-apps = true" >> ~/.termux/termux.properties'
ssh lgv35 'termux-reload-settings'

# 电脑侧：让 reverse keeper 自动重连
systemctl --user restart phonebox-compute-reverse.service
```

## 验证

```sh
adb devices -l                       # 应出现 <手机IP>:9999  device
adb -s <手机IP>:9999 shell id        # uid=2000(shell)
adb -s <手机IP>:9999 reverse --list  # tcp:8765 -> 43221, tcp:8799 -> 8765
ssh lgv35 'tail -f ~/phonebox/logs/compute.log'   # 5/5 online -> ... (200)
```

面板里的状态文字仍会显示 **USB**：PhoneBox App 把 `127.0.0.1:8765` 这条 adb reverse 通道叫作
「USB」，实际物理链路已经是 Wi-Fi。

## 注意

- adb 仍然要求已授权的 key（电脑的 `~/.android/adbkey`）。9999 对局域网开放，建议路由器给手机
  做 DHCP 固定租约；电脑端用 `ssh -G lgv35` 解析地址，和 SSH 别名保持一致。
- 开机默认是 **shell** adbd（`service.adb.root 0`），PhoneBox 不需要 root。临时要 root 可执行
  `adb shell su -c id`（本机 Magisk 对 ADB 放行），或设 `service.adb.root=1` 后重启 adbd。
- 关闭 Wi-Fi adb：删除 `/data/adb/post-fs-data.d/99-adb-wifi.sh` 并重启；或临时
  `setprop service.adb.tcp.port ""` 后重启 adbd，再 `adb disconnect`。
