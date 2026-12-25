using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text.Json;

namespace AccountHub.Desktop;

internal sealed record LocalServer(int ProcessId, int Port, long Started)
{
    public Uri Origin => new($"http://127.0.0.1:{Port}/");
    private sealed record ServerRecord(int ProcessId, string Started, string CliPath, string ExecutablePath, int Port);

    // Win32_Process.CreationDate has microsecond precision, unlike Process.StartTime.
    public bool IsAlive
    {
        get
        {
            try
            {
                using var process = Process.GetProcessById(ProcessId);
                return process.StartTime.ToUniversalTime().Ticks / 10 == Started / 10 && Listener.Owns(Port, ProcessId);
            }
            catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
            { return false; }
        }
    }

    internal static LocalServer? Existing(string home, Installation install, out int startupPort)
    {
        startupPort = 4765;
        try
        {
            string file = Path.Combine(home, "windows-server.json");
            if (!File.Exists(file)) return null;
            var record = JsonSerializer.Deserialize<ServerRecord>(File.ReadAllText(file),
                new JsonSerializerOptions(JsonSerializerDefaults.Web));
            if (record == null || record.Port is < 1024 or > 65535 || record.ProcessId < 1 ||
                !long.TryParse(record.Started, out long ticks)) return null;
            // A reboot leaves the last record in place. Reuse its port only for the
            // same installation. The controller verifies and upgrades legacy records.
            if (string.IsNullOrEmpty(record.CliPath) || string.IsNullOrEmpty(record.ExecutablePath)) return null;
            bool sameHub = string.Equals(record.CliPath, Path.Combine(install.Root, "bin", "ai-account-hub.js"),
                StringComparison.OrdinalIgnoreCase);
            if (sameHub) startupPort = record.Port;
            var service = new LocalServer(record.ProcessId, record.Port, ticks);
            if (!service.IsAlive) return null;
            using var process = Process.GetProcessById(record.ProcessId);
            var path = process.MainModule?.FileName;
            if (!string.Equals(path, record.ExecutablePath, StringComparison.OrdinalIgnoreCase)
                || !string.Equals(Path.GetFileName(path), "node.exe", StringComparison.OrdinalIgnoreCase)
                || !sameHub)
                throw new UserErrorException("같은 저장소를 다른 설치본이 사용 중입니다. 실행 중인 허브의 설치 경로를 확인하세요.");
            return service;
        }
        catch (Exception e) when (e is not UserErrorException &&
            e is IOException or JsonException or ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
        { return null; }
    }

    // Keep startup independent of the window. Closing the UI must not abort the
    // PowerShell controller between creating Node and writing its ownership record.
    private static readonly SemaphoreSlim Startup = new(1, 1);
    public static async Task<LocalServer> OpenAsync(CancellationToken token)
    {
        await Startup.WaitAsync(token);
        try
        {
            var install = Settings.Current.ReadInstall();
            string home = Environment.GetEnvironmentVariable("AI_HUB_HOME") is { Length: > 0 } custom
                ? Path.GetFullPath(custom, install.Root)
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "state", "ai-account-hub");
            var service = Existing(home, install, out int port);
            if (service == null)
            {
                string shell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    "PowerShell", "7", "pwsh.exe");
                if (!File.Exists(shell))
                    shell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
                var start = new ProcessStartInfo(shell)
                {
                    CreateNoWindow = true, UseShellExecute = false, WorkingDirectory = install.Root,
                };
                foreach (var arg in new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned",
                    "-File", Path.Combine(install.Root, "scripts", "windows.ps1"), "Start", "-Port",
                    port.ToString(System.Globalization.CultureInfo.InvariantCulture) })
                    start.ArgumentList.Add(arg);
                start.Environment["AI_HUB_HOME"] = home;
                if (File.Exists(install.Node))
                    start.Environment["PATH"] = Path.GetDirectoryName(install.Node) + ";" + start.Environment["PATH"];
                using var bootstrap = Process.Start(start) ?? throw new UserErrorException("허브를 시작할 수 없습니다.");
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(65));
                try { await bootstrap.WaitForExitAsync(timeout.Token); }
                catch (OperationCanceledException)
                { throw new UserErrorException("시작에 시간이 걸리고 있습니다. 잠시 후 다시 연결하세요."); }
                token.ThrowIfCancellationRequested();
                service = Existing(home, install, out _);
                if (service == null)
                    throw new UserErrorException($"이 PC의 허브를 시작하지 못했습니다. Node.js 설치 상태와 {port}번 포트 사용 여부를 확인하세요.");
            }
            using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
                { Timeout = TimeSpan.FromSeconds(8), MaxResponseContentBufferSize = 256 * 1024 };
            for (int attempt = 0; ; attempt++)
            {
                token.ThrowIfCancellationRequested();
                try
                {
                    if (!service.IsAlive) throw new UserErrorException("로컬 허브와의 연결이 끊겼습니다.");
                    using var response = await client.GetAsync(service.Origin, token);
                    if (response.StatusCode != HttpStatusCode.OK ||
                        !(await response.Content.ReadAsStringAsync(token)).Contains("<title>AI Account Hub</title>") ||
                        !service.IsAlive)
                        throw new UserErrorException("이 PC에서 실행 중인 허브를 확인하지 못했습니다. 잠시 후 다시 연결하세요.");
                    return service;
                }
                catch (Exception e) when (attempt == 0 && !token.IsCancellationRequested &&
                    e is HttpRequestException or OperationCanceledException)
                {
                    // Retry only the health read against the same owner. Do not restart the service.
                    await Task.Delay(1200, token);
                }
            }
        }
        finally { Startup.Release(); }
    }
}
