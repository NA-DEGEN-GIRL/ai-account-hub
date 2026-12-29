using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace AccountHub.Desktop;

internal sealed partial class ModelPanel : UserControl, IDisposable
{
    private readonly HubSession session;
    private readonly CancellationTokenSource lifetime;
    private readonly CancellationToken token;
    private readonly Service[] services = HubLabels.Providers.Select(p => new Service(p.Key, p.Value)).ToArray();
    private Service Current => (Service)Providers.SelectedItem;
    private bool started;
    private bool checkedVersions;

    internal ModelPanel(HubSession session)
    {
        this.session = session;
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        token = lifetime.Token;
        InitializeComponent();
        Providers.ItemsSource = services;
        Providers.SelectedIndex = 0;
        session.Changed += RenderLocal;
        Loaded += OnLoaded;
    }

    public void Dispose()
    {
        Loaded -= OnLoaded;
        session.Changed -= RenderLocal;
        lifetime.Cancel();
        lifetime.Dispose();
    }

    internal void SelectProvider(string provider)
    {
        if (HubLabels.Providers.ContainsKey(provider)) Providers.SelectedValue = provider;
    }

    private void OnLoaded(object sender, RoutedEventArgs e)
    {
        started = true;
        ShowProvider();
    }

    private void ProviderChanged(object sender, SelectionChangedEventArgs e)
    {
        if (started && Providers.SelectedItem is Service) ShowProvider();
    }

    private void ShowProvider()
    {
        if (token.IsCancellationRequested) return;
        Scroller.ScrollToTop();
        var local = Current.Id == "local";
        Show(Local, local);
        Show(Cli, !local);
        if (local) { RenderLocal(); return; }
        RenderVersion(Current);
        RenderDraft(Current);
        _ = RequestDraftAsync(Current, "load");
        if (!checkedVersions) _ = CheckAllAsync(false);
    }

    internal void Reload()
    {
        if (token.IsCancellationRequested || !started) return;
        if (Current.Id == "local") { RenderLocal(); return; }
        _ = RequestDraftAsync(Current, "load");
        _ = CheckAllAsync(false);
    }

    private static void Show(UIElement element, bool visible) =>
        element.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;

    private static string Join(params string[] parts) =>
        string.Join("  ·  ", parts.Where(s => !string.IsNullOrWhiteSpace(s)));

    private static string CheckedAt(JsonNode? data) =>
        long.TryParse(data.Str("checkedAt"), out var time) && time is > 0 and <= 253402300799999
            ? DateTimeOffset.FromUnixTimeMilliseconds(time).ToLocalTime().ToString("HH:mm") + " 확인" : "";

    private static void Notice(TextBlock target, string message, bool error)
    {
        target.Text = message;
        target.Foreground = error ? Brushes.Firebrick : Brushes.Teal;
        Show(target, message != "");
    }

    private sealed record LocalEntry(JsonObject Account)
    {
        public string Name => HubLabels.AccountName(Account, null);
        public string Endpoint => Join(Name == Account.Str("model") ? "" : Account.Str("model"), Account.Str("baseUrl"));
        public string Detail => Join(HubLabels.CallLabel(Account),
            "추론 강도 " + Account.Str("effort", "서버 기본값"));
        public string Status => !Account.Flag("enabled") ? "꺼짐" :
            Account.Str("status") == "ready" ? "모델 확인됨" : HubLabels.Status(Account.Str("status"));
    }

    private void RenderLocal()
    {
        if (token.IsCancellationRequested || Current.Id != "local") return;
        LocalHint.Text = HubLabels.LocalSelection + " " + HubLabels.LocalOrder + " 추론 강도를 생략하면 모델별 기본값을 사용합니다.";
        var rows = session.Snapshot.Rows("accounts").Where(a => a.Str("mode") == "local")
            .Select(a => new LocalEntry(a)).ToList();
        LocalModels.ItemsSource = rows;
        Show(Empty, rows.Count == 0);
    }

    private void AddLocal(object sender, RoutedEventArgs e) =>
        new AccountDialog(session, null, "local") { Owner = Window.GetWindow(this) }.ShowDialog();

    private void EditLocal(object sender, RoutedEventArgs e)
    {
        if (sender is Button { DataContext: LocalEntry row })
            new AccountDialog(session, row.Account) { Owner = Window.GetWindow(this) }.ShowDialog();
    }

    private void RefreshCatalog(object sender, RoutedEventArgs e) => _ = RequestDraftAsync(Current, "refresh");
    private void RetryLoad(object sender, RoutedEventArgs e) => _ = RequestDraftAsync(Current, "reload");
    private void Save(object sender, RoutedEventArgs e) => _ = RequestDraftAsync(Current, "save");

    private void Restore(object sender, RoutedEventArgs e)
    {
        BuildRows(Current, new JsonObject());
        MarkDirty(Current);
    }

