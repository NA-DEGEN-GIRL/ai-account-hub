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
    private CancellationTokenSource? operation;
    private bool applying;
    private bool checkServer;

    internal TransferDialog(RemoteProfile profile)
    {
        InitializeComponent();
        this.profile = profile;
        Destination.Text = $"이 PC   →   {profile.Label}   (SSH  {profile.Host})";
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
            if (applying && MessageBox.Show(this, "전송을 중단할까요? 이미 서버에 반영된 변경은 유지됩니다.",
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

    private async Task RunAsync(TransferOptions? options = null)
    {
        if (operation != null) return;
        using var source = new CancellationTokenSource();
        operation = source;
        applying = options != null;
        checkServer |= applying;
        ShowMessage(applying ? "선택한 계정을 전송하고 있습니다" : "이 PC와 서버의 계정을 비교하고 있습니다",
            applying ? "중단해도 이미 복사된 계정과 설정은 서버에 남습니다." : "SSH로 연결해 중복 계정과 사용 중인 호출 ID를 확인합니다.", true);
        try
        {
            if (options == null)
            {
                preview = await TransferService.PreviewAsync(profile, source.Token);
                source.Token.ThrowIfCancellationRequested();
                accounts = preview.Rows.Select(row => new AccountView(row)).ToArray();
                Credentials.IsChecked = Routes.IsChecked = Defaults.IsChecked = false;
                Names.IsChecked = true;
                Options.IsEnabled = accounts.Any(a => a.Available);
                ShowAccounts(false);
                UpdateSelection();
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
                int copied = accounts.Count(a => a.Result?.Status == "copied");
                int login = accounts.Count(a => a.Result?.Status == "login");
                Summary.Text = $"전송 결과   ·   인증 복사 {copied}개   ·   로그인 필요 {login}개   ·   그 외 {accounts.Length - copied - login}개";
                var lines = new List<string>();
                if (options.Routes || options.Defaults)
                    lines.Add($"설정 적용   ·   호출 순서 {report.Routes}건   ·   기본값 {report.Defaults}건   ·   건너뜀 {report.Skipped}건");
                if (copied > 0) lines.Add("인증을 복사한 계정은 CLI 로그인 상태만 확인했습니다. 실제 모델 호출은 하지 않았습니다.");
                if (login > 0) lines.Add("로그인이 필요한 계정은 서버의 ‘로그인 · 관리’에서 로그인한 뒤 ‘꺼짐’을 눌러 켜세요.");
                if (copied + login < accounts.Length) lines.Add("나머지 계정은 서버 상태를 확인한 뒤 ‘다시 확인’을 눌러 재시도하세요.");
                SetNotice(string.Join("\n", lines), copied < accounts.Length || report.Skipped > 0);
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
            if (applying) hint += "\n일부 변경이 이미 반영됐을 수 있습니다. 다시 전송하기 전에 서버 계정을 확인하세요.";
            ShowMessage(title, hint, false);
        }
        finally
        {
            operation = null;
            Dismiss.IsEnabled = true;
            Dismiss.Content = "닫기";
            Refresh.Visibility = Visibility.Visible;
            OpenServer.Visibility = checkServer && Submit.Visibility != Visibility.Visible ? Visibility.Visible : Visibility.Collapsed;
        }
    }

    private void ShowMessage(string title, string hint, bool busy)
    {
        ContentPane.Visibility = Submit.Visibility = OpenServer.Visibility = Refresh.Visibility = Visibility.Collapsed;
        MessagePane.Visibility = Visibility.Visible;
        Headline.Text = title;
        Details.Text = hint;
        Progress.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
        Dismiss.Content = "중단";
    }

    private void ShowAccounts(bool report)
    {
        ContentPane.Visibility = Visibility.Visible;
        MessagePane.Visibility = Visibility.Collapsed;
        Options.Visibility = SelectAll.Visibility = Submit.Visibility = report ? Visibility.Collapsed : Visibility.Visible;
        Accounts.ItemsSource = accounts;
        ListScroll.ScrollToTop();
    }

    private void SelectAllClick(object sender, RoutedEventArgs e)
    {
        var selectable = accounts.Where(a => a.Available).ToArray();
        int limit = Math.Min(selectable.Length, MaxAccounts);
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
        var selected = accounts.Where(a => a.Selected && a.Available).ToArray();
        int portable = selected.Count(a => a.Row.Portable);
        Summary.Text = available == 0 ? "전송할 수 있는 신규 계정이 없습니다" : $"신규 {available}개 중 {selected.Length}개 선택";
        SelectAll.IsEnabled = available > 0;
        SelectAll.Content = selected.Length >= Math.Min(available, MaxAccounts) && available > 0 ? "선택 해제"
            : available > MaxAccounts ? $"처음 {MaxAccounts}개 선택" : "신규 전체 선택";
        Submit.IsEnabled = selected.Length is > 0 and <= MaxAccounts;
        Credentials.IsEnabled = portable > 0;
        if (portable == 0) Credentials.IsChecked = false;
        bool copy = Credentials.IsChecked == true;
        bool settingsAllowed = copy && selected.GroupBy(a => a.Row.Provider).Any(group => group.All(a => a.Row.Portable));
        Routes.IsEnabled = Defaults.IsEnabled = settingsAllowed;
        if (!settingsAllowed) Routes.IsChecked = Defaults.IsChecked = false;
        bool settings = Routes.IsChecked == true || Defaults.IsChecked == true;
        string note = copy
            ? $"인증 정보 {portable}개를 복사합니다. 한쪽에서 토큰을 갱신하면 다른 쪽에서 다시 로그인해야 할 수 있습니다."
            : "인증을 복사하지 않은 계정은 서버에서 로그인 후 직접 켜야 합니다.";
        if (settings) note += "\n선택한 계정의 인증을 모두 복사한 서비스는 기존 서버 설정이 바뀔 수 있습니다.";
        if (available == 0) note = "이미 등록됐거나 확인할 수 없는 계정은 전송에서 제외됩니다.";
        if (selected.Length > MaxAccounts) note = $"한 번에 {MaxAccounts}개까지 전송할 수 있습니다. 선택한 계정 수를 줄여 주세요.";
        SetNotice(note, copy || selected.Length > MaxAccounts);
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
        var selected = accounts.Where(a => a.Available && a.Selected).ToArray();
        if (selected.Length is 0 or > MaxAccounts) return;
        var options = new TransferOptions(Credentials.IsChecked == true, Names.IsChecked == true,
            Routes.IsChecked == true, Defaults.IsChecked == true);
        int credentials = options.Credentials ? selected.Count(a => a.Row.Portable) : 0;
        string message = $"{profile.Label} (SSH  {profile.Host})에 계정 {selected.Length}개를 복사할까요?";
        if (credentials > 0)
            message += $"\n\n인증 정보 {credentials}개를 서버에 저장합니다. 한쪽의 토큰 갱신으로 양쪽에서 다시 로그인해야 할 수 있습니다."
                + " 켜져 있는 계정은 서버의 대체 호출에 자동으로 사용될 수 있습니다.";
        if (selected.Length > credentials)
            message += $"\n\n{selected.Length - credentials}개는 인증 없이 복사합니다. 서버에서 로그인 후 직접 켜세요.";
        if (options.Routes || options.Defaults)
        {
            string what = options.Routes && options.Defaults ? "호출 순서와 기본값" : options.Routes ? "호출 순서" : "기본값";
            message += $"\n\n선택한 계정의 인증을 모두 복사한 서비스에 {what} 설정을 적용합니다. 기존 서버 설정이 바뀔 수 있습니다.";
        }
        if (MessageBox.Show(this, message, "계정 전송 확인", MessageBoxButton.YesNo, MessageBoxImage.Warning,
            MessageBoxResult.No) == MessageBoxResult.Yes) await RunAsync(options);
    }

    private sealed class AccountView(TransferRow row)
    {
        public TransferRow Row { get; } = row;
        public bool Selected { get; set; }
        public bool KeepName { get; set; } = true;
        public TransferResult? Result { get; set; }
        public bool Available => Result == null && Row.Status == "new";
        public Visibility Selector => Result == null ? Visibility.Visible : Visibility.Collapsed;
        private string Provider => Row.Provider switch
        {
            "codex" => "Codex", "claude" => "Claude", "antigravity" => "Antigravity",
            "grok" => "Grok", "muse" => "Muse Code", _ => Row.Provider
        };
        public string Heading => Provider + "  ·  " + (string.IsNullOrWhiteSpace(Row.Alias) ? Row.Identity ?? Row.Id : Row.Alias);
        public string Detail => (!string.IsNullOrWhiteSpace(Row.Alias) && !string.IsNullOrWhiteSpace(Row.Identity)
            ? Row.Identity + "  ·  " : "") + "호출 ID " + Row.Id;
        public string Target => Result != null ? (string.IsNullOrEmpty(Result.TargetId) ? "—" : Result.TargetId)
            : !Available ? (string.IsNullOrEmpty(Row.TargetId) ? "—" : Row.TargetId)
            : !KeepName ? "자동 생성" : Row.TargetId + (Row.TargetId == Row.Id ? "" : " (새 ID)");
        public string State => (Result?.Status ?? Row.Status) switch
        {
            "new" => Row.Portable ? "신규 · 인증 복사 가능" : "신규 · 로그인 필요",
            "duplicate" => "이미 등록됨", "unsupported" => "API 키 전송 미지원",
            "billing" => "서버 과금 순서 확인 필요",
            "busy" => "사용 중 · 나중에 확인", "copied" => "인증 복사 완료",
            "login" => "로그인 필요 · 꺼짐", "failed" => "전송 실패",
            _ => Result == null ? "계정 확인 불가" : "결과 확인 필요"
        };
        public string Color => Available || Result?.Status == "copied" ? "#08735B" : Result == null ? "#53706B" : "#A13B26";
    }
}
