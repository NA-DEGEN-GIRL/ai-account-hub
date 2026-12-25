#!/usr/bin/env dotnet
#:property TargetFramework=net10.0-windows
#:property PublishAot=false
#:include ../../desktop/Listener.cs
#:include ../../desktop/SshTunnel.cs
#:include ../../desktop/UserErrorException.cs

// Windows + .NET 10. Omit arguments for local checks, or use the following for a real tunnel.
// dotnet run --file test/desktop/ssh.cs -- <SSH-alias> <server-port>
// The remote service may be started if inactive. No user data is changed or printed.
using AccountHub.Desktop;
using System.Net;
using System.Net.Sockets;

static void Check(bool ok, string message)
{
    if (!ok) throw new InvalidOperationException(message);
}

static async Task RequireRejection(string alias, int port, string reason)
{
    try { using var unexpected = await SshTunnel.OpenAsync(alias, port, CancellationToken.None); }
    catch (UserErrorException e) when (e.Message.Contains(reason, StringComparison.Ordinal)) { return; }
    throw new InvalidOperationException("An invalid, busy or unowned endpoint was accepted.");
}

using (var incumbent = new TcpListener(IPAddress.Loopback, 0))
{
    incumbent.Start();
    int busy = ((IPEndPoint)incumbent.LocalEndpoint).Port;
    string sentinel = "Hub_Key_" + Guid.NewGuid().ToString("N");
    Environment.SetEnvironmentVariable(sentinel, "test-only");
    try
    {
        var command = SshTunnel.ClientCommand("example.invalid", busy);
        Check(!command.Environment.Keys.Any(name => name.StartsWith("HUB_KEY_", StringComparison.OrdinalIgnoreCase)),
            "The tunnel inherited a local API key variable.");
        Check(Environment.GetEnvironmentVariable(sentinel) == "test-only", "The app environment changed.");
    }
    finally { Environment.SetEnvironmentVariable(sentinel, null); }
    await RequireRejection("-oProxyCommand", busy, "별칭");
    await RequireRejection("alias\n", busy, "별칭");
    await RequireRejection("invalid alias", busy, "별칭");
    await RequireRejection("example", 1023, "1024");
    await RequireRejection("example", 65536, "65535");
    await RequireRejection("example", busy, "이 PC");
    Check(Listener.Owns(busy, Environment.ProcessId), "The original listener was displaced.");
    Check(!Listener.Owns(busy, 0), "A different PID was accepted as owner.");

    // Use only a temporary config and -G. The actual forwarding port remains occupied
    // throughout and these checks never start a connection or bind another listener.
    string config = Path.GetTempFileName();
    int other = busy == 65535 ? busy - 1 : busy + 1;
    try
    {
        async Task Preflight(string setting, string? rejection = null, bool wrongEndpoint = false)
        {
            // Bound each ssh -G invocation independently on busy Windows hosts.
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            File.WriteAllText(config, $"Host example.invalid\n    {setting}\n");
            var command = SshTunnel.ClientCommand("example.invalid", busy);
            command.ArgumentList.Insert(0, "-F");
            command.ArgumentList.Insert(1, config);
            if (wrongEndpoint)
                command.ArgumentList[command.ArgumentList.IndexOf("-L") + 1] = $"127.0.0.1:{busy}:127.0.0.1:{other}";
            try { await SshTunnel.CheckForwardsAsync(command, busy, timeout.Token); }
            catch (UserErrorException e) when (rejection != null && e.Message.Contains(rejection, StringComparison.Ordinal)) { return; }
            Check(rejection == null, "Unsafe or invalid SSH settings were accepted.");
            Check(!command.ArgumentList.Contains("-G"), "Preflight flag leaked into the actual command.");
        }
        await Preflight("");
        await Preflight($"LocalForward 127.0.0.1:{other} 127.0.0.1:{busy}", "충돌");
        await Preflight($"RemoteForward 127.0.0.1:{other} 127.0.0.1:{busy}", "충돌");
        await Preflight($"DynamicForward 127.0.0.1:{other}", "충돌");
        await Preflight("ClearAllForwardings yes", "충돌");
        await Preflight("", "충돌", wrongEndpoint: true);
        await Preflight("InvalidHubTestOption yes", "SSH 설정");
    }
    finally { File.Delete(config); }
    incumbent.Stop();
    Check(!Listener.Owns(busy, Environment.ProcessId), "A closed listener still counted as owned.");
}
Console.WriteLine("Local input, listener ownership and offline SSH configuration checks passed.");
if (args.Length == 0) return;
if (args.Length != 2 || !int.TryParse(args[1], out int port))
    throw new ArgumentException("Pass an SSH alias and server port, or omit both.");

for (int attempt = 0; attempt < 2; attempt++)
{
    using var lifetime = new CancellationTokenSource();
    using var tunnel = await SshTunnel.OpenAsync(args[0], port, lifetime.Token);
    Check(tunnel.IsAlive && Listener.Owns(port, tunnel.ProcessId), "SSH is not the listener owner.");
    Check(tunnel.Origin == new Uri($"http://127.0.0.1:{port}/"), "Unexpected forwarded origin.");
    await RequireRejection(args[0], port, "이 PC");
    Check(tunnel.IsAlive && Listener.Owns(port, tunnel.ProcessId), "A second launch affected SSH.");
    if (attempt == 0) lifetime.Cancel();
    else tunnel.Dispose();
    Check(!tunnel.IsAlive && !Listener.Owns(port, tunnel.ProcessId), "SSH port was not released.");
}
Console.WriteLine("SSH connection, cancellation, reconnection and disposal passed.");
