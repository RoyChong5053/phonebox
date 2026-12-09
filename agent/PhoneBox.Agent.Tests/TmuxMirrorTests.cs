using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace PhoneBox.Agent.Tests;

public class TmuxMirrorTests
{
    private static (TmuxMirror Mirror, List<(string Exe, string[] Args)> Seen) WithRunner(
        Func<string, IReadOnlyList<string>, TimeSpan, CancellationToken, Task<(int, string, string)>> run)
    {
        var seen = new List<(string, string[])>();
        var mirror = new TmuxMirror(NullLogger<TmuxMirror>.Instance)
        {
            RunnerOverride = (exe, args, _, _) =>
            {
                seen.Add((exe, args.ToArray()));
                return run(exe, args, TimeSpan.Zero, CancellationToken.None);
            },
        };
        return (mirror, seen);
    }

    [Fact]
    public async Task LocalPaneRunsTheScriptWithTheTmuxPathBakedIn()
    {
        var (mirror, seen) = WithRunner((_, _, _, _) => Task.FromResult((0, "@@PB ok@@\nx\n@@PB META work|build|0@@\n", "")));
        var pane = await mirror.PaneAsync("", "");
        Assert.True(pane.Ok);
        Assert.Equal("work", pane.Session);
        Assert.Equal("build", pane.Window);
        Assert.Equal(0, pane.Attached);
        Assert.Equal("x", pane.Text);
        Assert.Equal("", pane.Host);
        var (exe, args) = Assert.Single(seen);
        Assert.Equal("/bin/sh", exe);
        Assert.Equal(["-c"], args.Take(1));
        var script = args[1];
        Assert.Contains("tmuxbin='", script); // the tmux path found on this PC, or bare tmux when none was found
        Assert.Contains("capture-pane -p -e", script);
        Assert.DoesNotContain("ssh", exe);
    }

    [Fact]
    public async Task RemotePaneGoesThroughSshWithTheAliasAndBatchMode()
    {
        var (mirror, seen) = WithRunner((_, _, _, _) => Task.FromResult((0, "@@PB ok@@\ny\n@@PB META 0|zsh|2@@\n", "")));
        var pane = await mirror.PaneAsync("vastai", "");
        Assert.True(pane.Ok);
        Assert.Equal("vastai", pane.Host);
        Assert.Equal("0", pane.Session);
        Assert.Equal(2, pane.Attached);
        var (exe, args) = Assert.Single(seen);
        Assert.Contains("-T", args);
        Assert.Contains("BatchMode=yes", args);
        Assert.Contains("vastai", args);
        var script = args[^1];
        Assert.Contains("tmuxbin='tmux'", script); // the remote side finds its own tmux
        Assert.EndsWith("ssh", exe);
    }

    [Theory]
    [InlineData("vast; rm -rf /")]
    [InlineData("-oProxyCommand=touch /tmp/pwned")]
    [InlineData("vast ai")]
    [InlineData("$(reboot)")]
    [InlineData("vast`id`")]
    public async Task BadHostNamesAreRefusedWithoutRunningAnything(string host)
    {
        var (mirror, seen) = WithRunner((_, _, _, _) => throw new ShouldNeverRun());
        var pane = await mirror.PaneAsync(host, "");
        Assert.False(pane.Ok);
        Assert.Equal("bad-host", pane.Reason);
        Assert.Empty(seen);
    }

    [Theory]
    [InlineData("work'; touch /tmp/pwned; '")]
    [InlineData("-n")]
    [InlineData("a b")]
    public async Task BadSessionNamesAreRefusedWithoutRunningAnything(string session)
    {
        var (mirror, seen) = WithRunner((_, _, _, _) => throw new ShouldNeverRun());
        var pane = await mirror.PaneAsync("", session);
        Assert.False(pane.Ok);
        Assert.Equal("bad-session", pane.Reason);
        Assert.Empty(seen);
    }

    [Fact]
    public void BuildScriptQuotesTheValidatedSessionAndKeepsTheMarkers()
    {
        var script = TmuxMirror.BuildScript("nvtop", "/usr/bin/tmux");
        Assert.Contains("[ -n 'nvtop' ]", script);
        Assert.Contains("tmuxbin='/usr/bin/tmux'", script);
        Assert.Contains("@@PB no-server@@", script);
        Assert.Contains("capture-pane -p -e -t \"$hit\"", script);
        Assert.Contains("#{session_name}|#{window_name}|#{session_attached}", script);
    }

