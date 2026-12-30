using System.ComponentModel;
using System.Text.Json.Nodes;

namespace AccountHub.Desktop;

// A single purpose in a provider's draft. The server supplies the catalog,
// allowed effort levels and inherited defaults, and validates the final pair.
internal sealed class ModelFeature : INotifyPropertyChanged
{
    internal sealed record Option(string Id, string Label, bool Enabled = true);

    private const string Custom = "@manual";
    private readonly JsonObject catalog;
    private readonly bool agy;
    private readonly string[] levels;
    private readonly Action changed;
    private readonly JsonNode? inherited;
    private string selected;
    private string manual;
    private string effort;
    private bool syncing;
    private bool needsEffort;

    public string Purpose { get; }
    public string Label { get; }
    public IReadOnlyList<Option> Models { get; }
    public IReadOnlyList<Option> Efforts { get; private set; } = [];
    public bool SupportsEffort => levels.Length > 0;
    public bool IsManual => selected == Custom;
    public event PropertyChangedEventHandler? PropertyChanged;

    internal ModelFeature(string provider, JsonObject feature, JsonObject catalog, JsonNode? choice, Action changed)
    {
        this.catalog = catalog;
        this.changed = changed;
        agy = provider == "antigravity";
        Purpose = feature.Str("purpose");
        Label = Purpose switch
        {
            "chat" => "대화",
            "image" => agy ? "Nano Banana" : "이미지 · 로그인",
            "imageApi" => "이미지 · API 키",
            "analysis" => "영상 분석",
            "audio" => "오디오 분석",
            "video" => "영상 생성",
            "search" => "X 검색",
            _ => Purpose
        };
        inherited = feature["inherited"];
        levels = Strings(feature["efforts"]);
        string[] ids = Purpose switch
        {
            "analysis" or "audio" => [inherited.Str("model")],
            "imageApi" => Strings(catalog["imageModels"]),
            "image" when agy => Strings(catalog["imageModels"]),
            _ => catalog.Rows("models").Select(m => m.Str("id")).ToArray()
        };
        var models = new List<Option> { new("", "기본값 · " + inherited.Str("model", "CLI 설정")) };
        models.AddRange(ids.Where(id => id.Length > 0).Distinct().Select(id => new Option(id, id)));
        if (Purpose is not ("analysis" or "audio")) models.Add(new(Custom, "직접 입력…"));
        Models = models;
        var model = choice.Str("model");
        selected = Purpose is not ("analysis" or "audio") && choice?["model"] != null && !ids.Contains(model) ? Custom : model;
        manual = IsManual ? model : "";
        effort = choice.Str("effort");
        SyncEffort(false);
    }

    public string Selected
    {
        get => selected;
        set
        {
            if (syncing || value == null || selected == value) return;
            if (Suffix(Model) != "") effort = "";
            selected = value;
            Notify(nameof(IsManual));
            SyncEffort(true);
            changed();
        }
    }

    public string Manual
    {
        get => manual;
        set
        {
            if (!IsManual || value == manual) return;
            if (Suffix(Model) != "") effort = "";
            manual = value;
            SyncEffort(true);
            changed();
        }
    }

    public string Effort
    {
        get => effort;
        set
        {
            if (syncing || value == null || effort == value) return;
            effort = value;
            if (Variants().TryGetValue(value, out var id))
            {
                selected = id;
                Notify(nameof(Selected));
            }
            changed();
        }
    }

    private string Model => IsManual ? manual.Trim() : selected;
    internal string? Error => IsManual && Model == "" ? $"{Label}에 사용할 모델 ID를 입력하세요."
        : needsEffort && Efforts.All(o => !o.Enabled) ? $"{Label}의 기본 추론 강도를 지원하는 다른 모델을 선택하세요."
        : needsEffort && Effort == "" ? $"{Label} 모델에서 지원하는 추론 강도를 선택하세요." : null;

    internal JsonObject Choice()
    {
        var value = new JsonObject();
        if (IsManual || Model != "") value["model"] = Model;
        if (SupportsEffort && effort != "") value["effort"] = effort;
        return value;
    }

    private void Notify(string field) => PropertyChanged?.Invoke(this, new(field));

    private static string[] Strings(JsonNode? array) =>
        array is JsonArray items ? items.OfType<JsonValue>().Select(item => item.ToString()).ToArray() : [];

    private string Suffix(string model)
    {
        if (!agy || !model.Contains('-')) return "";
        var part = model[(model.LastIndexOf('-') + 1)..].ToLowerInvariant();
        return part is "none" or "low" or "medium" or "high" or "xhigh" or "max" ? part : "";
    }

    private JsonObject? Entry(string id) => catalog.Rows("models").FirstOrDefault(m => m.Str("id") == id);

    // agy supplies one complete ID per effort. Only select real sibling IDs.
    private Dictionary<string, string> Variants()
    {
        Dictionary<string, string> variants = [];
        if (!agy || IsManual || Model == "" || Strings(Entry(Model)?["efforts"]) is not [var level] ||
            !Model.EndsWith("-" + level, StringComparison.Ordinal)) return variants;
        var prefix = Model[..^level.Length];
        foreach (var item in catalog.Rows("models"))
            if (Strings(item["efforts"]) is [var other] && item.Str("id") == prefix + other)
                variants[other] = item.Str("id");
        return variants;
    }

    private void SyncEffort(bool reset)
    {
        if (!SupportsEffort) return;
        var model = Model == "" ? inherited.Str("model") : Model;
        var variants = Variants();
        var implied = Suffix(model);
        var fixedLevel = Suffix(Model);
        var supported = agy && Purpose == "image" && model == inherited.Str("model")
            ? catalog["imageEfforts"] : Entry(model)?["efforts"];
        var allowed = variants.Count > 0 ? variants.Keys.ToArray() : implied != "" ? [implied]
            : supported == null ? levels : Strings(supported);
        var valid = levels.Intersect(allowed).ToArray();
        if (reset && !valid.Contains(effort)) effort = "";
        if (fixedLevel != "" && (reset || effort == "")) effort = fixedLevel;
        var options = valid.Select(e => new Option(e, e)).ToList();
        var fallback = implied != "" ? implied : inherited.Str("effort");
        needsEffort = fixedLevel == "" && fallback != "" && !valid.Contains(fallback);
        if (fixedLevel == "")
            options.Insert(0, new("", needsEffort ? "강도 선택 필요" : fallback != "" ? "기본값 · " + fallback : "기본값", !needsEffort));
        if (effort != "" && !valid.Contains(effort)) options.Add(new(effort, effort + " (확인 필요)"));

        // Replacing ItemsSource transiently clears SelectedValue in WPF.
        syncing = true;
        try
        {
            Efforts = options;
            Notify(nameof(Efforts));
            Notify(nameof(Effort));
        }
        finally { syncing = false; }
    }
}
