/* PhoneBox CPU power reader — a tiny, OPTIONAL, setuid-root helper (the same idea btop uses). It prints the
   CPU/package power in watts (one decimal) and exits 0, or prints nothing and exits 1 when nothing can be read.
   Sources, best first:
     1. RAPL energy counter  /sys/class/powercap/intel-rapl:0/energy_uj  (delta over ~1 s). The file is mode
        0400 root, so this needs setuid root (or a group granted read access): it is the SAME driver that backs
        Intel and, on Zen and later, AMD, so one path serves both vendors. This is exactly how btop reports CPU
        watts; the agent sets this binary setuid-root (chmod 4755) so a normal-user service can read it.
     2. a hwmon power1_average / power1_input (microwatts).
     3. a battery's current_now * voltage_now (microwatts) — only meaningful on battery and it is system, not
        package, power; kept as a last resort so a laptop with no other sensor still shows something.
   Not privileged, or with no sensor at all, it stays silent so the widget simply omits watts. Build:
       cc -O2 -o phonebox-cpu-power CpuPower.c
   and ship it next to the agent, then `sudo chown root:root && sudo chmod 4755 phonebox-cpu-power`. */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>
#include <dirent.h>

static double read_ll(const char *path)
{
    FILE *f = fopen(path, "r");
    if (f == NULL) return -1;
    long long v = 0;
    int ok = (fscanf(f, "%lld", &v) == 1);
    fclose(f);
    return ok ? v : -1;
}

/* RAPL: two energy_uj samples ~1 s apart; watts = d(uJ)/d(s)/1e6. Returns -1 when the counter is unreadable. */
static double rapl_watts(void)
{
    static const char *const paths[] = {
        "/sys/class/powercap/intel-rapl:0/energy_uj",
        "/sys/class/powercap/intel-rapl:0:0/energy_uj",
    };
    long long u0 = -1, u1 = -1;
    struct timespec a, b;
    for (int attempt = 0; attempt < 3; attempt++)
    {
        for (int i = 0; i < 2 && u0 < 0; i++) u0 = read_ll(paths[i]);
        if (u0 < 0) break;
        clock_gettime(CLOCK_MONOTONIC, &a);
        usleep(1000000); // 1 s
        u1 = -1;
        for (int i = 0; i < 2 && u1 < 0; i++) u1 = read_ll(paths[i]);
        clock_gettime(CLOCK_MONOTONIC, &b);
        if (u1 < 0) { u0 = -1; continue; }
        double dt = (double)(b.tv_sec - a.tv_sec) + (double)(b.tv_nsec - a.tv_nsec) / 1e9;
        if (dt <= 0.0) { u0 = -1; continue; }
        return (double)(u1 - u0) / dt / 1e6;
    }
    return -1;
}

static double hwmon_watts(void)
{
    DIR *d = opendir("/sys/class/hwmon");
    if (d == NULL) return -1;
    struct dirent *e;
    char p[256];
    int seen = 0; double best = -1;
    while ((e = readdir(d)) != NULL)
    {
        if (e->d_name[0] == '.') continue;
        snprintf(p, sizeof p, "/sys/class/hwmon/%s/power1_average", e->d_name);
        double v = read_ll(p);
        if (v < 0) { snprintf(p, sizeof p, "/sys/class/hwmon/%s/power1_input", e->d_name); v = read_ll(p); }
        if (v > 0) { best = v / 1e6; seen = 1; }
    }
    closedir(d);
    return seen ? best : -1;
}

static double battery_watts(void)
{
    DIR *d = opendir("/sys/class/power_supply");
    if (d == NULL) return -1;
    struct dirent *e;
    char p[320];
    int seen = 0; double best = -1;
    while ((e = readdir(d)) != NULL)
    {
        if (e->d_name[0] == '.') continue;
        snprintf(p, sizeof p, "/sys/class/power_supply/%s/type", e->d_name);
        FILE *tf = fopen(p, "r");
        if (tf != NULL)
        {
            char t[16] = {0};
            if (fgets(t, sizeof t, tf) && strncasecmp(t, "Battery", 7) != 0) { fclose(tf); continue; }
            fclose(tf);
        }
        snprintf(p, sizeof p, "/sys/class/power_supply/%s/current_now", e->d_name);
        double cur = read_ll(p);
        if (cur <= 0) continue;
        snprintf(p, sizeof p, "/sys/class/power_supply/%s/voltage_now", e->d_name);
        double volt = read_ll(p);
        if (volt <= 0) continue;
        double w = cur * volt / 1e6; // microwatts -> watts
        if (w > 0) { best = w; seen = 1; }
    }
    closedir(d);
    return seen ? best : -1;
}

int main(void)
{
    double w = rapl_watts();
    if (w < 0) w = hwmon_watts();
    if (w < 0) w = battery_watts();
    if (w < 0 || w < 0.3) return 1; // ignore sub-300 mW noise as "no reading"
    printf("%.1f\n", w);
    return 0;
}
