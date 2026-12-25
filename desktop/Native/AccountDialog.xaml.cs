using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Media;

namespace AccountHub.Desktop;

internal sealed partial class AccountDialog : Window
{
    private readonly HubSession session;
    private readonly CancellationTokenSource lifetime;
    private readonly CancellationToken token;
    private readonly bool adding;
    private readonly string id, registration;
    private JsonObject account;
    private string suggestion = "", expectedAlias = "", expectedCallId = "";
    private bool busy;
    internal string? RegisteredId { get; private set; }

    private string Provider => adding ? ProviderBox.SelectedValue as string ?? "" : account.Str("provider");
    private string Mode => adding ? ModeBox.SelectedValue as string ?? "" : account.Str("mode");
    private string CurrentCallId => account.Str("callId", id);
    private object Target => new { id, expectedRegistration = registration };

    internal AccountDialog(HubSession session, JsonObject? account, string? provider = null)
    {
        this.session = session;
        adding = account is null;
        this.account = account ?? new JsonObject();
        id = account.Str("id");
        registration = account.Str("registration");
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        token = lifetime.Token;
        InitializeComponent();
        Height = Math.Min(adding || Mode == "local" ? 828 : Height, SystemParameters.WorkArea.Height - 32);
        var disconnected = session.Token.Register(() => Dispatcher.InvokeAsync(() =>
        {
            if (IsVisible) Close(); // the parent shows the connection error
        }));
        Closed += (_, _) =>
        {
            disconnected.Dispose();
            lifetime.Cancel();
            session.IdentitiesChanged -= RefreshSummary;
            SecretKey.Clear();
            ClearSteps();
            lifetime.Dispose();
        };
        ShowIf(NewAccount, adding);
        ShowIf(CreateOptions, adding);
        ShowIf(Register, adding);
        ShowIf(KeyStorage, adding);
        ShowIf(KeyActions, !adding);
        ShowIf(SaveNames, !adding);
        ShowIf(SaveLocal, !adding);
        ShowIf(RemoveAccount, !adding);
        ConfigureLocal();
        if (adding)
        {
            Title = Heading.Text = "계정 추가";
            Summary.Text = "표시 이름은 관리 화면에서, 호출 ID는 MCP와 CLI에서 사용합니다.";
            NameHint.Text = "둘 다 나중에 변경할 수 있습니다. 이름이나 ID에 API 키를 넣지 마세요.";
            ProviderBox.ItemsSource = HubLabels.Providers;
            ProviderBox.SelectedValue = provider != null && HubLabels.Providers.ContainsKey(provider) ? provider : "codex";
            ProviderBox.SelectionChanged += (_, _) => SelectProvider();
            ModeBox.SelectionChanged += (_, _) => SelectMode();
            KeyStorage.SelectionChanged += (_, _) => SelectMode();
            SelectProvider();
            return;
        }

        Title = Heading.Text = Mode == "local" ? "로컬 모델 관리" : "계정 관리";
        NameHint.Text = "표시 이름은 관리용입니다. 호출 ID 변경 후에도 이전 ID로 호출할 수 있습니다.";
        LoadNames();
        RefreshSummary();
        session.IdentitiesChanged += RefreshSummary;
        switch (Mode)
        {
            case "local":
                ShowIf(LocalCard, true);
                LoadLocal();
                Loaded += async (_, _) => await FetchModelsAsync(false);
                break;
            case "key":
                ShowIf(KeyCard, true);
                DisplayKey();
                break;
            default:
                ConfigureAuth();
                break;
        }
    }

    private static void ShowIf(UIElement control, bool visible) =>
        control.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;

    private void Notify(string text, bool error = false)
    {
        Feedback.Text = text;
        Feedback.Foreground = error ? Brushes.Firebrick : Brushes.Teal;
        ShowIf(Feedback, text.Length > 0);
    }

