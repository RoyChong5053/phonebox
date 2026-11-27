using System.Globalization;

namespace PhoneBox.Agent;

/// <summary>
/// PC CPU sensors on the Processor widget: package power (watts) and, where it is cheap to sample, the running
/// clock (GHz). Linux/macOS read a tiny optional <c>phonebox-cpu-power</c> helper (RAPL energy counter, the same
/// path btop uses — it also covers AMD Zen+, setuid-root so a normal-user service can read it — falling back to a
/// hwmon or battery power sensor). Windows reads LibreHardwareMonitor's CPU sensors. Best-effort everywhere: null
/// when nothing is reachable, so the widget simply omits that value. Build the helper with `cc -O2 -o phonebox-cpu-power CpuPower.c`.
/// </summary>
internal static class CpuPower
{
    private const int TimeoutMs = 4000;

    // LibreHardwareMonitor readings for the Windows path, populated by the temp loop from its data.json.
    private static double? _lhmClockGhz;
    private static double? _lhmWatts;

    /// <summary>Absolute path of the helper next to the agent, or null when it isn't shipped / executable.
    /// On Linux/macOS the release is a single-file app, so <see cref="AppContext.BaseDirectory"/> is the runtime
    /// extract dir; the helper rides next to the launched binary instead.</summary>
    internal static string? HelperPath()
    {
        var name = OperatingSystem.IsWindows() ? "phonebox-cpu-power.exe" : "phonebox-cpu-power";
        string dir;
#if WINDOWS
        dir = AppContext.BaseDirectory;
#else
        try { dir = Path.GetDirectoryName(Environment.ProcessPath) ?? AppContext.BaseDirectory; }
        catch { dir = AppContext.BaseDirectory; }
#endif
        var path = Path.Combine(dir, name);
        return File.Exists(path) ? path : null;
    }

    internal static void SetLhm(double? clockGhz, double? watts)
    {
        _lhmClockGhz = clockGhz;
        _lhmWatts = watts;
    }

    /// <summary>The running clock in GHz, or null when it cannot be read. Clock needs no special permission.</summary>
    internal static double? ClockGhz()
    {
#if WINDOWS
        return _lhmClockGhz;
#else
        return UnixSystem.CpuClockGhz();
#endif
    }

    /// <summary>Package power in watts, or null when disabled or no sensor is reachable.</summary>
    internal static double? Read(bool enabled)
    {
        if (!enabled) return null;
#if WINDOWS
        return _lhmWatts;
#else
        if (OperatingSystem.IsLinux())
        {
            var helper = HelperPath();
            if (helper is not null)
            {
                // The helper computes the RAPL delta itself (it is setuid, so it can read the 0400 counter).
                // If it is present but not privileged, or missing, fall through to the direct hwmon read.
                var outp = Sh.RunWithTimeout(TimeoutMs, helper);
                if (outp is { Length: > 0 } s && double.TryParse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var w) && w > 0)
                    return Math.Round(w, 1);
            }
            return LinuxHwmonPower();
        }
        return null; // macOS: no package-power sensor exposed
#endif
    }

    /// <summary>Package power from a hwmon <c>power1_average</c>/<c>power1_input</c> (microwatts → watts), or null.</summary>
    private static double? LinuxHwmonPower()
    {
        if (!Directory.Exists("/sys/class/hwmon")) return null;
        foreach (var d in Directory.GetDirectories("/sys/class/hwmon"))
            foreach (var f in new[] { "power1_average", "power1_input" })
            {
                var p = Path.Combine(d, f);
                if (File.Exists(p) && File.ReadAllText(p).Trim() is { } s
                    && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var microwatts) && microwatts > 0)
                    return Math.Round(microwatts / 1e6, 1);
            }
        return null;
    }
}
