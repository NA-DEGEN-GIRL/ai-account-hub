using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace AccountHub.Desktop;

internal sealed class SshTunnel : IDisposable
{
    private readonly Process ssh;
    private readonly SafeFileHandle job;
    private CancellationTokenRegistration onCancel;
    private int disposed;

    public Uri Origin { get; }
    public int ProcessId { get; }
    public bool IsAlive
    {
        get
        {
            try { return Volatile.Read(ref disposed) == 0 && !ssh.HasExited; }
            catch (InvalidOperationException) { return false; }
        }
    }

    public static async Task<SshTunnel> OpenAsync(string host, int remotePort, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var command = ClientCommand(host, remotePort);

        // The hub validates both Host and Origin against its listening port.
        // Never hand an existing local service (even another SSH tunnel) to the browser.
        try
        {
            using var probe = new TcpListener(IPAddress.Loopback, remotePort) { ExclusiveAddressUse = true };
            probe.Start();
        }
        catch (SocketException)
        {
            throw new UserErrorException($"이 PC의 {remotePort}번 포트를 사용할 수 없습니다. 기존 SSH 터널이나 사용 중인 프로그램을 확인해 주세요.");
        }

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(25));
        SshTunnel? tunnel = null;
        bool ready = false;
        try
        {
            await CheckForwardsAsync(command, remotePort, deadline.Token).ConfigureAwait(false);
            tunnel = new SshTunnel(command, remotePort);
            // A blocked Windows anonymous pipe read may not observe cancellation
            // until its writer exits. Closing the job also covers a hung SSH handshake.
            using (deadline.Token.Register(static handle => ((SafeFileHandle)handle!).Dispose(), tunnel.job))
                await tunnel.CheckConnectionAsync(deadline.Token).ConfigureAwait(false);
            deadline.Token.ThrowIfCancellationRequested();
            tunnel.onCancel = token.Register(static state => ((SshTunnel)state!).Dispose(), tunnel);
            token.ThrowIfCancellationRequested();
            ready = true;
            return tunnel;
        }
        catch (Exception) when (deadline.IsCancellationRequested)
        {
            token.ThrowIfCancellationRequested();
            throw new UserErrorException("SSH 연결 시간이 초과되었습니다. 네트워크와 원격 서비스를 확인해 주세요.");
        }
        catch (Exception e) when (e is Win32Exception or IOException or HttpRequestException)
        {
            throw new UserErrorException("SSH 터널을 열 수 없습니다. Windows OpenSSH와 서버의 포트 전달 설정을 확인해 주세요.");
        }
        finally
        {
            if (!ready) tunnel?.Dispose();
        }
    }

    internal static ProcessStartInfo ClientCommand(string host, int port)
    {
        if (string.IsNullOrEmpty(host) || !Regex.IsMatch(host, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\z"))
            throw new UserErrorException("SSH 설정에 등록한 호스트 별칭을 입력해 주세요.");
        if (port is < 1024 or > 65535)
            throw new UserErrorException("서버 포트는 1024부터 65535까지 입력할 수 있습니다.");

        // Never search PATH or the current directory for a credential-bearing executable.
        string? client = new[] { Environment.SystemDirectory, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles) }
            .Where(Path.IsPathFullyQualified)
            .Select(root => Path.Combine(root, "OpenSSH", "ssh.exe"))
            .FirstOrDefault(File.Exists);
        if (client == null)
            throw new UserErrorException("Windows OpenSSH 클라이언트가 필요합니다. Windows 선택적 기능에서 설치해 주세요.");
        string number = port.ToString(CultureInfo.InvariantCulture);
        var start = new ProcessStartInfo(client)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false)
        };
        // Keep SendEnv rules from forwarding local keys when opening the dashboard.
        foreach (string name in start.Environment.Keys
            .Where(name => name.StartsWith("HUB_KEY_", StringComparison.OrdinalIgnoreCase)).ToArray())
            start.Environment.Remove(name);
        foreach (string arg in new[]
        {
            "-T", "-a", "-x", "-S", "none",
            // Earlier Windows OpenSSH builds predate these two options.
            "-o", "IgnoreUnknown=ForkAfterAuthentication,StdinNull", "-o", "Tunnel=no",
            "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
            "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
            "-o", "ExitOnForwardFailure=yes", "-o", "GatewayPorts=no", "-o", "ForkAfterAuthentication=no",
            "-o", "StdinNull=no", "-o", "PermitLocalCommand=no", "-o", "RemoteCommand=none",
            "-L", $"127.0.0.1:{number}:127.0.0.1:{number}", host, "bash", "-s", "--", number
        }) start.ArgumentList.Add(arg);
        return start;
    }

    // Evaluate Host, Match and Include rules with the same client and arguments.
    // An SSH config can add forwards even with a command-line -L. -G never opens them.
    internal static async Task CheckForwardsAsync(ProcessStartInfo command, int port, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        command.ArgumentList.Insert(0, "-G");
        using var check = new Process { StartInfo = command };
        check.Start();
        check.BeginErrorReadLine();
        check.StandardInput.Close();
        using var abort = token.Register(() =>
        {
            try { if (!check.HasExited) check.Kill(entireProcessTree: true); }
            catch (Exception e) when (e is InvalidOperationException or Win32Exception) { }
        });

        // Inspect only forwarding fields. Never log ssh -G output or stderr.
        string endpoint = "[127.0.0.1]:" + port.ToString(CultureInfo.InvariantCulture);
        bool hasLocal = false, clearDisabled = false, conflict = false;
        while (await check.StandardOutput.ReadLineAsync(token).ConfigureAwait(false) is { } line)
        {
            var fields = line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (fields.Length == 0) continue;
            switch (fields[0].ToLowerInvariant())
            {
                case "clearallforwardings":
                    clearDisabled = fields.Length == 2 && fields[1] == "no";
                    conflict |= !clearDisabled;
                    break;
                case "localforward":
                    conflict |= hasLocal || fields.Length != 3 || fields[1] != endpoint || fields[2] != endpoint;
                    hasLocal = true;
                    break;
                case "remoteforward":
                case "dynamicforward":
                    conflict = true;
                    break;
            }
        }
        await check.WaitForExitAsync(token).ConfigureAwait(false);
        if (check.ExitCode != 0)
            throw new UserErrorException("SSH 설정을 확인할 수 없습니다. SSH 별칭과 Windows OpenSSH 버전을 확인해 주세요.");
        if (!hasLocal || !clearDisabled || conflict)
            throw new UserErrorException("SSH 포트 전달 설정이 충돌합니다. 추가 포트 전달이나 전달 차단 설정이 없는 별칭을 사용해 주세요.");
        command.ArgumentList.RemoveAt(0);
    }

    private SshTunnel(ProcessStartInfo start, int port)
    {
        Origin = new Uri($"http://127.0.0.1:{port}/");
        ssh = new Process { StartInfo = start };
        job = CreateJobObjectW(0, 0);
        try
        {
            var limits = new JobLimits { LimitFlags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf<JobLimits>()))
                throw new UserErrorException("SSH 연결을 안전하게 관리할 수 없습니다. Windows 실행 환경을 확인해 주세요.");
            ssh.Start();
            ProcessId = ssh.Id;
            if (!AssignProcessToJobObject(job, ssh.SafeHandle))
                throw new UserErrorException("SSH 프로세스를 앱에 연결할 수 없습니다. Windows 실행 환경을 확인해 주세요.");
            ssh.BeginErrorReadLine(); // Drain locally. Never display or persist SSH diagnostics.
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    // Send a fixed script over stdin. The only remote argument is a validated decimal port.
    // Keeping stdin open ties this shell to the app without changing the service lifetime.
    private const string CheckService = """
        unit=ai-account-hub.service
        port=$1
        fail() { echo HUB_UNAVAILABLE; exit 1; }
        state=$(systemctl --user show "$unit" --property=ActiveState --value) || fail
        case "$state" in
          inactive|failed) systemctl --user start --no-block "$unit" || fail ;;
          active|activating|reloading|refreshing) ;;
          *) fail ;;
        esac
        for attempt in {1..48}; do
          pid=$(systemctl --user show "$unit" --property=MainPID --value) || fail
          if [[ "$pid" =~ ^[1-9][0-9]*$ ]] &&
            ss -H -4 -lntp "sport = :$port" | awk -v address="127.0.0.1:$port" -v pid="$pid" '
              $4 == address && index($0, "pid=" pid ",") { owned = 1 }
              END { exit !(NR == 1 && owned) }
            '; then
            echo HUB_READY
            # A timeout is >128. EOF means the app has gone away.
            # Check the original process without spawning background watchdogs.
            while [[ -d /proc/$pid ]]; do
              IFS= read -r -t 3 || (( $? > 128 )) || exit 0
            done
            exit 0
          fi
          sleep 0.25
        done
        fail
        """;

    private async Task CheckConnectionAsync(CancellationToken token)
    {
        await ssh.StandardInput.WriteAsync((CheckService.ReplaceLineEndings("\n") + "\n").AsMemory(), token).ConfigureAwait(false);
        await ssh.StandardInput.FlushAsync(token).ConfigureAwait(false);
        while (true)
        {
            string? line = await ssh.StandardOutput.ReadLineAsync(token).ConfigureAwait(false);
            if (line == "HUB_READY") break;
            if (line == "HUB_UNAVAILABLE")
                throw new UserErrorException("원격 Account Hub 서비스를 확인할 수 없습니다. 서버 설치 상태와 지정한 포트를 확인해 주세요.");
            if (line == null)
                throw new UserErrorException("SSH에 연결할 수 없습니다. 터미널에서 SSH 별칭으로 접속해 호스트 키와 자동 로그인을 확인해 주세요.");
        }

        if (!IsAlive || !Listener.Owns(Origin.Port, ProcessId))
            throw new UserErrorException("이 앱이 연 SSH 포트를 확인할 수 없습니다. 기존 터널을 닫고 다시 연결해 주세요.");
        using var client = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
        {
            MaxResponseContentBufferSize = 256 * 1024
        };
        string html = await client.GetStringAsync(Origin, token).ConfigureAwait(false);
        if (!html.Contains("<title>AI Account Hub</title>", StringComparison.Ordinal)
            || !IsAlive || !Listener.Owns(Origin.Port, ProcessId))
            throw new UserErrorException("SSH로 연결한 서버가 Account Hub인지 확인하지 못했습니다.");
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        onCancel.Unregister();
        job.Dispose();
        try
        {
            // Also handles a process that could not be assigned to the job at startup.
            if (!ssh.HasExited) ssh.Kill();
            ssh.WaitForExit(500);
        }
        catch (Exception e) when (e is InvalidOperationException or Win32Exception) { }
        finally { ssh.Dispose(); }
    }

    // A Windows job closes the owned SSH process even if the UI terminates unexpectedly.
    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public nuint MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public nuint Affinity;
        public uint PriorityClass, SchedulingClass;
        public ulong ReadCount, WriteCount, OtherCount, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessLimit, JobLimit, PeakProcess, PeakJob;
    }

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern SafeFileHandle CreateJobObjectW(nint attributes, nint name);

    [DllImport("kernel32.dll")]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref JobLimits limits, int size);

    [DllImport("kernel32.dll")]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle process);
}
