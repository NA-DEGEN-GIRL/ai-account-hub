using System.Diagnostics;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace AccountHub.Desktop;

internal sealed partial class AccountDialog
{
    private bool authPending, paused;
    private int authGeneration;
    private string authAction = "";
    private Uri? signInUri;

    private void ConfigureAuth()
    {
        ShowIf(AuthCard, true);
        AuthHint.Text = Mode == "system"
            ? "기본 CLI와 로그인을 공유합니다. 허브 호출만 중단하려면 목록에서 계정을 끄세요."
            : "이 전용 프로필의 로그인만 변경합니다. 허브 호출만 중단하려면 목록에서 계정을 끄세요.";
        CommandHint.Text = session.Snapshot.Str("platform") == "win32"
            ? "이 허브가 실행 중인 컴퓨터의 PowerShell에서 아래 명령을 실행하세요."
            : "허브가 실행 중인 서버에 SSH로 접속해 아래 명령을 실행하세요.";
        authAction = account.Str("auth");
        if (authAction.Length > 0 || account.Flag("authFallback"))
            Loaded += async (_, _) => await ObserveAuthAsync("status");
        UpdateAuthButtons();
    }

    private void UpdateAuthButtons()
    {
        bool signedIn = account.Str("status") is "ready" or "file-present" or "api-login" or "plugin-missing" or "quota-exhausted";
        Login.Style = (Style)FindResource(signedIn ? "Secondary" : "Primary");
        Relogin.Style = (Style)FindResource(signedIn ? "Primary" : "Secondary");
        ShowIf(AuthActions, !authPending);
        ShowIf(CancelAuth, authPending);
        ShowIf(PendingHint, authPending && !paused);
        CancelAuth.Content = paused ? "인증 상태 다시 확인" : "인증 취소";
        RemoveAccount.IsEnabled = !authPending && !busy;
        SaveNames.IsEnabled = !authPending;
    }

    private void ClearSteps()
    {
        signInUri = null;
        Code.Clear();
        Command.Clear();
        ShowIf(AuthLink, false);
        ShowIf(DeviceStep, false);
        ShowIf(CommandStep, false);
    }

    private void AuthStatus(string message, bool error = false)
    {
        AuthMessage.Text = message;
        AuthMessage.Foreground = error ? Brushes.Firebrick : Brushes.Teal;
    }

    private void ShowSteps(JsonObject result)
    {
        var url = result.Str("url");
        signInUri = Uri.TryCreate(url, UriKind.Absolute, out var link) && SignInLink.Allows(link) ? link : null;
        ShowIf(AuthLink, signInUri != null);
        Code.Text = result.Str("code");
        Command.Text = result.Str("command");
        ShowIf(DeviceStep, Code.Text.Length > 0 && signInUri != null);
        ShowIf(CommandStep, Command.Text.Length > 0);
        CheckLogin.Content = authAction == "logout" ? "로그아웃 완료 확인" : "로그인 완료 확인";
        if (url.Length > 0 && signInUri == null) AuthStatus("인증 주소를 확인할 수 없어 열지 않았습니다.", true);
    }

    private async void AuthClick(object sender, RoutedEventArgs e)
    {
        if (authPending || sender is not Button { Tag: string action, Content: string label }) return;
        await RunAsync(async () =>
        {
            Notify("현재 계정을 확인하고 있습니다.");
            var fresh = await session.PostAsync("/api/identity", Target, token);
            token.ThrowIfCancellationRequested();
            if (fresh.Flag("busy")) throw new UserErrorException("계정이 사용 중입니다. 잠시 후 다시 확인하세요.");
            var scope = Mode == "system" ? "기본 CLI와 이 로그인을 공유하는 다른 프로그램에도 영향을 줍니다."
                : "이 전용 프로필의 로그인만 변경합니다.";
            if (action != "login") scope += "\n현재 로그인 정보와 저장된 API 키가 삭제될 수 있습니다.";
            if (action == "relogin") scope += "\n먼저 로그아웃합니다. 중간에 취소해도 기존 로그인은 복원되지 않습니다.";
            Notify("");
            if (!Confirm(label + "하시겠어요?", scope, fresh.Str("identity"))) return;
            authAction = action;
            _ = ObserveAuthAsync("start");
        });
    }

    private async void CancelAuthClick(object sender, RoutedEventArgs e)
    {
        if (authPending) await ObserveAuthAsync(paused ? "status" : "cancel");
    }

