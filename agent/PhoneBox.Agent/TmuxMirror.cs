using System.Diagnostics;
using System.Text.RegularExpressions;

namespace PhoneBox.Agent;

/// <param name="Ok">Whether a pane came back. The widget keeps the last good frame when a later poll fails.</param>
/// <param name="Host">The ssh alias the pane was read from; "" for this PC's own tmux server.</param>
/// <param name="Reason">What went wrong, when not ok: no-tmux | no-ssh | bad-host | bad-session | no-server | no-session | capture-failed | unreachable | timeout | error.</param>
/// <param name="Error">First line of stderr, for the reasons that carry one.</param>
public sealed record TmuxPane(bool Ok, string Host, string? Session, string? Window, int? Attached, string Text, string? Reason, string? Error);

public sealed record TmuxSessions(bool Ok, string Host, IReadOnlyList<string> Sessions, string? Reason, string? Error);

/// <summary>
/// Mirrors a tmux pane for the tmux mirror widget: <c>tmux capture-pane -p -e</c> of a session on this PC, or of one
/// on a machine reached by the ssh alias in the widget's host option (the names in ~/.ssh/config — the Vast.ai
/// helper scripts keep those fresh, so a rented instance needs no setting here). The pane comes back with its ANSI
/// colours so the widget can draw TUI screens like btop or nvtop as they look in a terminal. Read-only: nothing is
/// ever sent to a session. The remote command is a fixed script; only the (validated) session name varies in it.
/// </summary>
public sealed partial class TmuxMirror(ILogger<TmuxMirror> log)
{
    private const int MaxText = 64 * 1024;
    // An ssh alias or a tmux session name: word characters only, never a leading dash (which ssh or tmux would read
    // as an option), no spaces (the pane script matches sessions by word). 64 chars is far more than any real name.
    [GeneratedRegex("^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$")]
    private static partial Regex NameRx();

    private static readonly Lazy<string?> Tmux = new(() => FindTool("tmux"));
    private static readonly Lazy<string?> Ssh = new(() => FindTool("ssh"));
    private static readonly Lazy<string> SshDir = new(() =>
    {
        var dir = Path.Combine(AppPaths.LocalDir, "ssh-cm");
        try { Directory.CreateDirectory(dir); } catch { }
        return dir;
    });

    internal Func<string, IReadOnlyList<string>, TimeSpan, CancellationToken, Task<(int Code, string Out, string Err)>>? RunnerOverride { get; init; }

    /// <summary>The pane of one tmux session: <paramref name="session"/> empty = the first one the server lists.</summary>
    public async Task<TmuxPane> PaneAsync(string? hostRaw, string? sessionRaw, CancellationToken ct = default)
    {
        var host = (hostRaw ?? "").Trim();
        var session = (sessionRaw ?? "").Trim();
        if (host != "" && !NameRx().IsMatch(host)) return FailPane(host, session, "bad-host", null);
        if (session != "" && !NameRx().IsMatch(session)) return FailPane(host, session, "bad-session", null);

        var call = Command(host, BuildScript(session, host == "" ? Tmux.Value : null));
        if (call.Reason is { } reason) return FailPane(host, session, reason, null);
        return ParsePane(await ExecAsync(call, ct), host, session);
    }

    /// <summary>The session names a host's tmux server lists, for the widget's status and the settings pages.</summary>
    public async Task<TmuxSessions> SessionsAsync(string? hostRaw, CancellationToken ct = default)
    {
        var host = (hostRaw ?? "").Trim();
        if (host != "" && !NameRx().IsMatch(host)) return new TmuxSessions(false, host, [], "bad-host", null);
        var call = Command(host, BuildSessionsScript(host == "" ? Tmux.Value : null));
        if (call.Reason is { } reason) return new TmuxSessions(false, host, [], reason, null);
        var (code, output, error) = await ExecAsync(call, ct);
        return ParseSessions(output, error, code, host);
    }

    private sealed record Call(string? Reason, string Exe, IReadOnlyList<string> Args, TimeSpan Timeout);

