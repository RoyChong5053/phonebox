#!/system/bin/sh
# Started by Magisk from /data/adb/service.d after late_start.
# Waits for the framework, then asks Termux (RUN_COMMAND service) to start
# sshd and the PhoneBox compute collector as the normal Termux user.
while [ "$(getprop sys.boot_completed)" != "1" ]; do sleep 2; done
sleep 5
am start-foreground-service --user 0 \
  -n com.termux/com.termux.app.RunCommandService \
  -a com.termux.RUN_COMMAND \
  --es com.termux.RUN_COMMAND_PATH /data/data/com.termux/files/home/phonebox/boot-autostart.sh \
  --es com.termux.RUN_COMMAND_WORKDIR /data/data/com.termux/files/home/phonebox \
  --ez com.termux.RUN_COMMAND_BACKGROUND true \
  --es com.termux.RUN_COMMAND_COMMAND_LABEL phonebox-boot
