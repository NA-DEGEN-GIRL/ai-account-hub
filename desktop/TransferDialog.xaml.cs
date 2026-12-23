using System.Windows;
using System.Windows.Input;
using System.Windows.Media;

namespace AccountHub.Desktop;

public partial class TransferDialog : Window
{
    private const int MaxAccounts = 64;
    private readonly RemoteProfile profile;
    private TransferPreview? preview;
    private AccountView[] accounts = [];
    private ProviderView[] providers = [];
    private CancellationTokenSource? operation;
    private bool applying;
    internal bool DestinationIsLocal { get; private set; }

    private string Server => $"{profile.Label}   (SSH  {profile.Host})";
    private string Direction => Pull.IsChecked == true ? $"{Server}   →   이 PC" : $"이 PC   →   {Server}";

    internal TransferDialog(RemoteProfile profile)
    {
        InitializeComponent();
        this.profile = profile;
        Destination.Text = $"이 PC   →   {Server}";
        MinHeight = Math.Min(MinHeight, SystemParameters.WorkArea.Height * .96);
        Height = Math.Min(Height, SystemParameters.WorkArea.Height * .96);
        Width = Math.Min(Width, SystemParameters.WorkArea.Width * .96);
        Loaded += async (_, _) => await RunAsync();
        PreviewKeyDown += (_, e) =>
        {
            if (e.Key == Key.Escape) { e.Handled = true; Close(); }
        };
        Closing += (_, e) =>
        {
            if (operation == null) return;
            e.Cancel = true;
            if (operation.IsCancellationRequested) return;
            if (applying && MessageBox.Show(this, "전송을 중단할까요? 이미 반영된 변경은 유지됩니다.",
                "전송 중단", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes) return;
            // The task can finish while the confirmation dialog is open.
            if (operation == null) return;
            Dismiss.IsEnabled = false;
            Headline.Text = "중단하는 중입니다";
            operation.Cancel();
        };
    }

    private async void PreviewClick(object sender, RoutedEventArgs e) => await RunAsync();
    private void DismissClick(object sender, RoutedEventArgs e) => Close();
    private void OpenServerClick(object sender, RoutedEventArgs e) => DialogResult = true;

    private async Task RunAsync(TransferOptions? options = null, SettingsTransfer? settings = null)
    {
        if (operation != null) return;
        using var source = new CancellationTokenSource();
        operation = source;
        applying = options != null || settings != null;
        if (applying) DestinationIsLocal = settings?.Direction == "pull";
        ShowMessage(settings != null ? "선택한 설정을 전송하고 있습니다" :
            applying ? "선택한 계정을 전송하고 있습니다" : "이 PC와 서버의 계정을 비교하고 있습니다",
            applying ? "중단해도 이미 반영된 변경은 유지됩니다." : "SSH로 연결해 양쪽 계정과 전송 가능한 설정을 확인합니다.", true);
        try
        {
            if (settings != null)
            {
                var report = await TransferService.ApplySettingsAsync(profile, preview!.Stamp, settings, source.Token);
                var result = new List<string> { string.Join(" · ", settings.Providers.Select(ProviderName)) };
                if (settings.Routes) result.Add($"호출 순서 {report.Routes}건");
                if (settings.Defaults) result.Add($"모델·Effort 기본값 {report.Defaults}개 용도");
                if (report.Skipped > 0) result.Add($"건너뜀 {report.Skipped}건");
                result.Add("계정과 인증 정보, 켜짐·꺼짐 상태는 그대로 유지했습니다.");
                ShowMessage(report.Skipped > 0 ? "일부 설정을 건너뛰었습니다" : "설정을 적용했습니다", string.Join("\n", result), false);
            }
            else if (options == null)
            {
                bool firstPreview = preview == null;
                var data = await TransferService.PreviewAsync(profile, source.Token);
                source.Token.ThrowIfCancellationRequested();
                DisplayPreview(data, firstPreview);
            }
            else
            {
                var selected = accounts.Where(a => a.Available && a.Selected).ToArray();
                var ids = selected.Select(a => a.Row.Id).ToArray();
                var report = await TransferService.ApplyAsync(profile, preview!.Stamp, ids, options, source.Token);
                foreach (var account in selected)
                    account.Result = report.Results.FirstOrDefault(r => r.Id == account.Row.Id)
                        ?? new TransferResult(account.Row.Id, "", "unknown");
                accounts = selected;
                ShowAccounts(true);
                int savedKeys = accounts.Count(a => a.Row.ApiKey && a.Result?.Status == "copied");
                int copied = accounts.Count(a => !a.Row.ApiKey && a.Result?.Status == "copied");
                int login = accounts.Count(a => a.Result?.Status == "login");
                int other = accounts.Length - copied - savedKeys - login;
                var summary = new List<string> { "전송 결과" };
                if (options.ApiKeys) summary.Add($"API 키 저장 {savedKeys}개");
                if (accounts.Any(a => !a.Row.ApiKey)) summary.Add($"인증 복사 {copied}개   ·   로그인 필요 {login}개");
                if (other > 0) summary.Add($"그 외 {other}개");
                Summary.Text = string.Join("   ·   ", summary);
                var lines = new List<string>();
                if (options.Routes || options.Defaults)
                    lines.Add($"설정 적용   ·   호출 순서 {report.Routes}건   ·   기본값 {report.Defaults}건   ·   건너뜀 {report.Skipped}건");
                if (copied > 0) lines.Add("인증을 복사한 계정은 CLI 로그인 상태만 확인했습니다. 실제 모델 호출은 하지 않았습니다.");
                if (savedKeys > 0) lines.Add("API 키는 유효성 검사 없이 저장했습니다. ‘서버 화면 열기’에서 해당 계정의 ‘꺼짐’을 눌러 켜세요.");
                if (login > 0) lines.Add("로그인이 필요한 계정은 서버의 ‘로그인 · 관리’에서 로그인한 뒤 ‘꺼짐’을 눌러 켜세요.");
                if (other > 0) lines.Add("나머지 계정은 서버 상태를 확인한 뒤 ‘다시 확인’을 눌러 재시도하세요.");
                SetNotice(string.Join("\n", lines), other > 0 || login > 0 || report.Skipped > 0);
            }
        }
        catch (Exception error)
        {
            bool cancelled = source.IsCancellationRequested;
            string title = cancelled ? "작업을 중단했습니다" : applying ? "전송 결과를 확인할 수 없습니다" : "계정을 비교할 수 없습니다";
            string hint = cancelled ? "다시 확인을 눌러 최신 목록을 불러오세요." : error switch
            {
                UserErrorException => error.Message,
                TimeoutException or OperationCanceledException => "연결 시간이 초과됐습니다. 잠시 후 다시 확인하세요.",
                _ => "양쪽 허브의 설치 상태와 SSH 연결을 확인한 뒤 다시 시도하세요."
            };
            if (applying) hint += "\n일부 변경이 이미 반영됐을 수 있습니다. 다시 전송하기 전에 받는 쪽을 확인하세요.";
            ShowMessage(title, hint, false);
        }
        finally
        {
            operation = null;
            Dismiss.IsEnabled = true;
            Dismiss.Content = "닫기";
            Refresh.Visibility = Visibility.Visible;
            OpenServer.Content = DestinationIsLocal ? "이 PC 화면 열기" : "서버 화면 열기";
            OpenServer.Visibility = applying ? Visibility.Visible : Visibility.Collapsed;
        }
    }

    private void ShowMessage(string title, string hint, bool busy)
    {
        Modes.Visibility = SettingsPane.Visibility = Description.Visibility = Visibility.Collapsed;
        ContentPane.Visibility = Submit.Visibility = OpenServer.Visibility = Refresh.Visibility = Visibility.Collapsed;
        MessagePane.Visibility = Visibility.Visible;
        Headline.Text = title;
        Details.Text = hint;
        Progress.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        Dismiss.Content = "중단";
    }

    private void ShowAccounts(bool report)
    {
        SettingsPane.Visibility = Visibility.Collapsed;
        Description.Visibility = report ? Visibility.Collapsed : Visibility.Visible;
        Description.Text = "선택한 계정을 서버에 새로 등록합니다. 이 PC의 계정은 그대로 유지됩니다.";
        Destination.Text = $"이 PC   →   {Server}";
        Submit.Content = "선택한 계정 전송";
        ContentPane.Visibility = Visibility.Visible;
        MessagePane.Visibility = Visibility.Collapsed;
        Options.Visibility = SelectAll.Visibility = Submit.Visibility = report ? Visibility.Collapsed : Visibility.Visible;
        Accounts.ItemsSource = accounts;
        ListScroll.ScrollToTop();
    }

    private void DisplayPreview(TransferPreview data, bool firstPreview)
    {
        preview = data;
        accounts = data.Rows.Select(row => new AccountView(row)).OrderByDescending(a => a.Available).ToArray();
        Credentials.IsChecked = Routes.IsChecked = Defaults.IsChecked = false;
        Names.IsChecked = true;
        Options.IsEnabled = accounts.Any(a => a.Available);
        if (firstPreview)
        {
            Push.IsChecked = true;
            if (!Options.IsEnabled && data.Settings?.Any(p => p.Matched && p.Accounts > 0) == true)
                SettingsMode.IsChecked = true;
            else AccountMode.IsChecked = true;
        }
        Modes.Visibility = Visibility.Visible;
        ShowMode();
    }

    private void ModeChanged(object sender, RoutedEventArgs e)
    {
        if (Modes.Visibility == Visibility.Visible) ShowMode();
    }

    private void DirectionChanged(object sender, RoutedEventArgs e)
    {
        if (SettingsPane.Visibility == Visibility.Visible) ShowMode();
    }

    private void ShowMode()
    {
        if (preview == null) return;
        if (SettingsMode.IsChecked != true)
        {
            ShowAccounts(false);
            UpdateSelection();
            return;
        }

        MessagePane.Visibility = ContentPane.Visibility = Visibility.Collapsed;
        SettingsPane.Visibility = Description.Visibility = Submit.Visibility = Visibility.Visible;
        Description.Text = "양쪽 계정이 모두 일치하는 제공자의 설정만 복사합니다. 인증 정보, 별칭, 호출 ID와 켜짐·꺼짐 상태는 유지됩니다.";
        Submit.Content = "선택한 설정 전송";
        Destination.Text = Direction;
        // Start with no provider selected whenever the source changes.
        providers = (preview.Settings ?? []).Select(p => new ProviderView(p, Pull.IsChecked == true)).ToArray();
        ProviderList.ItemsSource = providers;
        ProviderScroll.ScrollToTop();
        NoProviders.Visibility = providers.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        NoProviders.Text = preview.Settings == null
            ? "기존 계정 설정을 전송하려면 양쪽 허브를 0.9.2 이상으로 업데이트하세요."
            : "비교할 계정이 없습니다. 먼저 ‘신규 계정’에서 계정을 전송하세요.";
        Push.IsEnabled = Pull.IsEnabled = providers.Length > 0;
        SettingsRoutes.IsChecked = SettingsRoutes.IsEnabled = providers.Any(p => p.Available && p.Source.Routes > 0);
        SettingsDefaults.IsChecked = SettingsDefaults.IsEnabled = providers.Any(p => p.Available && p.Source.Defaults > 0);
        UpdateSettings();
    }

    private void SettingsChanged(object sender, RoutedEventArgs e)
    {
        // Automation peers can toggle a checkbox without raising Click. Let
        // the binding commit its new value before reading the provider list.
        Dispatcher.InvokeAsync(() =>
        {
            if (operation == null && SettingsPane.IsVisible) UpdateSettings();
        }, System.Windows.Threading.DispatcherPriority.DataBind);
    }

    private const string PaidWarning = "켜진 API 키를 호출하면 요금이 발생할 수 있습니다. 영상 분석 순서에 API 키를 지정하면 분석 시 원본 영상이 API로 전송될 수 있습니다.";
    private const string OrderWarning = "자동 순서를 포함해 받는 쪽의 호출 순서를 교체합니다.";
    private const string ModelsWarning = "기본값은 원본에 저장된 용도만 덮어씁니다.";

    private SettingsTransfer? UpdateSettings()
    {
        bool routes = SettingsRoutes.IsEnabled && SettingsRoutes.IsChecked == true;
        bool defaults = SettingsDefaults.IsEnabled && SettingsDefaults.IsChecked == true;
        var selected = providers.Where(p => p.Available && p.Selected).ToArray();
        ProviderSummary.Text = $"전송 가능 {providers.Count(p => p.Available)}곳 중 {selected.Length}곳 선택";
        bool empty = selected.Any(p => !(routes && p.Source.Routes > 0 || defaults && p.Source.Defaults > 0));
        Submit.IsEnabled = selected.Length > 0 && !empty && (routes || defaults);
        var notes = new List<string>();
        if (selected.Length == 0 && providers.Any(p => !p.Matched))
            notes.Add("로그인 계정과 API 키가 양쪽에서 일치해야 합니다. Grok, Muse Code, Antigravity는 호출 ID도 확인하세요.");
        if (!SettingsRoutes.IsEnabled && !SettingsDefaults.IsEnabled)
            notes.Add("현재 방향으로 전송할 수 있는 설정이 없습니다.");
        else if (!routes && !defaults) notes.Add("호출 순서나 모델·Effort 기본값 중 하나 이상을 선택하세요.");
        else if (empty) notes.Add("선택한 항목이 없는 제공자는 선택을 해제하세요.");
        else
        {
            if (selected.Length == 0) notes.Add("위 목록에서 설정을 복사할 제공자를 선택하세요.");
            if (routes) notes.Add(OrderWarning);
            if (defaults) notes.Add(ModelsWarning);
            else if (!SettingsDefaults.IsEnabled && selected.Length == 0)
                notes.Add("보내는 쪽의 ‘모델 · CLI’에서 기본값을 저장하면 복사할 수 있습니다.");
        }
        bool paid = routes && selected.Any(p => p.Source.Paid);
        if (paid) notes.Add(PaidWarning);
        SettingsNotice.Text = string.Join(" ", notes);
        SettingsNotice.Foreground = new SolidColorBrush(paid ? Color.FromRgb(137, 70, 17) : Color.FromRgb(38, 85, 75));
        SettingsNoticeBox.Background = new SolidColorBrush(paid ? Color.FromRgb(255, 244, 222) : Color.FromRgb(232, 241, 239));
        return Submit.IsEnabled ? new SettingsTransfer(Pull.IsChecked == true ? "pull" : "push",
            selected.Select(p => p.Provider).ToArray(), routes, defaults) : null;
    }

    private async Task SubmitSettingsAsync()
    {
        if (UpdateSettings() is not { } settings) return;
        var selected = providers.Where(p => settings.Providers.Contains(p.Provider)).ToArray();
        var lines = new List<string>
        {
            $"{Direction}\n{string.Join(" · ", settings.Providers.Select(ProviderName))} 설정을 적용할까요?"
        };
        if (settings.Routes) lines.Add($"호출 순서 {selected.Sum(p => p.Source.Routes)}건\n{OrderWarning}");
        if (settings.Defaults) lines.Add($"모델·Effort 기본값 {selected.Sum(p => p.Source.Defaults)}개 용도\n{ModelsWarning}");
        lines.Add("계정의 인증 정보, 별칭, 호출 ID와 켜짐·꺼짐 상태는 바뀌지 않습니다.");
        if (settings.Routes && selected.Any(p => p.Source.Paid)) lines.Add(PaidWarning);
        if (MessageBox.Show(this, string.Join("\n\n", lines), "설정 전송 확인", MessageBoxButton.YesNo, MessageBoxImage.Warning,
            MessageBoxResult.No) == MessageBoxResult.Yes) await RunAsync(settings: settings);
    }

    private void SelectAllClick(object sender, RoutedEventArgs e)
    {
        // A bulk login operation must never add or remove a key selection.
        var selectable = accounts.Where(a => a.Available && !a.Row.ApiKey).ToArray();
        int limit = Math.Clamp(MaxAccounts - accounts.Count(a => a.Selected && a.Row.ApiKey), 0, selectable.Length);
        bool select = selectable.Count(a => a.Selected) < limit;
        for (int i = 0; i < selectable.Length; i++) selectable[i].Selected = select && i < limit;
        Accounts.Items.Refresh();
        UpdateSelection();
    }

    private void SelectClick(object sender, RoutedEventArgs e) => UpdateSelection();

    private void OptionClick(object sender, RoutedEventArgs e)
    {
        if (sender == Names)
        {
            foreach (var account in accounts) account.KeepName = Names.IsChecked == true;
            Accounts.Items.Refresh();
        }
        UpdateSelection();
    }

    private void UpdateSelection()
    {
        int available = accounts.Count(a => a.Available);
        int keys = accounts.Count(a => a.Available && a.Row.ApiKey);
        var selected = accounts.Where(a => a.Selected && a.Available).ToArray();
        var logins = selected.Where(a => !a.Row.ApiKey).ToArray();
        int selectedKeys = selected.Length - logins.Length;
        int portable = logins.Count(a => a.Row.Portable);
        Summary.Text = available == 0 ? "전송할 수 있는 신규 계정이 없습니다" : $"신규 {available}개 중 {selected.Length}개 선택";
        if (selectedKeys > 0) Summary.Text += $"   ·   API 키 {selectedKeys}개 포함";
        int loginLimit = Math.Clamp(MaxAccounts - selectedKeys, 0, available - keys);
        SelectAll.Visibility = available > keys ? Visibility.Visible : Visibility.Collapsed;
        SelectAll.IsEnabled = loginLimit > 0 || logins.Length > 0;
        SelectAll.Content = logins.Length > 0 && logins.Length >= loginLimit ? (keys > 0 ? "로그인 선택 해제" : "선택 해제")
            : available - keys > loginLimit ? $"로그인 {loginLimit}개 선택" : keys > 0 ? "신규 로그인 전체 선택" : "신규 전체 선택";
        Credentials.IsEnabled = portable + selectedKeys > 0;
        if (!Credentials.IsEnabled) Credentials.IsChecked = false;
        bool copy = Credentials.IsChecked == true;
        Submit.IsEnabled = selected.Length is > 0 and <= MaxAccounts && (selectedKeys == 0 || copy);
        bool settingsAllowed = copy && logins.GroupBy(a => a.Row.Provider).Any(group => group.All(a => a.Row.Portable));
        Routes.IsEnabled = Defaults.IsEnabled = settingsAllowed;
        if (!settingsAllowed) Routes.IsChecked = Defaults.IsChecked = false;
        bool settings = Routes.IsChecked == true || Defaults.IsChecked == true;
        var notes = new List<string>();
        if (selected.Length > MaxAccounts)
            notes.Add($"한 번에 {MaxAccounts}개까지 전송할 수 있습니다. 선택한 계정 수를 줄여 주세요.");
        else if (selected.Length == 0)
        {
            if (keys > 0) notes.Add("API 키는 하나씩 선택한 뒤 ‘인증 정보 복사’를 켜세요. 서버에는 꺼진 상태로 저장됩니다.");
            if (accounts.Any(a => a.Row.Status == "missing-key"))
                notes.Add("키가 없으면 이 PC의 ‘계정 관리’에서 키를 저장하세요. 환경 변수를 쓰는 계정은 ‘직접 저장으로 전환’할 수 있습니다.");
            if (accounts.Any(a => a.Row.Status is "update" or "unsupported"))
                notes.Add("API 키를 전송하려면 이 PC와 서버의 허브를 모두 0.9.1 이상으로 업데이트하세요.");
            if (notes.Count == 0) notes.Add(available == 0 ? "이미 등록됐거나 확인할 수 없는 계정은 전송에서 제외됩니다."
                : "인증을 복사하지 않은 계정은 서버에서 로그인 후 직접 켜야 합니다.");
        }
        else
        {
            if (selectedKeys > 0) notes.Add(copy
                ? $"API 키 {selectedKeys}개를 서버의 .private 폴더에 평문으로 저장합니다. 서버에서 직접 켜야 사용할 수 있습니다."
                : "API 키를 전송하려면 ‘인증 정보 복사’를 켜세요.");
            if (copy && portable > 0) notes.Add($"로그인 인증 {portable}개를 복사합니다. 토큰 갱신 시 다시 로그인해야 할 수 있습니다.");
            if (logins.Length > (copy ? portable : 0)) notes.Add("인증을 복사하지 않은 계정은 서버에서 로그인 후 직접 켜야 합니다.");
            if (settings) notes.Add("선택한 로그인 계정의 인증을 모두 복사한 서비스는 기존 서버 설정이 바뀔 수 있습니다.");
        }
        SetNotice(string.Join("\n", notes), copy || selectedKeys > 0 || selected.Length > MaxAccounts);
    }

    private void SetNotice(string text, bool warn)
    {
        Notice.Text = text;
        Notice.Foreground = new SolidColorBrush(warn ? Color.FromRgb(137, 70, 17) : Color.FromRgb(38, 85, 75));
        NoticeBox.Background = new SolidColorBrush(warn ? Color.FromRgb(255, 244, 222) : Color.FromRgb(232, 241, 239));
    }

    private async void SubmitClick(object sender, RoutedEventArgs e)
    {
        if (operation != null || preview == null) return;
        if (SettingsMode.IsChecked == true)
        {
            await SubmitSettingsAsync();
            return;
        }
        var selected = accounts.Where(a => a.Available && a.Selected).ToArray();
        if (selected.Length is 0 or > MaxAccounts) return;
        int keys = selected.Count(a => a.Row.ApiKey);
        bool copy = Credentials.IsChecked == true;
        if (keys > 0 && !copy) return;
        var options = new TransferOptions(copy, Names.IsChecked == true,
            Routes.IsEnabled && Routes.IsChecked == true, Defaults.IsEnabled && Defaults.IsChecked == true, copy && keys > 0);
        int credentials = copy ? selected.Count(a => !a.Row.ApiKey && a.Row.Portable) : 0;
        string message = $"{profile.Label} (SSH  {profile.Host})에 계정 {selected.Length}개를 복사할까요?";
        if (keys > 0)
            message += $"\n\nAPI 키 {keys}개를 서버의 .private 폴더에 평문으로 저장합니다. 해당 사용자만 읽을 수 있습니다."
                + " 서버에서 직접 켜기 전까지는 꺼진 상태로 유지됩니다. 켜면 API 사용 요금이 발생할 수 있습니다.";
        if (credentials > 0)
            message += $"\n\n인증 정보 {credentials}개를 서버에 저장합니다. 한쪽의 토큰 갱신으로 양쪽에서 다시 로그인해야 할 수 있습니다."
                + " 켜져 있는 계정은 서버의 대체 호출에 자동으로 사용될 수 있습니다.";
        if (selected.Length > credentials + keys)
            message += $"\n\n{selected.Length - credentials - keys}개는 인증 없이 복사합니다. 서버에서 로그인 후 직접 켜세요.";
        if (options.Routes || options.Defaults)
        {
            string what = options.Routes && options.Defaults ? "호출 순서와 기본값" : options.Routes ? "호출 순서" : "기본값";
            message += $"\n\n선택한 로그인 계정의 인증을 모두 복사한 서비스에 {what} 설정을 적용합니다. 기존 서버 설정이 바뀔 수 있습니다.";
        }
        if (MessageBox.Show(this, message, "계정 전송 확인", MessageBoxButton.YesNo, MessageBoxImage.Warning,
            MessageBoxResult.No) == MessageBoxResult.Yes) await RunAsync(options);
    }

    private static string ProviderName(string provider) => provider switch
    {
        "codex" => "Codex", "claude" => "Claude", "antigravity" => "Antigravity",
        "grok" => "Grok", "muse" => "Muse Code", _ => provider
    };

    private sealed class ProviderView(ProviderSettings row, bool pull)
    {
        public string Provider => row.Provider;
        public string Name => ProviderName(Provider);
        public string AutomationId => $"TransferProvider_{Provider}";
        public SettingCounts Source => pull ? row.Remote : row.Local;
        public bool Selected { get; set; }
        public bool Matched => row.Matched && row.Accounts > 0;
        public bool Available => Matched && (Source.Routes > 0 || Source.Defaults > 0);
        public string Match => Matched ? $"{row.Accounts}개 일치" : "불일치 또는 확인 불가";
        public string Color => Matched ? "#08735B" : "#8C531D";
        public string Order => Source.Routes == 0 ? "—" : $"{Source.Routes}건" + (Source.Paid ? " · API 포함" : "");
        public string Models => Source.Defaults == 0 ? "—" : $"{Source.Defaults}개 용도";
    }

    private sealed class AccountView(TransferRow row)
    {
        public TransferRow Row { get; } = row;
        public bool Selected { get; set; }
        public bool KeepName { get; set; } = true;
        public TransferResult? Result { get; set; }
        public bool Available => Result == null && Row.Status == "new" && (!Row.ApiKey || Row.Portable);
        public Visibility Selector => Result == null ? Visibility.Visible : Visibility.Collapsed;
        public string Heading => ProviderName(Row.Provider) + (Row.ApiKey ? "  ·  API 키  ·  " : "  ·  ")
            + (string.IsNullOrWhiteSpace(Row.Alias) ? (Row.ApiKey ? Row.Id : Row.Identity ?? Row.Id) : Row.Alias);
        public string Detail => (!Row.ApiKey && !string.IsNullOrWhiteSpace(Row.Alias) && !string.IsNullOrWhiteSpace(Row.Identity)
            ? Row.Identity + "  ·  " : "") + "호출 ID " + Row.Id;
        public string Target => Result != null ? (string.IsNullOrEmpty(Result.TargetId) ? "—" : Result.TargetId)
            : !Available ? (string.IsNullOrEmpty(Row.TargetId) ? "—" : Row.TargetId)
            : !KeepName ? "자동 생성" : Row.TargetId + (Row.TargetId == Row.Id ? "" : " (새 ID)");
        public string State => (Result?.Status ?? Row.Status) switch
        {
            "new" when Row.ApiKey => Row.Portable ? "신규 · 키 복사 가능" : "키 확인 불가",
            "new" => Row.Portable ? "신규 · 인증 복사 가능" : "신규 · 로그인 필요",
            "duplicate" => "이미 등록됨", "unsupported" or "update" => "허브 업데이트 필요",
            "missing-key" => "키 없음 · 직접 저장 필요",
            "repeated-key" => "이 PC 내 중복 키",
            "unknown" when Row.ApiKey => "키 중복 확인 불가",
            "billing" => "서버 과금 순서 확인 필요",
            "busy" => "사용 중 · 나중에 확인",
            "copied" when Row.ApiKey => "키 저장 완료 · 꺼짐",
            "copied" => "인증 복사 완료",
            "login" => "로그인 필요 · 꺼짐", "failed" => "전송 실패",
            _ => Result == null ? "계정 확인 불가" : "결과 확인 필요"
        };
        public string Color => Available || Result?.Status == "copied" ? "#08735B" : Result == null ? "#53706B" : "#A13B26";
    }
}
