#!/system/bin/sh
# PhoneBox: enable adb over Wi-Fi on TCP 9999 before adbd starts.
# post-fs-data runs before the boot/USB actions that start adbd, so adbd
# reads this value at startup; no service restart is needed.
setprop service.adb.root 0
setprop service.adb.tcp.port 9999
