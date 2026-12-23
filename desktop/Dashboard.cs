using System.Diagnostics;
using System.IO;
using System.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace AccountHub.Desktop;

internal sealed class Dashboard : IDisposable
{
    public readonly WebView2 Browser = new() { AllowExternalDrop = false };
    private readonly CancellationTokenSource lifetime = new();
    private LocalServer? local;
    private SshTunnel? tunnel;
    private bool disposed;
    public bool Ready { get; private set; }
    public bool Connected => !disposed && (local?.IsAlive ??
        (tunnel?.IsAlive == true && Listener.Owns(tunnel.Origin.Port, tunnel.ProcessId)));
    public event Action? Lost;

    private async Task<Uri> OpenServiceAsync(RemoteProfile? profile, CancellationToken token)
    {
        if (profile == null)
        {
            local = await LocalServer.OpenAsync(token);
            return local.Origin;
        }
        tunnel = await SshTunnel.OpenAsync(profile.Host, profile.Port, token);
        return tunnel.Origin;
    }

    public async Task ConnectAsync(RemoteProfile? profile)
    {
        var token = lifetime.Token;
        Browser.CreationProperties = new CoreWebView2CreationProperties
        {
            UserDataFolder = Path.Combine(Settings.Current.DirectoryPath, "WebView2", profile == null ? "Local" : "SSH"),
            IsInPrivateModeEnabled = true,
        };
        // Start the rendering engine while the service or SSH tunnel is starting.
        // No navigation takes place until ownership and readiness are verified.
        var engine = Browser.EnsureCoreWebView2Async().WaitAsync(TimeSpan.FromSeconds(25), token);
        var opening = OpenServiceAsync(profile, token);
        // Let the caller dispose this page and cancel the other operation on first failure.
        await foreach (var finished in Task.WhenEach(engine, opening)) await finished;
        var origin = await opening;
        token.ThrowIfCancellationRequested();
        var core = Browser.CoreWebView2;
        var settings = core.Settings;
        settings.AreDevToolsEnabled = false;
        settings.AreDefaultContextMenusEnabled = false;
        settings.AreHostObjectsAllowed = false;
        settings.IsWebMessageEnabled = false;
        settings.IsGeneralAutofillEnabled = false;
        settings.IsPasswordAutosaveEnabled = false;
        settings.AreDefaultScriptDialogsEnabled = true;
        settings.IsStatusBarEnabled = false;
        core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        core.DownloadStarting += (_, e) => e.Cancel = true;
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (e.IsUserInitiated && Connected && Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) && SignInLink.Allows(uri))
            {
                try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
                catch { MessageBox.Show("기본 브라우저를 열지 못했습니다.", "AI Account Hub"); }
            }
        };
        // Never give a web page a native command channel or forward privileged headers.
        core.NavigationStarting += (_, e) => e.Cancel = e.Uri != origin.AbsoluteUri || !Connected;
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) =>
        {
            if (!e.Request.Uri.StartsWith(origin.AbsoluteUri, StringComparison.Ordinal) || !Connected)
                e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
        };
        var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        core.ProcessFailed += (_, e) =>
        {
            if (e.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited
                or CoreWebView2ProcessFailedKind.RenderProcessExited)
                Browser.Dispatcher.BeginInvoke(() => Lost?.Invoke());
        };
        core.NavigationCompleted += async (_, e) =>
        {
            if (!e.IsSuccess)
            {
                // A second reload or a blocked navigation can supersede an in-flight page.
                if (Ready && e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
                if (Ready) _ = Browser.Dispatcher.BeginInvoke(() => Lost?.Invoke());
                loaded.TrySetResult(false);
                return;
            }
            try
            {
                // LOCAL refers to the service's loopback binding in a browser. Distinguish
                // a forwarded page here without passing any SSH details to that page.
                if (profile != null)
                    await core.ExecuteScriptAsync("document.querySelector('.brand .tag')?.replaceChildren('SSH')");
                loaded.TrySetResult(true);
            }
            catch (Exception) { loaded.TrySetResult(false); }
        };
        core.Navigate(origin.AbsoluteUri);
        if (!await loaded.Task.WaitAsync(TimeSpan.FromSeconds(25), token))
            throw new UserErrorException("계정 관리 화면을 열 수 없습니다. 다시 연결해 주세요.");
        // Only report success after the dashboard has authenticated its own summary request.
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(25));
        while (true)
        {
            if (!Connected) throw new UserErrorException("관리 화면을 여는 동안 연결이 끊겼습니다. 다시 연결해 주세요.");
            if (await core.ExecuteScriptAsync("document.getElementById('main')?.hidden === false")
                .WaitAsync(deadline.Token) == "true") break;
            await Task.Delay(120, deadline.Token);
        }
        token.ThrowIfCancellationRequested();
        Ready = true;
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        lifetime.Cancel();
        Lost = null;
        Browser.Dispose();
        tunnel?.Dispose();
        lifetime.Dispose();
    }
}
