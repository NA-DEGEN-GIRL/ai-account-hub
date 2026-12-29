using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace AccountHub.Desktop;

internal static class ModelChecks
{
    private sealed class FakeHub : HttpMessageHandler
    {
        internal bool Conflict;
        internal int Checks, Saves, Polls;
        internal JsonObject? LastSave;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(token))!.AsObject();
            var provider = body.Str("provider");
            var catalog = new
            {
                models = new[]
                {
                    new { id = "gemini-test-high", efforts = new[] { "high" } },
                    new { id = "gemini-test-xhigh", efforts = new[] { "xhigh" } }
                },
                imageModels = new[] { "gemini-test-high", "gemini-test-xhigh" },
                imageEfforts = new[] { "high", "xhigh" }, source = "Fixture"
            };
            var features = new[] { "chat", "image" }.Select(purpose =>
                new { purpose, inherited = new { model = "gemini-test" }, efforts = new[] { "low", "high", "xhigh" } });
            HttpResponseMessage Reply(object data, HttpStatusCode status = HttpStatusCode.OK) =>
                new(status) { Content = JsonContent.Create(data) };
            switch (request.RequestUri!.AbsolutePath)
            {
                case "/api/settings":
                    return Reply(new
                    {
                        provider, revision = 3, catalog, features,
                        defaults = new { chat = new { model = "gemini-test-high", effort = "high" } }
                    });
                case "/api/settings/models":
                    return Reply(catalog);
                case "/api/settings/save":
                    Saves++;
                    LastSave = body;
                    return Conflict ? Reply(new { error = "충돌" }, HttpStatusCode.Conflict) :
                        Reply(new { provider, revision = 4, defaults = body["defaults"], features });
                case "/api/cli/check":
                    Checks++;
                    var info = new { installed = "1.0.0", latest = "1.1.0", canUpdate = true, updateAvailable = true };
                    return Reply(new { provider, state = provider == "codex" ? "updating" : "checked", info });
                case "/api/cli/status":
                    Polls++;
                    if (Polls == 1) throw new HttpRequestException();
                    return Reply(new { provider, state = "finished", info = new { installed = "1.1.0", outcome = "updated" } });
                default:
                    throw new InvalidOperationException("Unexpected request in model settings fixture");
            }
        }
    }

    private static IEnumerable<ComboBox> Choices(DependencyObject parent)
    {
        if (parent is ComboBox combo) yield return combo;
        else for (var i = 0; i < VisualTreeHelper.GetChildrenCount(parent); i++)
            foreach (var item in Choices(VisualTreeHelper.GetChild(parent, i))) yield return item;
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static async Task Until(Func<bool> test, string message)
    {
        var watch = Stopwatch.StartNew();
        while (!test() && watch.Elapsed < TimeSpan.FromSeconds(20)) await Task.Delay(25);
        Require(test(), message);
    }

    internal static async Task RunAsync()
    {
        var handler = new FakeHub();
        using var session = new HubSession(new Uri("http://127.0.0.1:1/"), () => true, default, handler);
        session.Adopt(JsonNode.Parse("""
            {"accounts":[{"id":"local-01","registration":"test","mode":"local","provider":"local","model":"test-local",
            "modelAlias":"연구용","baseUrl":"http://127.0.0.1:1/v1","status":"ready","enabled":true,"effort":"high"}],"routes":[],"routeRevisions":{}}
            """)!.AsObject());
        using var panel = new ModelPanel(session);
        panel.SelectProvider("local");
        var window = new Window
        {
            Width = 1050, Height = 720, ShowActivated = false, ShowInTaskbar = false,
            WindowStyle = WindowStyle.None, Opacity = 0, Content = panel
        };
        static void Click(Button button) => button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        try
        {
            window.Show();
            await Until(() => panel.LocalModels.Items.Count == 1, "Could not open local models directly");
            Require(handler.Checks == 0, "The local model shortcut should not start any CLI");
            var local = session.Snapshot.Rows("accounts").Single();
            Require(new OverviewAccount(session, local).Info.Contains("모델 호출명 연구용") &&
                panel.LocalHint.Text.Contains("같은 모델"), "Show model alias and local routing rules");
            var changed = session.Snapshot.DeepClone().AsObject();
            changed["accounts"]![0]!["model"] = new string('a', 256);
            changed["accounts"]![0]!["modelAlias"] = new string('한', 50);
            session.Adopt(changed);
            window.UpdateLayout();
            Require(panel.Scroller.ScrollableWidth == 0, "Long model ID or alias widened the local settings panel");
            panel.SelectProvider("antigravity");
            await Until(() => panel.Features.Items.Count == 2 && panel.AllVersions.IsEnabled && handler.Checks == 5,
                "CLI discovery or provider settings failed");
            window.UpdateLayout();
            Require(panel.Scroller.ScrollableWidth == 0, "Unexpected horizontal overflow at a normal window width");
            var boxes = Choices(panel.Features).ToArray();
            Require(boxes[0].SelectedValue as string == "gemini-test-high", "Missing saved model");
            boxes[1].SelectedValue = "xhigh";
            Require(boxes[0].SelectedValue as string == "gemini-test-xhigh", "Effort should select a catalog variant");
            boxes[0].SelectedValue = "gemini-test-high";
            Require(boxes[1].SelectedValue as string == "high", "Variant should select its matching effort");
            boxes[2].SelectedValue = "@manual";
            Click(panel.SaveDefaults);
            Require(handler.Saves == 0 && panel.Message.Text.Contains("ID"), "An empty manual ID must not be sent");
            ModelFeature Image() => (ModelFeature)panel.Features.Items[1];
            Image().Manual = "gemini-manual";
            panel.SelectProvider("claude");
            panel.SelectProvider("antigravity");
            Require(Image().Manual == "gemini-manual", "Switching providers discarded a draft");
            var beforeRefresh = Image();
            Click(panel.RefreshModels);
            await Until(() => Image() != beforeRefresh && panel.SaveDefaults.IsEnabled, "Catalog refresh failed");
            Require(Image().Manual == "gemini-manual", "Catalog refresh discarded a manual model");
            handler.Conflict = true;
            Click(panel.SaveDefaults);
            await Until(() => panel.ReloadDefaults.IsVisible, "Conflict must offer to reload the current revision");
            Require(!panel.SaveDefaults.IsEnabled && handler.LastSave.Str("expectedRevision") == "3",
                "Save did not guard against stale edits");
            Click(panel.ReloadDefaults);
            await Until(() => panel.Reset.IsEnabled && !Image().IsManual, "Reload did not restore saved defaults");
            handler.Conflict = false;
            Click(panel.Reset);
            Click(panel.SaveDefaults);
            await Until(() => handler.Saves == 2 && !panel.SaveDefaults.IsEnabled && panel.Message.Text.Contains("저장"),
                "Could not reset and save defaults");
            await Until(() => handler.Polls >= 2, "A dropped response interrupted CLI update status polling");
            panel.SelectProvider("codex");
            await Until(() => panel.Installed.Text == "1.1.0", "CLI update status did not recover");
        }
        finally { window.Close(); }
    }
}