    private void RefreshSummary()
    {
        if (token.IsCancellationRequested) return;
        var connection = Mode switch
        {
            "key" => account.Str("keyStorage") == "private" ? "API 키 · 직접 저장" : "API 키 · 환경 변수",
            "local" => account.Str("baseUrl"),
            "system" => "기본 CLI",
            _ => "전용 프로필"
        };
        var status = account.Str("status");
        if (Mode == "local" && status == "ready") status = "모델 확인됨";
        if (Mode == "key" && account.Str("keyStorage") == "private" && !account.Flag("hasPrivateKey")) status = "키 없음";
        var identity = Mode is "profile" or "system" ? session.Identity(account) : null;
        Summary.Text = string.Join("  ·  ", new[] { HubLabels.Providers.GetValueOrDefault(Provider, Provider),
            connection, identity, "호출 ID " + CurrentCallId, HubLabels.Status(status) }.Where(s => !string.IsNullOrEmpty(s)));
    }

    private void SelectProvider()
    {
        var previous = Mode;
        var modes = new Dictionary<string, string>();
        if (Provider == "local") modes["local"] = "OpenAI 호환 서버";
        else
        {
            modes["profile"] = "새 로그인 전용 프로필";
            modes["system"] = "이 사용자의 기본 CLI";
            if (Provider != "antigravity") modes["key"] = "API 키";
        }
        ModeBox.ItemsSource = modes;
        ModeBox.SelectedValue = modes.ContainsKey(previous) ? previous : modes.Keys.First();
        ModeBox.IsEnabled = modes.Count > 1;
        if (CallId.Text.Length == 0 || CallId.Text == suggestion)
            CallId.Text = suggestion = session.Snapshot["suggestedIds"].Str(Provider);
        SelectMode();
    }

    private void SelectMode()
    {
        Notify("");
        SecretKey.Clear();
        bool direct = Mode == "key" && KeyStorage.SelectedIndex == 0;
        ShowIf(LocalCard, Mode == "local");
        ShowIf(KeyCard, Mode == "key");
        ShowIf(PrivatePanel, direct);
        ShowIf(EnvironmentPanel, !direct);
        ShowIf(ConvertKey, false);
        Register.Content = direct ? "키 저장 및 계정 등록" : "계정 등록";
        ConnectionHint.Text = Mode switch
        {
            "profile" => "기본 CLI와 별도로 관리합니다. 등록 후 목록에서 로그인하세요.",
            "system" => "기본 CLI의 로그인을 공유합니다. 서비스마다 하나만 등록할 수 있습니다.",
            "key" => "API 요금이 발생할 수 있습니다. 등록 후 호출 순서를 확인하세요.",
            _ => "허브가 실행 중인 기기의 OpenAI 호환 서버에 연결합니다."
        };
    }

    private void LoadNames()
    {
        Alias.Text = expectedAlias = account.Str("alias");
        CallId.Text = expectedCallId = CurrentCallId;
    }

    private string ValidateId()
    {
        var value = CallId.Text.Trim();
        if (!Regex.IsMatch(value, "^[a-z][a-z0-9_-]{0,47}$"))
            throw new UserErrorException("호출 ID는 영문 소문자로 시작해 소문자, 숫자, - 또는 _를 사용하세요.");
        return value;
    }

    // Always target the registration seen when this window opened, even if an ID is reused.
    private void ReadAccount()
    {
        token.ThrowIfCancellationRequested();
        account = session.Snapshot.Rows("accounts").FirstOrDefault(
            item => item.Str("id") == id && registration.Length > 0 && item.Str("registration") == registration)
            ?? throw new UserErrorException("계정 등록 정보가 변경됐습니다. 창을 닫고 새로고침하세요.", 409);
        RefreshSummary();
    }

    private async Task SaveAsync(string path, object data)
    {
        // A submitted edit can finish after the dialog closes. Its result belongs to the session.
        token.ThrowIfCancellationRequested();
        var result = await session.PostAsync(path, data, session.Token);
        session.Adopt(result);
        token.ThrowIfCancellationRequested();
        if (!adding) ReadAccount();
    }

    private async Task RunAsync(Func<Task> work)
    {
        if (busy || token.IsCancellationRequested) return;
        busy = true;
        Form.IsEnabled = Register.IsEnabled = RemoveAccount.IsEnabled = false;
        Notify("처리 중…");
        try { await work(); }
        catch (Exception e)
        {
            if (!token.IsCancellationRequested)
                Notify(e is UserErrorException ? e.Message : "처리 결과를 확인할 수 없습니다. 목록을 새로고침하세요.", true);
        }
        finally
        {
            if (!token.IsCancellationRequested)
            {
                busy = false;
                Form.IsEnabled = Register.IsEnabled = true;
                RemoveAccount.IsEnabled = !authPending;
            }
        }
    }

