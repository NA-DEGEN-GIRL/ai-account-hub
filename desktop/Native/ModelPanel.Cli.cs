using System.ComponentModel;
using System.Text.Json.Nodes;
using System.Windows;

namespace AccountHub.Desktop;

internal sealed partial class ModelPanel
{
    private sealed class Service(string id, string name) : INotifyPropertyChanged
    {
        public string Id => id;
        public string Name => name;
        internal JsonObject? Settings;
        internal JsonObject Catalog = new();
        internal ModelFeature[] Rows = [];
        internal bool Dirty, Stale, Error;
        internal string Pending = "", Message = "";

        internal JsonObject? CliState;
        internal int FailedPolls;
        internal string CliPending = "", CliError = "";
        internal JsonNode? Info => CliState?["info"];
        internal bool Updating => CliPending is "status" or "update";
        public string Version => id == "local" ? "OpenAI 호환" : Updating ? "업데이트 중…" :
            Info.Str("installed", CliPending == "check" ? "확인 중…" : CliState == null && CliError == "" ? "미확인" : "확인 불가");
        public bool NewVersion => CliPending == "" && CliError == "" && Info.Flag("updateAvailable");
        public event PropertyChangedEventHandler? PropertyChanged;
        internal void RefreshVersion() => PropertyChanged?.Invoke(this, new(""));
    }

    private void CheckAll(object sender, RoutedEventArgs e) => _ = CheckAllAsync(true);
    private void CheckOne(object sender, RoutedEventArgs e) => _ = RequestVersionAsync(Current, "check", true);

    private async Task CheckAllAsync(bool latest)
    {
        if (token.IsCancellationRequested || !AllVersions.IsEnabled) return;
        checkedVersions = true;
        AllVersions.IsEnabled = false;
        AllVersions.Content = "버전 확인 중…";
        var queue = new Queue<Service>(services.Where(s => s.Id != "local"));
        async Task Next()
        {
            while (!token.IsCancellationRequested && queue.TryDequeue(out var service))
                await RequestVersionAsync(service, "check", latest);
        }
        try { await Task.WhenAll(Next(), Next()); }
        finally
        {
            AllVersions.IsEnabled = true;
            AllVersions.Content = "전체 업데이트 확인";
        }
    }

    private void Install(object sender, RoutedEventArgs e)
    {
        var s = Current;
        if (!s.NewVersion || !s.Info.Flag("canUpdate")) return;
        var version = s.Info.Str("installed");
        var message = $"{s.Name} CLI를 업데이트할까요?\n{version} → {s.Info.Str("latest")}\n\n" +
            "연결한 기기의 모든 계정에 적용됩니다. 사용 중인 CLI 창을 먼저 닫아 주세요.";
        if (MessageBox.Show(Window.GetWindow(this), message, "CLI 업데이트", MessageBoxButton.YesNo,
                MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes)
            _ = RequestVersionAsync(s, "update", expectedVersion: version);
    }

    // Updates belong to the Hub. If the original acknowledgement is lost,
    // poll status only. Never issue a second installation request.
    private async Task RequestVersionAsync(Service s, string action, bool latest = false, string? expectedVersion = null)
    {
        if (token.IsCancellationRequested || s.Id == "local" || s.CliPending != "") return;
        if (action != "status") s.FailedPolls = 0;
        s.CliPending = action;
        s.CliError = "";
        RenderVersion(s);
        var provider = s.Id;
        try
        {
            object data = action switch
            {
                "update" => new { provider, expectedVersion, confirm = true },
                "check" => new { provider, latest },
                _ => new { provider }
            };
            s.CliState = await session.PostAsync("/api/cli/" + action, data, token);
            s.FailedPolls = 0;
            s.CliPending = s.CliState.Str("state") == "updating" ? "status" : "";
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (UserErrorException e)
        {
            var reconnect = (action is "status" or "update") && (e.Status is 408 or 502 or 503 or 504)
                && ++s.FailedPolls <= 3;
            s.CliPending = reconnect ? "status" : "";
            s.CliError = reconnect ? "다시 연결해 업데이트 상태를 확인하고 있습니다." : e.Message;
        }
        if (token.IsCancellationRequested) return;
        RenderVersion(s);
        if (s.CliPending == "status") _ = PollAsync(s);
        else if (action == "status" && s.CliError == "" && s.CliState.Str("state") == "idle")
            await RequestVersionAsync(s, "check");
    }

    private async Task PollAsync(Service s)
    {
        try { await Task.Delay(s.CliError == "" ? 1500 : 4000, token); }
        catch (OperationCanceledException) { return; }
        s.CliPending = "";
        await RequestVersionAsync(s, "status");
    }

    private void RenderVersion(Service s)
    {
        if (token.IsCancellationRequested) return;
        s.RefreshVersion();
        if (s != Current) return;
        var info = s.Info;
        CliName.Text = s.Name + " CLI";
        CheckVersion.Content = s.CliPending == "check" ? "확인 중…" : "업데이트 확인";
        CheckVersion.IsEnabled = s.CliPending == "";
        Installed.Text = info.Str("installed", "—");
        Latest.Text = info.Str("latest", "—");
        VersionDetail.Text = Join(info.Str("method"), CheckedAt(info));
        Show(VersionDetail, VersionDetail.Text != "");
        Show(UpdateCli, s.NewVersion && info.Flag("canUpdate"));
        Badge.Text = s.Updating ? "업데이트 중…" : s.CliError == "" && info.Str("installed").Length > 0 &&
            info.Str("latest").Length > 0 && !info.Flag("updateAvailable", true)
            ? Installed.Text == Latest.Text ? "최신 버전 사용 중" : "업데이트 없음" : "";
        var message = s.Updating ? "창을 닫아도 업데이트가 계속됩니다." :
            info.Str("outcome") == "updated"
                ? s.CliState.Str("previous") + " → " + Installed.Text + " 업데이트 완료. 기존 CLI 창을 다시 열어 주세요."
                : s.CliState.Str("message", info.Str("message"));
        Notice(VersionMessage, s.CliError != "" ? s.CliError : message,
            s.CliError != "" || s.CliState.Str("state") == "failed" || info.Str("outcome") == "manual");
        ManualCommand.Text = info.Str("manualCommand");
        Show(ManualCommand, !s.Updating && ManualCommand.Text != "");
    }
}