    private static Call Command(string host, string script)
    {
        if (host == "")
        {
            // this PC's own tmux server; /bin/sh runs the script with the tmux path baked in
            if (Tmux.Value is null) return new Call("no-tmux", "", [], TimeSpan.Zero);
            return new Call(null, "/bin/sh", ["-c", script], TimeSpan.FromSeconds(6));
        }
        if (Ssh.Value is null) return new Call("no-ssh", "", [], TimeSpan.Zero);
        var args = new List<string> { "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4" };
        if (!OperatingSystem.IsWindows())
        {
            // the phone polls every couple of seconds: keep one connection per host alive for a minute so the
            // polls after the first are a few milliseconds instead of a fresh handshake
            args.AddRange(["-o", "ControlMaster=auto", "-o", $"ControlPath={Path.Combine(SshDir.Value, "%r@%h-%p")}", "-o", "ControlPersist=60"]);
        }
        args.Add(host);
        args.Add(script); // ssh hands the rest of its arguments to the remote shell as one command
        return new Call(null, Ssh.Value, args, TimeSpan.FromSeconds(15));
    }

    private async Task<(int Code, string Out, string Err)> ExecAsync(Call call, CancellationToken ct)
    {
        try
        {
            return RunnerOverride is { } run
                ? await run(call.Exe, call.Args, call.Timeout, ct)
                : await Run(call.Exe, call.Args, call.Timeout, ct);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return (-2, "", "timeout"); // our own bound, not the phone hanging up
        }
        catch (Exception ex)
        {
            log.LogDebug("tmux {Exe} failed: {Msg}", call.Exe, ex.Message);
            return (-1, "", ex.Message);
        }
    }

    /// <summary>The script the shell runs, on this PC or over ssh. Prints one marker line the parsers below read;
    /// the pane text goes between the ok and META markers so it can contain anything but those two lines. Plain
    /// raw string with tokens rather than interpolation: the script is full of braces and $ signs of its own.</summary>
    internal static string BuildScript(string session, string? tmuxPath) =>
        Script.Replace("__TMUXBIN__", tmuxPath ?? "tmux").Replace("__SESSION__", session);

    internal static string BuildSessionsScript(string? tmuxPath) =>
        SessionsScript.Replace("__TMUXBIN__", tmuxPath ?? "tmux");

    private const string Script = """
        tmuxbin='__TMUXBIN__'
        command -v "$tmuxbin" >/dev/null 2>&1 || { echo '@@PB no-tmux@@'; exit 0; }
        list=$("$tmuxbin" list-sessions -F '#{session_name}' 2>/dev/null) || { echo '@@PB no-server@@'; exit 0; }
        nl='
        '
        if [ -n '__SESSION__' ]; then
          hit=''
          for s in $list; do [ "$s" = '__SESSION__' ] && hit=$s; done
          [ -n "$hit" ] || { echo '@@PB no-session@@'; exit 0; }
        else
          hit=${list%%"$nl"*}
        fi
        [ -n "$hit" ] || { echo '@@PB no-session@@'; exit 0; }
        out=$("$tmuxbin" capture-pane -p -e -t "$hit" 2>/dev/null) || { echo '@@PB capture-failed@@'; exit 0; }
        meta=$("$tmuxbin" display-message -p -t "$hit" '#{session_name}|#{window_name}|#{session_attached}' 2>/dev/null)
        printf '@@PB ok@@\n%s\n@@PB META %s@@\n' "$out" "$meta"
        """;

    private const string SessionsScript = """
        tmuxbin='__TMUXBIN__'
        command -v "$tmuxbin" >/dev/null 2>&1 || { echo '@@PB no-tmux@@'; exit 0; }
        "$tmuxbin" list-sessions -F '#{session_name}' 2>/dev/null || { echo '@@PB no-server@@'; exit 0; }
        """;

