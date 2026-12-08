using PhoneBox.Agent;
using Xunit;

public class MemInfoTests
{
    // A /proc/meminfo sample: the machine this fork is developed on is mostly page cache, which is exactly the case
    // the old "MemTotal - MemAvailable" figure hid. The kernel's values are kB; ParseMemInfo answers in bytes.
    private const string MemInfoText = """
        MemTotal:       28401972 kB
        MemFree:         1352072 kB
        MemAvailable:   22420332 kB
        Buffers:            2948 kB
        Cached:         21420528 kB
        SwapCached:       594708 kB
        Active:          2094368 kB
        Inactive:        2510560 kB
        Active(anon):    1690620 kB
        SwapTotal:      33554428 kB
        SwapFree:        29931100 kB
        Dirty:             12340 kB
        """;

    [Fact]
    public void CacheIsBuffersPlusCachedPlusReclaimableAndNotSwapCached()
    {
        var m = UnixSystem.ParseMemInfo(MemInfoText);
        Assert.NotNull(m);
        // SwapCached is memory that is already in RAM and also on swap; counting it would double-count the cache.
        Assert.Equal((2948 + 21420528) * 1024L, m!.Cache);
    }

    [Fact]
    public void UsedIsTotalMinusAvailableWhileFreeAndCacheAreReportedApart()
    {
        var m = UnixSystem.ParseMemInfo(MemInfoText)!;
        Assert.Equal((28401972 - 22420332) * 1024L, m.Used);   // 5.7 GB: the figure the widget always showed
        Assert.Equal(28401972 * 1024L, m.Total);
        Assert.Equal(1352072 * 1024L, m.Free);                  // 1.3 GB: what is genuinely untouched
        Assert.Equal(22420332 * 1024L, m.Available);            // 21 GB: what a new program could still get
        // Used already counts the part of the cache the kernel is holding on to, so the bar's three segments are
        // Used, Free and the cache left over — never Used + Cache + Free, which would overshoot the total.
        Assert.True(m.Cache > m.Total / 2, "most of this machine is page cache");
        Assert.InRange(m.Used + m.Free, m.Total * 0.2, m.Total * 0.3);
    }

    [Fact]
    public void SwapIsUsedOverTotalAndZeroWhenThereIsNoSwap()
    {
        var m = UnixSystem.ParseMemInfo(MemInfoText)!;
        Assert.Equal(33554428 * 1024L, m.SwapTotal);
        Assert.Equal((33554428 - 29931100) * 1024L, m.SwapUsed);

        var noSwap = UnixSystem.ParseMemInfo("MemTotal:  8192000 kB\nMemFree:  4096000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n");
        Assert.NotNull(noSwap);
        Assert.Equal(0, noSwap!.SwapTotal);
        Assert.Equal(0, noSwap.SwapUsed);
    }

    [Fact]
    public void AMachineWithoutMemTotalOrMemAvailableStillReports()
    {
        // An old kernel or a container without MemAvailable: Used falls back to "everything not free".
        var m = UnixSystem.ParseMemInfo("MemTotal:  4096000 kB\nMemFree:  1024000 kB\n");
        Assert.NotNull(m);
        Assert.Equal((4096000 - 0) * 1024L, m!.Used);
        Assert.Equal(1024000 * 1024L, m.Free);
        Assert.Equal(0, m.Available);

        Assert.Null(UnixSystem.ParseMemInfo("MemFree: 1024000 kB\n"));
        Assert.Null(UnixSystem.ParseMemInfo(""));
    }
}