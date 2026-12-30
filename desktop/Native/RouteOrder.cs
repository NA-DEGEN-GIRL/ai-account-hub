using System.ComponentModel;
using System.Text.Json.Nodes;

namespace AccountHub.Desktop;

internal readonly record struct RouteKey(string Provider, string Purpose)
{
    public static string[] Purposes(string provider) => provider switch
    {
        "codex" => ["chat", "analysis", "audio", "image", "sound"],
        "antigravity" => ["chat", "image", "audio"],
        "grok" => ["chat", "search", "video"],
        "muse" => ["chat", "video"],
        _ => ["chat"]
    };

    public string Label => Purpose switch
    {
        "chat" => "대화",
        "analysis" => "영상 분석",
        "audio" => "오디오 분석",
        "image" when Provider == "antigravity" => "Nano Banana · 이미지 생성·편집",
        "image" => "이미지 생성·편집",
        "sound" => "사운드 생성",
        "search" => "X 검색",
        "video" => "영상 생성",
        _ => Purpose
    };

    public bool Supports(JsonObject a) => a.Str("provider") == Provider &&
        (!(Purpose is "analysis" or "audio" or "sound" || (Provider == "antigravity" && Purpose == "image")) ||
            a.Str("mode") is "profile" or "system");
}

// Keep a draft per provider and purpose. A null order restores automatic selection.
// An explicitly empty order persists an opt-out, even if new accounts are added later.
internal sealed class RouteOrder
{
    private readonly Dictionary<RouteKey, string[]?> drafts = [];
    private Dictionary<string, (string Registration, string Provider, string Mode)> registrations = [];

    public RouteKey Key { get; private set; }
    public bool Dirty => drafts.ContainsKey(Key);
    public string[]? Manual { get; private set; }
    public string[] Order { get; private set; } = [];
    public IReadOnlyDictionary<string, JsonObject> Accounts { get; private set; } = new Dictionary<string, JsonObject>();
    public string Revision { get; private set; } = "";
    public bool CanSave => Dirty && Revision.Length > 0 && Manual is not { Length: > 128 };
    public string Billing { get; private set; } = "";

    public void Edit(string[]? manual) => drafts[Key] = manual;
    public void Discard(RouteKey key) => drafts.Remove(key);

    public void Reconcile(JsonObject snapshot)
    {
        // An ID may be reused after deletion. Never transfer its position in an
        // unsaved draft to another registration, even on a hidden tab.
        var current = snapshot.Rows("accounts").ToDictionary(a => a.Str("id"),
            a => (a.Str("registration"), a.Str("provider"), a.Str("mode")));
        foreach (var (key, order) in drafts)
        {
            if (order == null) continue;
            drafts[key] = order.Where(id => registrations.TryGetValue(id, out var previous)
                && current.TryGetValue(id, out var next) && previous == next).ToArray();
        }
        registrations = current;
    }

    public void Load(JsonObject snapshot, RouteKey key)
    {
        Key = key;
        Revision = snapshot["routeRevisions"].Str(key.Provider);
        var group = snapshot["defaultBilling"]?[key.Provider].Str(key.Purpose);
        var candidates = snapshot.Rows("accounts").Where(key.Supports).ToList();
        Accounts = candidates.ToDictionary(a => a.Str("id"));
        if (!drafts.TryGetValue(key, out var manual))
        {
            var route = snapshot.Rows("routes").FirstOrDefault(r =>
                r.Str("provider") == key.Provider && r.Str("purpose") == key.Purpose);
            if (route?["order"] is JsonArray ids)
                manual = ids.OfType<JsonValue>().Select(v => v.ToString()).Where(Accounts.ContainsKey).ToArray();
        }
        Manual = manual;
        // Use server ordering and billing group, including disabled-login protection.
        Order = manual ?? candidates.Where(a => a.Flag("enabled") &&
            (a.Str("mode") == "local" || group == (a.Str("mode") == "key" ? "api" : "login")))
            .Select(a => a.Str("id")).ToArray();
        Billing = BillingHint(group);
    }

    public object Request() => new
    {
        provider = Key.Provider, purpose = Key.Purpose, expectedRouteRevision = Revision,
        order = Manual ?? [], excludeAll = Manual is { Length: 0 }
    };

    private string BillingHint(string? group)
    {
        if (Manual is { Length: > 128 }) return "직접 지정할 수 있는 계정은 최대 128개입니다.";
        if (Key.Provider == "local") return HubLabels.LocalSelection;
        if (Key.Purpose == "audio") return "오디오 분석은 선택한 서비스의 로그인 계정만 사용합니다.";
        if (Key.Purpose == "analysis") return "영상 분석은 Codex 로그인 계정만 사용합니다.";
        if (Key.Purpose == "sound") return "Sound 플러그인이 연결된 Codex 로그인만 사용합니다. 생성 요청을 보낸 뒤에는 다른 계정으로 다시 생성하지 않습니다.";
        if (Key is { Provider: "antigravity", Purpose: "image" })
            return "Gemini 또는 Nano Banana를 지정한 요청에만 적용됩니다. agy 로그인 계정만 사용합니다.";
        int keys = Order.Count(id => Accounts[id].Str("mode") == "key");
        if (keys > 0) return keys == Order.Length ? "API 키만 사용합니다. 별도 요금이 발생할 수 있습니다."
            : "로그인 계정과 API 키를 함께 사용합니다. API 키로 전환하면 별도 요금이 발생할 수 있습니다.";
        if (Order.Length > 0) return Manual == null ? "우선순위 숫자가 낮은 로그인 계정부터 사용합니다." : "목록에 있는 로그인 계정만 사용합니다.";
        return Manual == null && group == "login" ? "로그인 계정이 모두 꺼져 있어도 API 키로 자동 전환하지 않습니다." : "";
    }
}

internal sealed class RouteAccount(JsonObject account, int rank, int count) : INotifyPropertyChanged
{
    public string Id => account.Str("id");
    public string CallId => account.Str("callId", Id);
    public int Rank => rank;
    public bool Included => rank > 0;
    public bool CanMoveUp => rank > 1;
    public bool CanMoveDown => rank < count && Included;
    public bool Draggable => Included && count > 1;
    public bool Enabled => account.Flag("enabled");
    public string Name { get; private set; } = "";
    public string Detail => HubLabels.CallLabel(account) + "   ·   " + (account.Str("mode") switch
    {
        "key" => account.Str("keyStorage") == "private" ? "API 키 · 직접 저장" : "API 키 · 환경 변수",
        "system" => "기본 CLI",
        "local" => account.Str("baseUrl") + "   ·   추론 강도 " + account.Str("effort", "서버 기본값"),
        _ => "전용 프로필"
    });

    public event PropertyChangedEventHandler? PropertyChanged;

    public void UpdateName(HubSession session)
    {
        var identity = session.Identity(account);
        string name = HubLabels.AccountName(account, identity);
        string login = HubLabels.CredentialName(account, identity);
        if (login.Length > 0 && login != name) name += "   ·   " + login;
        if (Name == name) return;
        Name = name;
        PropertyChanged?.Invoke(this, new(nameof(Name)));
    }
}