    private async void SaveNamesClick(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        await SaveAsync("/api/names", new
        {
            id, alias = Alias.Text.Trim(), callId = ValidateId(), expectedAlias, expectedCallId, expectedRegistration = registration
        });
        LoadNames();
        Notify("표시 이름과 호출 ID를 저장했습니다.");
    });

    private async void RegisterClick(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        try
        {
            if (!int.TryParse(Priority.Text, out int priority) || priority is < 0 or > 9999)
                throw new UserErrorException("우선순위는 0에서 9999 사이의 숫자로 입력하세요.");
            var callId = ValidateId();
            var fields = Mode == "local" ? LocalFields() : new Dictionary<string, object?>();
            fields["id"] = callId;
            fields["alias"] = Alias.Text.Trim();
            fields["provider"] = Provider;
            fields["mode"] = Mode;
            fields["priority"] = priority;
            fields["enabled"] = EnabledBox.IsChecked == true;
            if (Mode == "key" && KeyStorage.SelectedIndex == 0)
                await WriteKeyAsync("add", fields);
            else
            {
                if (Mode == "key")
                {
                    if (!Regex.IsMatch(KeyRef.Text.Trim(), "^HUB_KEY_[A-Z0-9_]{1,72}$"))
                        throw new UserErrorException("환경 변수 이름은 HUB_KEY_로 시작해 영문 대문자, 숫자, _를 사용하세요.");
                    fields["keyRef"] = KeyRef.Text.Trim();
                }
                await SaveAsync("/api/accounts", fields);
            }
            RegisteredId = callId;
            DialogResult = true;
        }
        finally { if (!token.IsCancellationRequested) SecretKey.Clear(); }
    });

    private bool Confirm(string action, string detail, string? identity = null)
    {
        var target = string.Join(" · ", new[] { HubLabels.Providers.GetValueOrDefault(Provider, Provider),
            account.Str("alias"), identity, "호출 ID " + CurrentCallId }.Where(s => !string.IsNullOrEmpty(s)));
        return MessageBox.Show(this, target + "\n\n" + detail, action, MessageBoxButton.YesNo,
            MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes && !token.IsCancellationRequested;
    }

    private async void RemoveClick(object sender, RoutedEventArgs e)
    {
        if (authPending) return;
        var scope = Mode switch
        {
            "local" => "연결 설정만 삭제합니다. 모델 서버와 파일은 유지됩니다.",
            "system" => "허브 등록만 삭제합니다. 기본 CLI 로그인은 유지됩니다.",
            "profile" => "전용 프로필과 로그인 정보를 영구 삭제합니다. 공급자 로그아웃은 실행하지 않습니다.",
            _ => account.Str("keyStorage") == "private" ? "이 허브에 저장한 키도 삭제합니다. 공급자의 키는 폐기되지 않습니다."
                : "허브 등록만 삭제합니다. 환경 변수와 공급자의 키는 유지됩니다."
        };
        if (!Confirm("계정을 삭제하시겠어요?", scope + "\n모든 호출 순서에서 이 계정이 빠집니다.")) return;
        SecretKey.Clear();
        await RunAsync(async () =>
        {
            var result = await session.PostAsync("/api/remove", new
            {
                id, confirm = true, expectedCallId = CurrentCallId, expectedRegistration = registration
            }, session.Token);
            var warning = result.Str("warning");
            try { await session.RefreshAsync(session.Token); }
            catch { warning += "\n계정은 삭제됐습니다. 목록을 새로고침하세요."; }
            token.ThrowIfCancellationRequested();
            if (!string.IsNullOrWhiteSpace(warning))
                MessageBox.Show(this, warning.Trim(), "계정 삭제", MessageBoxButton.OK, MessageBoxImage.Warning);
            if (!token.IsCancellationRequested) DialogResult = true;
        });
    }
}
