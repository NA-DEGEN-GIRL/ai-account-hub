#!/usr/bin/env dotnet
#:property TargetFramework=net10.0-windows
#:property PublishAot=false
#:include ../../desktop/UserErrorException.cs
#:include ../../desktop/Settings.cs
#:include ../../desktop/Listener.cs
#:include ../../desktop/LocalServer.cs
#:include ../../desktop/SignInLink.cs

using AccountHub.Desktop;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;

static void Check(bool ok, string message)
{
    if (!ok) throw new InvalidOperationException(message);
}

static void Reject(Action action)
{
    try { action(); }
    catch (UserErrorException) { return; }
    throw new InvalidOperationException("Expected an actionable validation error.");
}

var temp = Directory.CreateTempSubdirectory("hub-settings-");
try
{
    var folder = Path.Combine(temp.FullName, "settings");
    var store = new Settings(folder);
    store.Save(null);
    Check(store.ReadProfile() == null && !Directory.Exists(folder), "Unexpected initial profile.");
    Reject(() => store.ReadInstall());
    var profile = new RemoteProfile("Private host", "hub-host", 4766);
    store.Save(profile);
    Reject(() => store.Save(profile with { Label = "invalid\nlabel" }));
    Reject(() => store.Save(profile with { Host = "user@host" }));
    Reject(() => store.Save(profile with { Port = 80 }));
    Check(store.ReadProfile() == profile, "Invalid input damaged the previous profile.");
    store.Save(profile with { Label = "Renamed" });
    Check(store.ReadProfile()?.Label == "Renamed", "Replacing a profile failed.");
    File.WriteAllText(Path.Combine(folder, "installation.json"), "{}");
    Reject(() => store.ReadInstall());
    store.Save(null);
    Check(store.ReadProfile() == null && Directory.GetFiles(folder).Length == 1,
        "Removing a connection changed other settings or left a temp file.");
    var install = new Installation(folder, Path.Combine(folder, "node.exe"));
    string serviceFile = Path.Combine(folder, "windows-server.json");
    File.WriteAllText(serviceFile, System.Text.Json.JsonSerializer.Serialize(new {
        processId = Environment.ProcessId, started = "1", port = 24001, executablePath = install.Node,
        cliPath = Path.Combine(folder, "bin", "ai-account-hub.js")
    }));
    Check(LocalServer.Existing(folder, install, out int lastPort) == null && lastPort == 24001,
        "Reboot should preserve a custom port without adopting a stale process.");
    Check(LocalServer.Existing(folder, install with { Root = temp.FullName }, out int other) == null && other == 4765,
        "Another project's port was reused.");
    File.WriteAllText(serviceFile, "{");
    Check(LocalServer.Existing(folder, install, out int damaged) == null && damaged == 4765,
        "A damaged record should allow a safe default launch.");
}
finally { temp.Delete(true); }

using (var process = Process.GetCurrentProcess())
using (var socket = new TcpListener(IPAddress.Loopback, 0))
{
    socket.Start();
    int port = ((IPEndPoint)socket.LocalEndpoint).Port;
    long ticks = process.StartTime.ToUniversalTime().Ticks;
    var current = new LocalServer(process.Id, port, ticks - ticks % 10);
    Check(current.IsAlive && !(current with { Started = ticks + 10 }).IsAlive, "Invalid process identity.");
    socket.Stop();
    Check(!current.IsAlive, "A closed listener was accepted.");
}

foreach (string url in new[] { "https://auth.openai.com/codex/device", "https://auth.meta.com/oauth/device/?code=ABCD-EFGH",
    "https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3FredirectTarget%3Dcli%26challenge%3Dx%26uuid%3Dy" })
    Check(SignInLink.Allows(new Uri(url)), "Expected login page was blocked.");
foreach (string url in new[] { "http://auth.openai.com/codex/device", "https://user@auth.openai.com/codex/device",
    "https://auth.openai.com.example.org/codex/device", "https://auth.openai.com:444/codex/device",
    "https://auth.meta.com/oauth/device/#x", "https://cursor.com/api/auth/other", "file:///example.txt" })
    Check(!SignInLink.Allows(new Uri(url)), "Unexpected external navigation.");
Console.WriteLine("Isolated profile, installation, local process and sign-in checks passed.");