    private void BuildRows(Service s, JsonObject values)
    {
        s.Rows = s.Settings.Rows("features").Select(feature =>
            new ModelFeature(s.Id, feature, s.Catalog, values[feature.Str("purpose")], () => MarkDirty(s))).ToArray();
    }

    private void MarkDirty(Service s)
    {
        s.Dirty = true;
        if (!s.Stale) s.Message = "";
        RenderDraft(s);
    }

    // Keep an independent in-memory draft per provider. Neither switching tabs
    // nor refreshing the CLI/catalog can silently discard a user's edits.
    private async Task RequestDraftAsync(Service s, string operation)
    {
        if (token.IsCancellationRequested || s.Pending != "" || s.Id == "local") return;
        if (operation == "load" && s.Dirty) return;
        if (operation == "save")
        {
            if (s.Stale || !s.Dirty) return;
            var error = s.Rows.Select(row => row.Error).FirstOrDefault(message => message != null);
            if (error != null)
            {
                s.Message = error;
                s.Error = true;
                RenderDraft(s);
                return;
            }
        }
        s.Pending = operation;
        s.Message = "";
        s.Error = false;
        RenderDraft(s);
        try
        {
            var provider = s.Id;
            var values = new JsonObject();
            foreach (var row in s.Rows) values[row.Purpose] = row.Choice();
            if (operation == "refresh")
            {
                s.Catalog = await session.PostAsync("/api/settings/models", new { provider }, token);
                BuildRows(s, values);
            }
            else
            {
                var result = operation == "save"
                    ? await session.PostAsync("/api/settings/save", new
                    {
                        provider, defaults = values, expectedRevision = s.Settings?["revision"]
                    }, token)
                    : await session.PostAsync("/api/settings", new { provider }, token);
                if (result.Str("provider") != provider || result["revision"] is not JsonValue ||
                    result["features"] is not JsonArray || result["defaults"] is not JsonObject defaults ||
                    (operation != "save" && result["catalog"] is not JsonObject))
                    throw new UserErrorException("모델 설정을 읽을 수 없습니다. 서버 버전을 확인하세요.");
                s.Settings = result;
                if (result["catalog"] is JsonObject catalog) s.Catalog = catalog;
                BuildRows(s, defaults);
                s.Dirty = s.Stale = false;
                if (operation == "save") s.Message = s.Name + " 기본값을 저장했습니다.";
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (UserErrorException e)
        {
            s.Error = true;
            s.Message = e.Message;
            if (operation == "save" && e.Status == 409) s.Stale = true;
        }
        finally
        {
            s.Pending = "";
            RenderDraft(s);
        }
    }

    private void RenderDraft(Service s)
    {
        if (token.IsCancellationRequested || s != Current) return;
        var loaded = s.Settings != null;
        var busy = s.Pending != "";
        Show(Editor, loaded);
        Show(RefreshModels, loaded);
        Show(Footer, loaded);
        Show(ReloadDefaults, !busy && (!loaded || s.Stale));
        RefreshModels.Content = s.Pending == "refresh" ? "갱신 중…" : "모델 목록 갱신";
        SaveDefaults.Content = s.Pending == "save" ? "저장 중…" : "기본값 저장";
        Features.IsEnabled = Reset.IsEnabled = RefreshModels.IsEnabled = !busy && !s.Stale;
        SaveDefaults.IsEnabled = !busy && s.Dirty && !s.Stale;
        Dirty.Text = s.Dirty ? "저장 전" : "";
        Notice(Message, s.Pending is "load" or "reload" ? "설정을 불러오는 중…" : s.Message, s.Error);
        if (!loaded || Features.ItemsSource == s.Rows) return;
        Features.ItemsSource = s.Rows;
        Notes.Text = s.Id switch
        {
            "codex" => "영상 분석은 Codex 로그인 계정으로만 실행합니다. 이미지 API 모델을 고정해도 계정 호출 순서는 유지됩니다.",
            "antigravity" => "이미지 생성은 기본적으로 OpenAI를 사용합니다. Gemini나 Nano Banana를 지정하면 여기에 설정한 Gemini 모델이 요청을 전달하고 agy가 이미지 모델을 선택합니다.",
            _ when s.Rows.Any(row => row.Purpose == "video") => "영상 생성은 프롬프트를 전달하는 CLI의 모델과 추론 강도를 지정합니다.",
            _ => ""
        };
        Show(Notes, Notes.Text != "");
        var imageSource = s.Catalog.Str("imageSource");
        Sources.Text = Join("모델 목록  " + s.Catalog.Str("source"),
            imageSource.Length == 0 ? "" : "이미지  " + imageSource, CheckedAt(s.Catalog), s.Catalog.Str("message"));
    }
}
