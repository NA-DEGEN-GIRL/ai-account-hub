using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;

namespace AccountHub.Desktop;

internal sealed partial class AccountDialog
{
    private static readonly string[] EffortLevels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    private readonly Dictionary<(string, string), string> efforts = [];
    private JsonObject[] details = [];
    private int modelGeneration;
    private bool filling;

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
            if (!filling) FillEffort();
        }));
        Effort.SelectionChanged += (_, _) =>
        {
            if (filling || Effort.SelectedValue is not string level) return;
            efforts[ModelKey()] = level;
            FillEffort();
        };
        FillEffort();
    }

    private void LoadLocal()
    {
        if (BaseUrl.Text != account.Str("baseUrl")) BaseUrl.Text = account.Str("baseUrl");
        ModelId.Text = account.Str("model");
        efforts.Clear();
        efforts[ModelKey()] = account.Str("effort");
        FillEffort();
    }

    private static string[] Values(JsonNode? list) =>
        list is JsonArray items ? items.OfType<JsonValue>().Select(s => s.ToString()).ToArray() : [];

    private void FillEffort()
    {
        var key = ModelKey();
        var saved = efforts.GetValueOrDefault(key, "");
        var info = details.FirstOrDefault(m => m.Str("id") == key.Item2);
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

    private void FillModelChoices(string[] models, string value)
    {
        filling = true;
        ModelId.ItemsSource = models;
        ModelId.Text = value;
        filling = false;
        FillEffort();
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
            details = response.Rows("modelDetails").ToArray();
            var models = Values(response["models"]);
            var selected = ModelId.Text.Trim();
            if (interactive && selected.Length == 0 && models.Length > 0) selected = models[0];
            FillModelChoices(models, selected);
            if (interactive)
                ModelHint.Text = models.Length == 0 ? "모델 목록이 비어 있습니다. 모델 ID를 직접 입력할 수 있습니다."
                    : models.Contains(selected) ? $"모델 {models.Length}개를 찾았습니다."
                    : "입력한 ID가 목록에 없습니다. 대화하려면 모델이 서버에 있어야 합니다.";
        }
        catch (Exception e)
        {
            if (Current() && interactive)
                ModelHint.Text = (e is UserErrorException ? e.Message : "모델 목록을 가져오지 못했습니다.") + " ID를 직접 저장할 수 있습니다.";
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
