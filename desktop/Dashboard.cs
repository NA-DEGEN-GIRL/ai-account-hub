using System.Diagnostics;
using System.Windows.Controls;

namespace AccountHub.Desktop;

internal sealed class Dashboard : IDisposable
{
    private readonly CancellationTokenSource lifetime = new();
    private LocalServer? local;
    private SshTunnel? tunnel;
    private HubSession? session;
    private HubBoard? board;
    private bool disposed;
    private readonly Stopwatch elapsed = Stopwatch.StartNew();
    private readonly List<string> steps = [];
    public readonly Grid View = new();
    public bool Ready => board != null;
    public bool Connected => !disposed && (local?.IsAlive ??
        (tunnel?.IsAlive == true && Listener.Owns(tunnel.Origin.Port, tunnel.ProcessId)));
    public string Progress { get; private set; } = "";
    public string Timing => string.Join(Environment.NewLine, steps);
    public event Action? ProgressChanged;

    private void Report(string message)
    {
        Progress = message;
        steps.Add($"{elapsed.Elapsed.TotalSeconds:0.00}초  {message}");
        ProgressChanged?.Invoke();
    }

    public async Task ConnectAsync(RemoteProfile? profile)
    {
        var token = lifetime.Token;
        Uri origin;
        if (profile == null)
        {
            Report("이 PC의 허브와 연결 포트를 확인하고 있습니다.");
            // Process and port checks can be slow on a busy Windows host.
            local = await Task.Run(() => LocalServer.OpenAsync(token), token);
            origin = local.Origin;
        }
        else
        {
            Report("SSH 터널을 열고 서버의 허브를 확인하고 있습니다.");
            var opened = await Task.Run(() => SshTunnel.OpenAsync(profile.Host, profile.Port, token), token);
            if (token.IsCancellationRequested)
            {
                opened.Dispose();
                token.ThrowIfCancellationRequested();
            }
            tunnel = opened;
            origin = opened.Origin;
        }
        token.ThrowIfCancellationRequested();
        session = new HubSession(origin, () => Connected, token);
        Report("계정 목록과 호출 순서를 불러오고 있습니다.");
        try { await session.RefreshAsync(token); }
        catch (UserErrorException e) when (e.Status is 408 or 502 or 503 or 504 && Connected)
        {
            Report("허브 응답이 늦어 계정 목록을 한 번 더 확인합니다.");
            await Task.Delay(1200, token);
            await session.RefreshAsync(token);
        }
        token.ThrowIfCancellationRequested();
        board = new HubBoard(session);
        View.Children.Add(board);
        Report("계정 관리 화면 준비 완료");
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        ProgressChanged = null;
        lifetime.Cancel();
        board?.Dispose();
        session?.Dispose();
        tunnel?.Dispose();
        lifetime.Dispose();
    }
}
