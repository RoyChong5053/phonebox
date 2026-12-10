// Minimal fusermount3 shim for Android/Termux, speaking the bazil/go-fuse
// helper protocol: open /dev/fuse, mount(2) it, then send the fd back over
// the socketpair whose number arrives in _FUSE_COMMFD (bazil passes it as
// fd 3 via ExtraFiles). Also handles "fusermount3 -u <dir>".
// Build: clang -O2 -o fusermount3 fusermount3.c   (bionic target on device)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

static void die_mountpoint(const char *dir) {
    fprintf(stderr, "fusermount3: failed to access mountpoint %s: %s\n",
            dir, strerror(errno));
    exit(1);
}

// Split opts on unescaped commas, unescaping \, and \\ in place per token.
static char *unescape(char *s) {
    char *r = s, *w = s;
    while (*r) {
        if (*r == '\\' && (r[1] == ',' || r[1] == '\\')) r++;
        *w++ = *r++;
    }
    *w = '\0';
    return s;
}

static int has_prefix(const char *s, const char *p) {
    return strncmp(s, p, strlen(p)) == 0;
}

int main(int argc, char **argv) {
    const char *dir = NULL;
    char *opts = NULL;
    int unmount = 0;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "-u") == 0 || strcmp(argv[i], "--unmount") == 0) {
            unmount = 1;
        } else if (strcmp(argv[i], "-o") == 0 && i + 1 < argc) {
            opts = argv[++i];
        } else if (strcmp(argv[i], "--") == 0) {
            continue;
        } else if (strcmp(argv[i], "--version") == 0 || strcmp(argv[i], "-V") == 0) {
            printf("fusermount3 version: 3.16.2 (android shim)\n");
            return 0;
        } else if (argv[i][0] != '-') {
            dir = argv[i];
        }
        // ignore -q, -z and friends
    }
    if (!dir) {
        fprintf(stderr, "fusermount3: no mountpoint specified\n");
        return 1;
    }

    if (unmount) {
        if (umount(dir) != 0) {
            fprintf(stderr, "fusermount3: failed to unmount %s: %s\n",
                    dir, strerror(errno));
            return 1;
        }
        return 0;
    }

    struct stat st;
    if (stat(dir, &st) != 0) die_mountpoint(dir);

    int fd = open("/dev/fuse", O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        fprintf(stderr, "fusermount3: failed to open /dev/fuse: %s\n",
                strerror(errno));
        return 1;
    }

    // Defaults, matching libfuse/go-fuse direct mount.
    char source_buf[1024] = "fuse";
    char fstype_buf[1024] = "fuse";
    unsigned long flags = MS_NOSUID | MS_NODEV;
    char data[8192];
    size_t len = 0;
    int have_user_id = 0, have_group_id = 0, have_max_read = 0;

    len += snprintf(data + len, sizeof(data) - len, "fd=%d,rootmode=%o", fd,
                    (unsigned)(st.st_mode & S_IFMT));

    if (opts) {
        char *copy = strdup(opts);
        char *save = NULL;
        for (char *tok = strtok_r(copy, ",", &save); tok;
             tok = strtok_r(NULL, ",", &save)) {
            unescape(tok);
            if (has_prefix(tok, "fsname=")) {
                snprintf(source_buf, sizeof(source_buf), "%s", tok + 7);
            } else if (has_prefix(tok, "subtype=")) {
                snprintf(fstype_buf, sizeof(fstype_buf), "fuse.%s", tok + 8);
            } else if (strcmp(tok, "nonempty") == 0) {
                // fusermount-level check only; kernel does not need it
            } else if (strcmp(tok, "dev") == 0) {
                flags &= ~MS_NODEV;
            } else if (strcmp(tok, "suid") == 0) {
                flags &= ~MS_NOSUID;
            } else if (strcmp(tok, "exec") == 0) {
                flags &= ~MS_NOEXEC;
            } else if (strcmp(tok, "noexec") == 0) {
                flags |= MS_NOEXEC;
            } else if (strcmp(tok, "ro") == 0) {
                flags |= MS_RDONLY;
            } else {
                if (has_prefix(tok, "user_id=")) have_user_id = 1;
                if (has_prefix(tok, "group_id=")) have_group_id = 1;
                if (has_prefix(tok, "max_read=")) have_max_read = 1;
                len += snprintf(data + len, sizeof(data) - len, ",%s", tok);
            }
        }
        free(copy);
    }
    if (!have_user_id)
        len += snprintf(data + len, sizeof(data) - len, ",user_id=%d",
                        (int)geteuid());
    if (!have_group_id)
        len += snprintf(data + len, sizeof(data) - len, ",group_id=%d",
                        (int)getegid());
    if (!have_max_read) {
        int max_read = 131072;
        FILE *f = fopen("/proc/sys/fs/fuse/max_pages_limit", "r");
        if (f) {
            int pages = 0;
            if (fscanf(f, "%d", &pages) == 1 && pages > 0)
                max_read = pages * 4096;
            fclose(f);
        }
        len += snprintf(data + len, sizeof(data) - len, ",max_read=%d",
                        max_read);
    }

    if (mount(source_buf, dir, fstype_buf, flags, data) != 0) {
        fprintf(stderr, "fusermount3: mount failed: %s\n", strerror(errno));
        return 1;
    }

    const char *commfd_env = getenv("_FUSE_COMMFD");
    if (!commfd_env) {
        // Direct CLI use: daemonize holding the fd so the mount stays alive.
        if (fork() > 0) return 0;
        setsid();
        for (;;) pause();
    }

    int commfd = atoi(commfd_env);
    char byte = 'x';
    struct iovec iov = {.iov_base = &byte, .iov_len = 1};
    char cbuf[CMSG_SPACE(sizeof(int))];
    struct msghdr msg = {0};
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = cbuf;
    msg.msg_controllen = sizeof(cbuf);
    struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
    cmsg->cmsg_level = SOL_SOCKET;
    cmsg->cmsg_type = SCM_RIGHTS;
    cmsg->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(cmsg), &fd, sizeof(int));
    if (sendmsg(commfd, &msg, 0) < 0) {
        fprintf(stderr, "fusermount3: failed to send fd: %s\n",
                strerror(errno));
        return 1;
    }
    return 0;
}