    internal static TmuxPane ParsePane((int Code, string Out, string Err) res, string host, string session)
    {
        var (code, output, error) = res;
        if (code == -2) return new TmuxPane(false, host, session, null, null, "", "timeout", null);
        foreach (var reason in new[] { "no-tmux", "no-server", "no-session", "capture-failed" })
            if (output.Contains("@@PB " + reason + "@@", StringComparison.Ordinal))
                return new TmuxPane(false, host, session, null, null, "", reason, null);
        const string okMark = "@@PB ok@@\n";
        var at = output.IndexOf(okMark, StringComparison.Ordinal);
        if (at < 0)
        {
            // ssh itself failed (255: unreachable, refused, host key) or the remote shell could not run the script
            var reason = code == 255 ? "unreachable" : "error";
            var detail = FirstLine(error) ?? FirstLine(output);
            return new TmuxPane(false, host, session, null, null, "", reason, detail);
        }
        var body = output[(at + okMark.Length)..];
        string text = body;
        string? sess = null, window = null;
        int? attached = null;
        var metaAt = body.LastIndexOf("\n@@PB META ", StringComparison.Ordinal);
        if (metaAt < 0) text = body.TrimEnd('\n', '\r'); // no meta line: a truncated dump, keep the text as it is
        else
        {
            text = body[..metaAt];
            // session|window|attached — a window name may hold '|', so only the ends are split off
            var meta = body[(metaAt + "\n@@PB META ".Length)..].TrimEnd('\n', '\r');
            if (meta.EndsWith("@@", StringComparison.Ordinal)) meta = meta[..^2]; // the marker's closing @@
            var parts = meta.Split('|');
            if (parts.Length >= 1) sess = parts[0];
            if (parts.Length >= 3 && int.TryParse(parts[^1], out var n)) attached = n;
            if (parts.Length >= 3) window = string.Join("|", parts[1..^1]);
        }
        if (sess is null) sess = session == "" ? null : session;
        if (text.Length > MaxText) text = text[..MaxText] + "\n…";
        return new TmuxPane(true, host, sess, string.IsNullOrEmpty(window) ? null : window, attached, text, null, null);
    }

    internal static TmuxSessions ParseSessions(string output, string error, int code, string host)
    {
        if (code == -2) return new TmuxSessions(false, host, [], "timeout", null);
        foreach (var reason in new[] { "no-tmux", "no-server" })
            if (output.Contains("@@PB " + reason + "@@", StringComparison.Ordinal))
                return new TmuxSessions(false, host, [], reason, null);
        if (code != 0)
            return new TmuxSessions(false, host, [], code == 255 ? "unreachable" : "error", FirstLine(error) ?? FirstLine(output));
        var names = output.Split('\n')
            .Select(l => l.Trim())
            .Where(l => l.Length > 0 && !l.StartsWith("@@PB ", StringComparison.Ordinal))
            .ToList();
        return new TmuxSessions(true, host, names, null, null);
    }

    private static async Task<(int Code, string Out, string Err)> Run(string exe, IReadOnlyList<string> args, TimeSpan timeout, CancellationToken ct)
    {
        var psi = new ProcessStartInfo(exe)
        {
            RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true,
            WorkingDirectory = AppPaths.NeutralCwd,
        };
        if (!OperatingSystem.IsWindows())
        {
            // a GUI-launched agent can lack the usual directories in PATH; append only the missing ones
            var path = Environment.GetEnvironmentVariable("PATH") ?? "/usr/bin:/bin";
            var parts = path.Split(':', StringSplitOptions.RemoveEmptyEntries);
            foreach (var dir in new[] { "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin" })
                if (!parts.Contains(dir)) path += ":" + dir;
            psi.Environment["PATH"] = path;
        }
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = Process.Start(psi)!;
        using var bound = CancellationTokenSource.CreateLinkedTokenSource(ct);
        bound.CancelAfter(timeout);
        var stdout = p.StandardOutput.ReadToEndAsync(bound.Token);
        var stderr = p.StandardError.ReadToEndAsync(bound.Token);
        try
        {
            await p.WaitForExitAsync(bound.Token);
            return (p.ExitCode, await stdout, await stderr);
        }
        catch (OperationCanceledException) { try { p.Kill(true); } catch { } throw; }
    }

    private static string? FindTool(string name)
    {
        var exe = OperatingSystem.IsWindows() ? ".exe" : "";
        var sep = OperatingSystem.IsWindows() ? ';' : ':';
        var dirs = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(sep, StringSplitOptions.RemoveEmptyEntries).ToList();
        if (!OperatingSystem.IsWindows()) dirs.AddRange(["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"]);
        foreach (var d in dirs)
        {
            var f = Path.Combine(d.Trim(), name + exe);
            if (File.Exists(f)) return f;
        }
        return null;
    }

    private static TmuxPane FailPane(string host, string session, string reason, string? error) =>
        new(false, host, session == "" ? null : session, null, null, "", reason, error);

    private static string? FirstLine(string s) => s.Split('\n', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault()?.Trim();
}
