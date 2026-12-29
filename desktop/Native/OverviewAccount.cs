using System.ComponentModel;
using System.Globalization;
using System.Text.Json.Nodes;
using System.Windows;

namespace AccountHub.Desktop;

internal sealed record ProviderHeading(string Provider, string Title, int Count, bool Closed)
{
    public string FoldIcon => Closed ? "\uE76C" : "\uE70D";
    public string Shortcut => Provider == "local" ? "호출 순서  ›" : "모델 · CLI  ›";
    public string Ink => Provider switch
    {
        "claude" => "#BB542B", "antigravity" => "#385FE7", "muse" => "#814AD4",
        "grok" => "#26383D", _ => "#00745E"
    };
    public string Symbol => Provider switch
    {
        "codex" => "M5 6l6 6-6 6m8 0h6",
        "claude" => "M12 2v20M2 12h20M7 3.34l10 17.32M3.34 7l17.32 10M20.66 7l-17.32 10M17 3.34l-10 17.32",
        "antigravity" => "M2 18c5 0 5-13 10-13s5 13 10 13M9 16l3-4 3 4",
        "grok" => "M20.5 3.5l-10 10M15 4a8.5 8.5 0 1 0 5 5M3 21l4-4",
        "muse" => "M4 6v12M9 4l12 8-12 8z",
        _ => "M4 4h16v12H4zM12 16v4M8 20h8"
    };
}

internal sealed class OverviewAccount(HubSession session, JsonObject account) : INotifyPropertyChanged
{
    public JsonObject Account { get; } = account;
    public event PropertyChangedEventHandler? PropertyChanged;
    public void UpdateName() => PropertyChanged?.Invoke(this, new(nameof(Title)));
    public bool Available { get; private set; } = true;
    public void SetAvailable(bool value)
    {
        Available = value;
        PropertyChanged?.Invoke(this, new(nameof(Available)));
    }
    public string Id => Account.Str("id");
    public string Registration => Account.Str("registration");
    private string CallId => Account.Str("callId", Id);
    private string Mode => Account.Str("mode");
    private string State => Account.Str("status", "unchecked");
    public bool Enabled => Account.Flag("enabled");
    public string Toggle => Enabled ? "사용 중" : "꺼짐";
    public string ToggleFill => Enabled ? "#D9F3E9" : "#EBEFF0";
    public string ToggleInk => Enabled ? "#036451" : "#526460";
    public string NameInk => Enabled ? "#173B33" : "#647570";
    public string Title
    {
        get
        {
            var identity = session.Identity(Account);
            string main = HubLabels.AccountName(Account, identity);
            string detail = HubLabels.CredentialName(Account, identity);
            return detail.Length != 0 && detail != main ? main + "   ·   " + detail : main;
        }
    }
    public string Info => HubLabels.CallLabel(Account) + "    ·    " + (Mode switch
    {
        "local" => Account.Str("baseUrl") + "    ·    추론 강도 " + Account.Str("effort", "서버 기본값"),
        "key" => Account.Str("keyStorage") == "private" ? "API 키 · 직접 저장" : "API 키 · 환경 변수",
        "system" => "기본 CLI", _ => "전용 프로필"
    });
    public string Priority => Account.Str("priority", "0");
    public string PriorityLabel => CallId + " 우선순위";
    public string ProbeId => "probe-" + Id;
    public string ManageId => "manage-" + Id;
    public string ToggleId => "enabled-" + Id;
    public string Probe => Mode == "local" ? "모델 확인" : "상태 확인";
    public bool CanProbe => Account.Str("auth") == "";
    public string Manage => !CanProbe ? "인증 중" : Mode == "local" ? "모델 관리" :
        Account.Flag("authFallback") ? "터미널 안내" :
        State == "login-required" || (State == "unchecked" && Mode == "profile") ? "로그인 · 관리" : "계정 관리";
    private bool MissingKey => Mode == "key" && Account.Str("keyStorage") == "private" && !Account.Flag("hasPrivateKey");
    private bool Healthy => CanProbe && !MissingKey && State is "ready" or "key-present" or "file-present";
    public string Status => !CanProbe ? "인증 중" : MissingKey ? "키 없음" :
        Mode == "local" && State == "ready" ? "모델 확인됨" : HubLabels.Status(State);
    public string StatusFill => Healthy ? "#E5F6EF" : CanProbe && State != "unchecked" ? "#FFF1DB" : "#EEF1F4";
    public string StatusInk => Healthy ? "#07694E" : CanProbe && State != "unchecked" ? "#88430A" : "#53656C";
    public string Time => Account.Flag("cooling") ? "재시도 대기 중" :
        long.TryParse(Account.Str("checkedAt"), out var ms) && ms is > 0 and <= 253402300799999
            ? DateTimeOffset.FromUnixTimeMilliseconds(ms).ToLocalTime().ToString("M월 d일 HH:mm") : "검사 전";

    public Visibility CanCheckLimits => Mode != "key" && Account.Str("provider") == "codex"
        ? Visibility.Visible : Visibility.Collapsed;
    public string Limit
    {
        get
        {
            if (Account["limits"] is not JsonObject limits) return "사용 한도 조회";
            var windows = new List<string>();
            foreach (string key in new[] { "primary", "secondary" })
                if (limits[key] is JsonObject window)
                {
                    var hours = double.TryParse(window.Str("minutes"), CultureInfo.InvariantCulture, out var minutes)
                        ? $"{minutes / 60:0.#}h " : "";
                    windows.Add(hours + window.Str("usedPercent") + "%");
                }
            return windows.Count > 0 ? "사용  " + string.Join("   ·   ", windows) : "사용 한도 조회";
        }
    }
}
