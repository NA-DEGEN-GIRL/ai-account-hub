using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;

namespace AccountHub.Desktop;

internal sealed partial class AccountDialog
{
    private static readonly string[] EffortLevels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    private readonly Dictionary<(string, string), string> efforts = [];
    private readonly Dictionary<string, string> aliases = [];
    private Dictionary<string, JsonObject> details = [];
    private int modelGeneration;
    private bool filling;

    private sealed record ModelChoice(string Id, bool? Loaded)
    {
        public string State => LoadLabel(Loaded);
    }

    private static string LoadLabel(bool? loaded) => loaded switch { true => "로드됨", false => "미로드", _ => "" };
    private static bool? LoadedState(JsonObject? model) =>
        model?["loaded"] is JsonValue v && v.TryGetValue<bool>(out var loaded) ? loaded : null;

    private (string, string) ModelKey()
    {
        var server = BaseUrl.Text.Trim().TrimEnd('/');
        if (Uri.TryCreate(server, UriKind.Absolute, out var parsed)) server = parsed.AbsoluteUri;
        return (server, ModelId.Text.Trim());
    }

    private void ConfigureLocal()
    {
        BaseUrl.TextChanged += (_, _) =>
        {
            modelGeneration++;
            details = [];
            LoadModels.IsEnabled = true;
            ModelHint.Text = "모델 ID를 직접 입력하거나 목록에서 선택하세요.";
            FillModelChoices([], ModelId.Text);
        };
        ModelId.AddHandler(TextBoxBase.TextChangedEvent, new TextChangedEventHandler((_, _) =>
        {
            if (!filling) FillModelSettings();
        }));
        ModelAlias.TextChanged += (_, _) =>
        {
            if (!filling) aliases[ModelId.Text.Trim()] = ModelAlias.Text;
        };
        Effort.SelectionChanged += (_, _) =>
        {
            if (filling || Effort.SelectedValue is not string level) return;
            efforts[ModelKey()] = level;
            FillEffort();
        };
        FillModelSettings();
    }

    private void LoadLocal()
    {
        if (BaseUrl.Text != account.Str("baseUrl")) BaseUrl.Text = account.Str("baseUrl");
        ModelId.Text = account.Str("model");
        aliases.Clear();
        aliases[ModelId.Text] = account.Str("modelAlias");
        efforts.Clear();
        efforts[ModelKey()] = account.Str("effort");
        FillModelSettings();
    }

    private static string[] Values(JsonNode? list) =>
        list is JsonArray items ? items.OfType<JsonValue>().Select(s => s.ToString()).ToArray() : [];

    private void FillEffort()
    {
        var key = ModelKey();
        var saved = efforts.GetValueOrDefault(key, "");
        var info = details.GetValueOrDefault(key.Item2);
        var levels = Values(info?["efforts"]);
        var defaultLevel = info.Str("defaultEffort");
        var choices = new Dictionary<string, string>
        {
            [""] = defaultLevel.Length > 0 ? $"서버 기본값 ({defaultLevel})" : "서버 기본값"
        };
        foreach (var level in levels.Length > 0 ? levels : EffortLevels) choices[level] = level;
        bool unlisted = !choices.ContainsKey(saved);
        if (unlisted) choices[saved] = saved + " (확인 필요)";
        filling = true;
        Effort.ItemsSource = choices;
        Effort.SelectedValue = saved;
        filling = false;
        EffortHint.Text = unlisted ? "선택한 강도가 목록에 없습니다. 서버가 지원하는 값인지 확인하세요."
            : levels.Length == 0 ? "지원하는 강도를 모르면 서버 기본값을 사용하세요."
            : "서버 기본값을 선택하면 요청에 추론 강도를 지정하지 않습니다.";
    }

    private void FillModelSettings()
    {
        var id = ModelId.Text.Trim();
        LoadState.Text = LoadLabel(LoadedState(details.GetValueOrDefault(id)));
        filling = true;
        ModelAlias.IsEnabled = id.Length > 0;
        ModelAlias.Text = aliases.GetValueOrDefault(id, "");
        filling = false;
        FillEffort();
    }

    private void FillModelChoices(ModelChoice[] models, string value)
    {
        filling = true;
        ModelId.ItemsSource = models;
        ModelId.Text = value;
        filling = false;
        FillModelSettings();
    }

    private async void LoadModelsClick(object sender, RoutedEventArgs e) => await FetchModelsAsync(true);

    private async Task FetchModelsAsync(bool interactive)
    {
        var url = BaseUrl.Text.Trim();
        var version = ++modelGeneration;
        bool Current() => version == modelGeneration && !token.IsCancellationRequested;
        if (url.Length == 0)
        {
            ModelHint.Text = "서버 주소를 입력하세요.";
            return;
        }
        if (interactive)
        {
            ModelHint.Text = "서버에서 모델을 찾고 있습니다.";
            LoadModels.IsEnabled = false;
        }
        try
        {
            var response = await session.PostAsync("/api/local/models", new { baseUrl = url }, token);
            if (!Current()) return;
            details = response.Rows("modelDetails").ToDictionary(m => m.Str("id"));
            var models = Values(response["models"])
                .Select(id => new ModelChoice(id, LoadedState(details.GetValueOrDefault(id)))).ToArray();
            var selected = ModelId.Text.Trim();
            if (interactive && adding && selected.Length == 0)
            {
                var loaded = models.Where(m => m.Loaded == true).ToArray();
                if (loaded.Length == 1) selected = loaded[0].Id;
            }
            FillModelChoices(models, selected);
            if (interactive)
                ModelHint.Text = models.Length == 0 ? "모델 목록이 비어 있습니다. 모델 ID를 직접 입력할 수 있습니다."
                    : selected.Length == 0 ? $"모델 {models.Length}개를 찾았습니다. 사용할 모델을 선택하세요."
                    : models.Any(m => m.Id == selected) ? $"모델 {models.Length}개를 찾았습니다."
                    : "입력한 ID가 목록에 없습니다. 대화하려면 모델이 서버에 있어야 합니다.";
        }
        catch (Exception e)
        {
            if (Current() && interactive)
            {
                details = [];
                FillModelChoices([], ModelId.Text);
                ModelHint.Text = (e is UserErrorException ? e.Message : "모델 목록을 가져오지 못했습니다.") + " ID를 직접 저장할 수 있습니다.";
            }
        }
        finally { if (Current()) LoadModels.IsEnabled = true; }
    }

    private Dictionary<string, object?> LocalFields()
    {
        var url = BaseUrl.Text.Trim();
        var model = ModelId.Text.Trim();
        if (url.Length == 0 || model.Length is < 1 or > 256)
            throw new UserErrorException("서버 주소와 모델 ID(최대 256자)를 입력하세요.");
        var fields = new Dictionary<string, object?> { ["baseUrl"] = url, ["model"] = model };
        var alias = ModelAlias.Text.Trim();
        if (alias.Length > 50) throw new UserErrorException("모델 호출명은 50자 이내로 입력하세요.");
        if (alias.Length > 0 || !adding) fields["modelAlias"] = alias;
        var effort = efforts.GetValueOrDefault(ModelKey(), "");
        if (effort.Length > 0) fields["effort"] = effort;
        else if (!adding) fields["effort"] = null;
        return fields;
    }

    private async void SaveLocalClick(object sender, RoutedEventArgs e) => await RunAsync(async () =>
    {
        await SaveAsync("/api/update", new { id, expectedRegistration = registration, patch = LocalFields() });
        LoadLocal();
        Notify("모델 설정을 저장했습니다. 계정 목록에서 모델을 확인하세요.");
    });
}