    [Fact]
    public void ParsePaneReadsTheTextBetweenTheMarkers()
    {
        const string raw = "@@PB ok@@\nline one\n\u001b[32mok\u001b[0m\n@@PB META work|my window|build|1@@\n";
        var pane = TmuxMirror.ParsePane((0, raw, ""), "h", "");
        Assert.True(pane.Ok);
        Assert.Equal("line one\n\u001b[32mok\u001b[0m", pane.Text);
        Assert.Equal("work", pane.Session);
        Assert.Equal("my window|build", pane.Window); // a '|' inside the window name stays part of it
        Assert.Equal(1, pane.Attached);
    }

    [Fact]
    public void ParsePaneHandlesAnEmptyPaneAndAMissingMeta()
    {
        var empty = TmuxMirror.ParsePane((0, "@@PB ok@@\n\n@@PB META work||0@@\n", ""), "", "");
        Assert.True(empty.Ok);
        Assert.Equal("", empty.Text);
        Assert.Equal("work", empty.Session);
        Assert.Null(empty.Window);
        Assert.Equal(0, empty.Attached);

        var noMeta = TmuxMirror.ParsePane((0, "@@PB ok@@\nonly text\n", ""), "", "picked");
        Assert.True(noMeta.Ok);
        Assert.Equal("only text", noMeta.Text);
        Assert.Equal("picked", noMeta.Session); // the session the widget asked for, when the dump carries no meta
    }

    [Theory]
    [InlineData("@@PB no-tmux@@\n", "no-tmux")]
    [InlineData("@@PB no-server@@\n", "no-server")]
    [InlineData("@@PB no-session@@\n", "no-session")]
    [InlineData("@@PB capture-failed@@\n", "capture-failed")]
    public void ParsePaneMapsTheScriptMarkers(string raw, string reason)
    {
        var pane = TmuxMirror.ParsePane((0, raw, ""), "h", "s");
        Assert.False(pane.Ok);
        Assert.Equal(reason, pane.Reason);
        Assert.Equal("", pane.Text);
    }

    [Fact]
    public void ParsePaneMapsSshFailuresAndTimeouts()
    {
        var refused = TmuxMirror.ParsePane((255, "", "ssh: connect to host 1.2.3.4 port 22: Connection refused\r\n"), "vastai", "");
        Assert.False(refused.Ok);
        Assert.Equal("unreachable", refused.Reason);
        Assert.Contains("Connection refused", refused.Error);

        var timedOut = TmuxMirror.ParsePane((-2, "", "timeout"), "vastai", "");
        Assert.Equal("timeout", timedOut.Reason);

        var broken = TmuxMirror.ParsePane((127, "", "sh: tmuxbin: not found\n"), "vastai", "");
        Assert.Equal("error", broken.Reason);
    }

    [Fact]
    public void ParsePaneCapsAHugeScreen()
    {
        var raw = "@@PB ok@@\n" + new string('x', 70 * 1024) + "\n@@PB META w|b|0@@\n";
        var pane = TmuxMirror.ParsePane((0, raw, ""), "", "");
        Assert.True(pane.Ok);
        Assert.True(pane.Text.Length <= 64 * 1024 + 2);
        Assert.EndsWith("…", pane.Text);
    }

    [Fact]
    public void SessionsListComesBackAsNames()
    {
        var ok = TmuxMirror.ParseSessions("work\nnvtop\n", "", 0, "");
        Assert.True(ok.Ok);
        Assert.Equal(["work", "nvtop"], ok.Sessions);

        var noServer = TmuxMirror.ParseSessions("@@PB no-server@@\n", "", 0, "m64");
        Assert.Equal("no-server", noServer.Reason);
        Assert.Equal("m64", noServer.Host);

        var gone = TmuxMirror.ParseSessions("", "ssh: Could not resolve hostname vastai", 255, "vastai");
        Assert.Equal("unreachable", gone.Reason);
        Assert.Contains("Could not resolve", gone.Error);
    }

    private sealed class ShouldNeverRun : Exception;
}
