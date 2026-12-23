#!/usr/bin/env dotnet
#:property TargetFramework=net10.0-windows
#:property PublishAot=false
#:include ../../desktop/Listener.cs
#:include ../../desktop/SshTunnel.cs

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
    catch (InvalidOperationException e) when (e.Message.Contains(reason, StringComparison.Ordinal)) { return; }
    throw new InvalidOperationException("An invalid, busy or unowned endpoint was accepted.");
}

using (var incumbent = new TcpListener(IPAddress.Loopback, 0))
{
    incumbent.Start();
    int busy = ((IPEndPoint)incumbent.LocalEndpoint).Port;
    await RequireRejection("-oProxyCommand", busy, "별칭");
    await RequireRejection("alias\n", busy, "별칭");
    await RequireRejection("invalid alias", busy, "별칭");
    await RequireRejection("example", 1023, "1024");
    await RequireRejection("example", 65536, "65535");
    await RequireRejection("example", busy, "이 PC");
    Check(Listener.Owns(busy, Environment.ProcessId), "The original listener was displaced.");
}
Console.WriteLine("Local input and occupied-port checks passed.");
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
