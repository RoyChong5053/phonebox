# fusermount3 shim for Termux + Magisk root（LG V35，rclone mount 前提）

Termux 有 Magisk root 後，`rclone mount` 唯一缺的一塊是 `fusermount3` helper：Termux 倉庫沒有
libfuse3，而 bazil/go-fuse 的掛載路徑會 exec 它。本目錄是一個最小 shim，實作它需要的協定：

- 開啟 `/dev/fuse`，用解析後的選項呼叫 `mount(2)`（`fsname`→source、`subtype`→`fuse.<subtype>`、
  `dev/suid/exec/ro` 等映射成 VFS flags，其餘選項原樣傳給內核）
- 把 fuse fd 用 SCM_RIGHTS 經 `_FUSE_COMMFD` 指定的 socketpair 回傳給呼叫方後退出
- `fusermount3 -u <dir>` 直接呼叫 `umount(2)`

## 編譯與安裝（在手機 Termux 裡）

```sh
pkg install clang   # 已裝可跳過
clang -O2 -Wall -o ~/bin/fusermount3 ~/fusermount3.c
cp ~/bin/fusermount3 "$PREFIX/bin/fusermount3"
```

## 使用（root 工作階段）

掛載要在 root 的命名空間裡做。常駐型：

```sh
su -mm -c '
  export PATH=$PREFIX/bin:/system/bin HOME=$HOME
  nohup rclone mount <remote>:<path> /data/local/tmp/mnt --allow-other \
    > /data/local/tmp/rclone-daemon.log 2>&1 &
'
```

`su -mm` 是 Magisk 的全域（master）mount namespace，掛載對其他程序也可見，實測 Termux
普通 shell 也能讀到。卸載：`su -mm -c 'fusermount3 -u /data/local/tmp/mnt'`，
或給 daemon pid 發 TERM——注意發 TERM 前不要讓任何程序的 cwd 停在掛載點裡，
否則會回 `Device or resource busy`（用上面的 `-u` 卸載即可）。

批處理型（用完就卸載，適合閒置算力跑活）：在同一個 `su -mm` 腳本裡
「掛載 → 在子 shell 裡幹活 → 卸載」：

```sh
su -mm -c '
  export PATH=$PREFIX/bin:/system/bin HOME=$HOME
  rclone mount nas:photos /data/local/tmp/mnt --allow-other &
  sleep 4
  ( cd /data/local/tmp/mnt && find . -iname "*.jpg" | while read f; do
      magick "$f" -resize 2560x2560\> -quality 80 "${f%.jpg}.avif"
    done )
  fusermount3 -u /data/local/tmp/mnt
'
```

這是 2026-12-11 在 LG V35（LineageOS 22.2）實測過的路徑：本地目錄掛載讀/寫/建目錄/
卸載全通，699K 測試圖經掛載點轉出 AVIF 388K、WebP 126K 並寫回來源目錄。

## 注意

- rclone 設定檔在 Termux 的 `~/.config/rclone/rclone.conf`；`su` 會重置 HOME/PATH，
  腳本裡要顯式 export（見上）。
- 掛載對象是 LAN 上的遠端（WebDAV/SFTP 等）時，寫入在檔案關閉/flush 後才回傳；
  批次轉檔建議先寫到掛載點旁的原目錄（自動新檔名），驗證後再決定是否刪原檔。
- Termux 的 sshd + root 等於「ssh key = 手機 root」，風險自擔。