    // A lost response may still have started a login. Retry only the read-only status
    // operation. Cancellation supersedes any in-flight poll and never repeats a write.
    private async Task ObserveAuthAsync(string op)
    {
        var version = ++authGeneration;
        bool Current() => !token.IsCancellationRequested && authGeneration == version;
        if (!Current()) return;
        bool cancelling = op == "cancel", uncertain = false;
        bool refreshPending = op == "start";
        authPending = true;
        paused = false;
        ClearSteps();
        UpdateAuthButtons();
        CancelAuth.IsEnabled = false;
        AuthStatus(cancelling ? "취소 중입니다." : "인증 상태를 확인하고 있습니다.");
        int failures = 0;
        int[] backoff = [1000, 2500, 5000];
        try
        {
            while (Current())
            {
                JsonObject result;
                try
                {
                    result = op == "start"
                        ? await session.PostAsync("/api/auth", new { id, action = authAction, confirm = true, expectedRegistration = registration }, token)
                        : await session.PostAsync("/api/auth/" + op, Target, token);
                }
                catch (UserErrorException e) when (e.Status == 409 || op == "start" && e.Status is >= 400 and < 500 and not 408)
                {
                    if (!Current()) return;
                    ClearSteps();
                    AuthStatus(e.Message, true);
                    await RefreshAuthAsync(version);
                    return;
                }
                catch (Exception)
                {
                    if (!Current()) return;
                    if (op == "start") uncertain = true;
                    if (op == "cancel") cancelling = false;
                    ClearSteps();
                    if (failures == backoff.Length)
                    {
                        paused = true;
                        AuthStatus("인증 상태를 확인할 수 없습니다. 연결을 확인한 뒤 다시 조회하세요.", true);
                        return;
                    }
                    op = "status";
                    AuthStatus("인증 상태를 다시 확인하고 있습니다.");
                    await Task.Delay(backoff[failures++], token);
                    continue;
                }
                if (!Current()) return;
                if (result.Str("state") != "pending")
                {
                    ClearSteps();
                    if (!await RefreshAuthAsync(version) || !Current()) return;
                    var action = result.Str("action");
                    if (uncertain || (action.Length > 0 && authAction.Length > 0 && action != authAction) ||
                        (result.Str("state") == "idle" && result.Str("command") == "") ||
                        (long.TryParse(result.Str("loginRevision"), out long previous) &&
                            long.TryParse(account.Str("loginRevision"), out long latest) && previous < latest))
                    {
                        AuthStatus("인증 결과를 확인할 수 없습니다. 현재 계정 상태를 확인하세요.", true);
                        return;
                    }
                    authAction = action;
                    AuthStatus(result.Str("message", "인증 결과를 확인하세요."), result.Str("state") == "error");
                    ShowSteps(result);
                    return;
                }
                failures = 0;
                uncertain = false;
                op = "status";
                if (result.Str("action") != authAction)
                {
                    authAction = result.Str("action");
                    cancelling = false;
                }
                CancelAuth.IsEnabled = !cancelling;
                AuthStatus(cancelling ? "인증 작업을 취소하고 있습니다." : result.Str("message", "인증 진행 중입니다."));
                if (!cancelling) ShowSteps(result);
                if (refreshPending)
                {
                    refreshPending = false;
                    await RefreshAuthAsync(version);
                }
                await Task.Delay(1500, token);
            }
        }
        catch (OperationCanceledException) when (!Current()) { }
        catch
        {
            if (!Current()) return;
            paused = true;
            ClearSteps();
            AuthStatus("인증 상태를 다시 확인하세요.", true);
        }
        finally
        {
            if (Current())
            {
                authPending = paused;
                CancelAuth.IsEnabled = true;
                UpdateAuthButtons();
            }
        }
    }

    private async Task<bool> RefreshAuthAsync(int version)
    {
        try
        {
            await session.RefreshAsync(token);
            if (version != authGeneration) return false;
            ReadAccount();
            return true;
        }
        catch (Exception e)
        {
            if (!token.IsCancellationRequested && version == authGeneration)
                Notify(e is UserErrorException ? e.Message : "최신 계정 정보를 불러오지 못했습니다. 목록을 새로고침하세요.", true);
            return false;
        }
    }

    private async void CheckLoginClick(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        await SaveAsync("/api/probe", Target);
        session.ResolveIdentity(account);
        var status = account.Str("status");
        bool verified = authAction == "logout" ? status == "login-required"
            : status is "ready" or "file-present" or "plugin-missing" or "quota-exhausted";
        if (verified) ClearSteps();
        UpdateAuthButtons();
        AuthStatus("현재 상태 · " + HubLabels.Status(status), !verified);
        Notify("");
    });

    private void OpenLinkClick(object sender, RoutedEventArgs e)
    {
        if (signInUri == null || !SignInLink.Allows(signInUri)) return;
        try { Process.Start(new ProcessStartInfo(signInUri.AbsoluteUri) { UseShellExecute = true }); }
        catch { Notify("기본 브라우저에서 인증 페이지를 열지 못했습니다.", true); }
    }

    private void CopyCodeClick(object sender, RoutedEventArgs e) => Copy(Code.Text);
    private void CopyCommandClick(object sender, RoutedEventArgs e) => Copy(Command.Text);

    private void Copy(string text)
    {
        try { Clipboard.SetText(text); Notify("복사했습니다."); }
        catch { Notify("텍스트를 직접 선택해 복사하세요.", true); }
    }
}
