using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AccountHub.Desktop;

internal static class RouteChecks
{
    private const string Fixture = """
        {
          "accounts": [
            {"id":"login1","registration":"reg1","provider":"codex","mode":"profile","alias":"개발","callId":"primary","enabled":true},
            {"id":"login2","registration":"reg2","provider":"codex","mode":"profile","alias":"개인","callId":"backup","enabled":true},
            {"id":"key","registration":"reg3","provider":"codex","mode":"key","keyStorage":"private","callId":"api","enabled":true},
            {"id":"login3","registration":"reg4","provider":"codex","mode":"profile","callId":"test","enabled":false},
            {"id":"gemini","registration":"reg5","provider":"antigravity","mode":"system","enabled":true},
            {"id":"deep","registration":"reg6","provider":"local","mode":"local","model":"test-local","modelAlias":"연구용","enabled":true}
          ],
          "routeRevisions":{"codex":"rev1","local":"rev-local","antigravity":"rev-agy"},
          "defaultBilling":{"codex":{"chat":"login","analysis":"login","audio":"login","sound":"login","image":"login"},"antigravity":{"chat":"login","image":"login","audio":"login"}},
          "routes":[],
          "recent":[
            {"accountId":"login1","purpose":"analysis","status":"ok","elapsed":23563,"at":1799700000000},
            {"accountId":"gemini","purpose":"image","status":"error","elapsed":538,"at":1799600000000},
            {"accountId":"deep","purpose":"chat","status":"skipped","elapsed":0,"at":1799500000000},
            {"accountId":"gone","purpose":"video","status":"ok","elapsed":145300,"at":1799400000000}
          ]
        }
        """;

    private sealed class RouteServer : HttpMessageHandler
    {
        public readonly JsonObject Snapshot = JsonNode.Parse(Fixture)!.AsObject();
        public JsonObject Last { get; private set; } = new();
        public bool Conflict { get; set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Check(request.Method == HttpMethod.Post && request.RequestUri!.AbsolutePath == "/api/routes", "unexpected route API");
            Last = JsonNode.Parse(await request.Content!.ReadAsStringAsync(token))!.AsObject();
            if (Conflict)
                return new(HttpStatusCode.Conflict) { Content = JsonContent.Create(new { error = "계정이 변경됐습니다." }) };
            Snapshot["routes"] = new JsonArray();
            if (Last["order"]!.AsArray().Count != 0 || Last.Flag("excludeAll"))
                Snapshot["routes"]!.AsArray().Add(Last.DeepClone());
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(Snapshot) };
        }
    }

    private static void Check(bool condition, string description)
    {
        if (!condition) throw new InvalidOperationException("Route check failed: " + description);
    }

    private static void Layout(FrameworkElement panel)
    {
        var size = new Size(615, 335);
        panel.Measure(size);
        panel.Arrange(new Rect(size));
        panel.UpdateLayout();
    }

    private static void Click(Button b)
    {
        Check(b.IsEnabled, "disabled button " + b.Content);
        b.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    }

    private static Button Part(ItemsControl list, int index, string name) =>
        (Button)list.ItemTemplate.FindName(name, (ContentPresenter)list.ItemContainerGenerator.ContainerFromIndex(index));

    internal static async Task RunAsync()
    {
        var server = new RouteServer();
        using var session = new HubSession(new Uri("http://127.0.0.1:12345"), () => true, default, server);
        session.Adopt(server.Snapshot);
        using var panel = new RoutePanel(session);
        using var activity = new ActivityPanel(session);
        string Order() => string.Join(",", panel.Included.Items.Cast<RouteAccount>().Select(x => x.Id));

        async Task Save()
        {
            Click(panel.Save);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            while (!panel.IsEnabled) await Task.Delay(10, timeout.Token);
        }

        Layout(panel);
        Check(!panel.Save.IsEnabled, "an unchanged default cannot silently reset a saved route");
        Check(Order() == "login1,login2" && panel.Excluded.Items.Count == 2, "default logins, API and disabled excluded");
        Click(Part(panel.Included, 0, "Down"));
        Check(Order() == "login2,login1", "move down");
        Click(Part(panel.Included, 1, "Up"));
        Check(Order() == "login1,login2", "move up");
        Click(Part(panel.Excluded, 0, "Toggle"));
        Check(Order() == "login1,login2,key" && panel.Billing.Text.Contains("별도 요금"), "include API with billing note");
        foreach (var purpose in new[] { "analysis", "audio", "sound" })
        {
            panel.Purpose.SelectedValue = purpose;
            Check(Order() == "login1,login2" && panel.Excluded.Items.Count == 1, purpose + " login only");
        }
        panel.SelectProvider("local");
        Check(Order() == "deep", "local default");
        Layout(panel);
        var local = (RouteAccount)panel.Included.Items[0];
        Check(local.Name == "test-local" && local.Detail.Contains("모델 호출명 연구용") && local.Detail.Contains("호출 ID deep"),
            "local row distinguishes model ID, alias and account");
        Check(panel.OrderHint.Text.Contains("같은 모델") && panel.Billing.Text.Contains("로드된 모델"), "model-first routing help");
        panel.SelectProvider("antigravity");
        Check(!panel.OrderHint.Text.Contains("같은 모델"), "reset local routing help on provider change");
        panel.Purpose.SelectedValue = "image";
        Check(Order() == "gemini", "agy image");
        panel.Purpose.SelectedValue = "audio";
        Check(Order() == "gemini", "agy audio");
        panel.SelectProvider("codex");
        Check(Order() == "login1,login2,key", "unsaved draft survives provider changes");
        server.Conflict = true;
        await Save();
        Check(Order() == "login1,login2,key" && panel.Notice.Text == "계정이 변경됐습니다.", "409 keeps draft");
        server.Conflict = false;
        await Save();
        Check(server.Last.Str("expectedRouteRevision") == "rev1" &&
              server.Last.Str("provider") == "codex" && server.Last.Str("purpose") == "chat" &&
              server.Last["order"]!.ToJsonString() == """["login1","login2","key"]""", "save references private IDs and revision");

        Layout(panel);
        for (int i = 0; i < 3; i++) Click(Part(panel.Included, 0, "Toggle"));
        Check(Order() == "" && (string)panel.Save.Content == "모두 제외하고 저장", "explicit exclusion");
        await Save();
        Check(server.Last.Flag("excludeAll") && Order() == "", "persist empty route");
        Click(panel.Reset);
        await Save();
        Check(!server.Last.Flag("excludeAll") && Order() == "login1,login2", "restore server defaults");
        Layout(panel);
        Click(Part(panel.Included, 0, "Down"));
        var changed = server.Snapshot.DeepClone().AsObject();
        changed["accounts"]![0]!["registration"] = "reg7";
        session.Adopt(changed);
        Check(Order() == "login2", "do not transfer old draft position to a reused ID");
        Click(panel.Discard);
        Check(Order() == "login1,login2", "discard draft");
        Layout(activity);
        Check(activity.Recent.Items.Count == 4, "activity includes previous accounts");
        changed["recent"] = new JsonArray();
        session.Adopt(changed);
        Check(activity.Empty.Visibility == Visibility.Visible, "empty activity");
    }
}
