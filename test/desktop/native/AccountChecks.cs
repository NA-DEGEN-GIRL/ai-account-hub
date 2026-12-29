using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;

namespace AccountHub.Desktop;

internal static class AccountChecks
{
    // Render real dialogs and exercise the HTTP client without opening a socket,
    // starting provider CLIs, reading credentials or changing the installed Hub.
    private sealed class FakeHub : HttpMessageHandler
    {
        public const string Summary = """
            {
              "accounts": [
                {"id":"local-01","provider":"local","registration":"00000000000000000000000000000001",
                 "mode":"local","baseUrl":"http://localhost:1234/v1","model":"a","modelAlias":"연구용","effort":"high",
                 "callId":"renamed","alias":"test-label","loginRevision":5,"status":"ready"},
                {"id":"codex-01","provider":"codex","registration":"00000000000000000000000000000002",
                 "mode":"profile","auth":"login","callId":"codex-01","loginRevision":1,"status":"login-required"},
                {"id":"codex-02","provider":"codex","registration":"00000000000000000000000000000003",
                 "mode":"key","keyStorage":"env","keyRef":"HUB_KEY_EXAMPLE","callId":"codex-02",
                 "loginRevision":21,"status":"key-present"}
              ],
              "routes":[], "routeRevisions":{},
              "suggestedIds":{"codex":"codex-03","antigravity":"antigravity-01","local":"local-02"}
            }
            """;
        public readonly Dictionary<string, JsonObject> Requests = [];
        public int AuthChecks;
        public bool Cancelled;
        public string LoginUrl = "https://auth.openai.com/codex/device";
        public string Models = """
            {"models":["b","a"],"modelDetails":[
                {"id":"a","efforts":["medium","high"],"defaultEffort":"medium","loaded":true},
                {"id":"b","efforts":["xhigh"],"defaultEffort":"xhigh","loaded":false}]}
            """;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage msg, CancellationToken token)
        {
            var path = msg.RequestUri!.AbsolutePath;
            if (msg.Content != null)
                Requests[path] = JsonNode.Parse(await msg.Content.ReadAsStringAsync(token))!.AsObject();
            if (path == "/api/auth/cancel") Cancelled = true;
            if (path == "/api/auth/status" && ++AuthChecks == 1) throw new HttpRequestException();
            var response = path switch
            {
                "/api/local/models" => Models,
                "/api/auth/status" when !Cancelled => new JsonObject
                {
                    ["state"] = "pending", ["action"] = "login", ["url"] = LoginUrl, ["code"] = "TEST-0000"
                }.ToJsonString(),
                "/api/auth/status" or "/api/auth/cancel" => """{"state":"error","action":"login","message":"취소됐습니다."}""",
                _ => Summary
            };
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(response, Encoding.UTF8, "application/json")
            };
        }
    }

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException("Account dialog failed: " + message);
    }

    private static void Click(Button button)
    {
        Check(button.IsEnabled && button.Visibility == Visibility.Visible, "button unavailable: " + button.Name);
        button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent, button));
    }

    private static async Task Until(Func<bool> condition)
    {
        var elapsed = Stopwatch.StartNew();
        while (!condition())
        {
            if (elapsed.Elapsed > TimeSpan.FromSeconds(15)) throw new TimeoutException("Account dialog did not become ready.");
            await Task.Delay(30);
        }
    }

    private static async Task InDialog(HubSession session, int? existing, Func<AccountDialog, Task> test)
    {
        var account = existing.HasValue ? session.Snapshot.Rows("accounts").ElementAt(existing.Value) : null;
        var dialog = new AccountDialog(session, account) { Opacity = 0, ShowActivated = false, ShowInTaskbar = false };
        var completed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        dialog.Loaded += async (_, _) =>
        {
            try
            {
                await Dispatcher.Yield(DispatcherPriority.ContextIdle);
                await test(dialog);
                completed.SetResult();
            }
            catch (Exception ex) { completed.SetException(ex); }
            finally { if (dialog.IsVisible) dialog.Close(); }
        };
        dialog.ShowDialog();
        await completed.Task;
    }

    internal static async Task RunAsync()
    {
        var fake = new FakeHub();
        using var session = new HubSession(new Uri("http://127.0.0.1:5000/"), () => true, default, fake);
        session.Adopt(JsonNode.Parse(FakeHub.Summary)!.AsObject());
        await InDialog(session, null, async dialog =>
        {
            Check(dialog.CallId.Text == "codex-03" && (string)dialog.ModeBox.SelectedValue == "profile", "suggested ID");
            dialog.ModeBox.SelectedValue = "key";
            dialog.SecretKey.Password = "TEST-KEY-MOCK";
            dialog.ProviderBox.SelectedValue = "antigravity";
            Check(dialog.SecretKey.Password == "" && (string)dialog.ModeBox.SelectedValue == "profile" &&
                dialog.ModeBox.Items.Count == 2, "switching provider must clear key and disallow Antigravity API");
            dialog.ProviderBox.SelectedValue = "local";
            Check((string)dialog.ModeBox.SelectedValue == "local" && dialog.CallId.Text == "local-02", "local setup");
            dialog.BaseUrl.Text = "http://localhost:1234/v1";
            Click(dialog.LoadModels);
            await Until(() => dialog.ModelId.Items.Count == 2);
            Check(dialog.ModelId.Text == "a" && dialog.LoadState.Text == "로드됨" && dialog.Effort.Items.Count == 3,
                "only loaded model is selected, even when not first");
            dialog.Alias.Text = "관리 전용";
            dialog.ModelAlias.Text = "  연구용  ";
            dialog.Effort.SelectedValue = "high";
            dialog.ModelId.SelectedValue = "b";
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(dialog.Effort.Items.Count == 2 && (string)dialog.Effort.SelectedValue == "", "second model resets effort");
            Check(dialog.ModelAlias.Text == "" && dialog.LoadState.Text == "미로드", "model change clears old alias and state");
            dialog.Effort.SelectedValue = "xhigh";
            dialog.ModelId.SelectedValue = "a";
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check((string)dialog.Effort.SelectedValue == "high", "restore first model effort");
            Check(dialog.ModelAlias.Text == "  연구용  ", "restore first model alias");
            dialog.BaseUrl.Text = "http://localhost:1235/v1";
            Check((string)dialog.Effort.SelectedValue == "" && dialog.LoadState.Text == "", "effort and load state scoped by Base URL");
            Click(dialog.Register);
            await Until(() => dialog.RegisteredId != null);
        });
        var data = fake.Requests["/api/accounts"];
        Check(data.Str("model") == "a" && !data.ContainsKey("effort") && data.Flag("enabled") && !data.ContainsKey("key"),
            "local registration payload");
        Check(data.Str("modelAlias") == "연구용" && data.Str("alias") == "관리 전용" && data.Str("id") == "local-02",
            "public model alias must not replace private label or call ID");
        var knownStates = fake.Models;
        fake.Models = """{"models":["a","b"],"modelDetails":[{"id":"a"},{"id":"b"}]}""";
        await InDialog(session, null, async dialog =>
        {
            dialog.ProviderBox.SelectedValue = "local";
            dialog.BaseUrl.Text = "http://localhost:1234/v1";
            Click(dialog.LoadModels);
            await Until(() => dialog.ModelId.Items.Count == 2);
            Check(dialog.ModelId.Text == "" && dialog.LoadState.Text == "" && !dialog.ModelAlias.IsEnabled,
                "unknown load state must not auto-select a model");
            fake.Models = knownStates.Replace("false", "true");
            Click(dialog.LoadModels);
            await Until(() => dialog.LoadModels.IsEnabled);
            Check(dialog.ModelId.Text == "", "multiple loaded models must not preselect one");
            dialog.ModelId.Text = "b";
            fake.Models = knownStates;
            Click(dialog.LoadModels);
            await Until(() => dialog.LoadModels.IsEnabled);
            Check(dialog.ModelId.Text == "b" && dialog.LoadState.Text == "미로드", "preserve manual selection on refresh");
            dialog.ModelAlias.Text = "  ";
            Click(dialog.Register);
            await Until(() => dialog.RegisteredId != null);
        });
        Check(!fake.Requests["/api/accounts"].ContainsKey("modelAlias"), "omit blank new alias");
        fake.Models = knownStates;
        await InDialog(session, null, async dialog =>
        {
            dialog.ModeBox.SelectedValue = "key";
            dialog.SecretKey.Password = "TEST-KEY-MOCK";
            Click(dialog.Register);
            await Until(() => dialog.RegisteredId != null);
        });
        data = fake.Requests["/api/private-key/add"];
        Check(data.Str("key") == "TEST-KEY-MOCK" && !data.ContainsKey("keyRef"), "direct registration payload");
        await InDialog(session, null, async dialog =>
        {
            dialog.ModeBox.SelectedValue = "key";
            dialog.KeyStorage.SelectedIndex = 1;
            dialog.KeyRef.Text = "HUB_KEY_MOCK";
            Click(dialog.Register);
            await Until(() => dialog.RegisteredId != null);
        });
        data = fake.Requests["/api/accounts"];
        Check(data.Str("keyRef") == "HUB_KEY_MOCK" && !data.ContainsKey("key"), "environment registration payload");
        await InDialog(session, 0, async dialog =>
        {
            await Until(() => dialog.ModelId.Items.Count == 2);
            Check((string)dialog.Effort.SelectedValue == "high", "saved effort");
            Check(dialog.ModelAlias.Text == "연구용" && dialog.ModelAlias.MaxLength == 50, "editable saved model alias");
            Check(HubLabels.Status("model-unloaded") == "미로드" && HubLabels.Status("model-missing") != "미로드",
                "distinguish missing models from unloaded models");
            var editable = (TextBox)dialog.ModelId.Template.FindName("PART_EditableTextBox", dialog.ModelId);
            editable.Text = "manual-model";
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(dialog.ModelAlias.Text == "" && dialog.LoadState.Text == "", "manual model ID resets alias and state");
            editable.Text = "a";
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(dialog.ModelAlias.Text == "연구용", "return to saved model ID");
            dialog.ModelAlias.Text = " ";
            dialog.Effort.SelectedValue = "";
            Click(dialog.SaveLocal);
            await Until(() => dialog.Form.IsEnabled);
            var payload = fake.Requests["/api/update"];
            Check(payload.Str("expectedRegistration").EndsWith("01") &&
                payload["patch"]!.AsObject().ContainsKey("effort") && payload["patch"]!["effort"] == null,
                "explicit effort clear and registration guard");
            Check(payload["patch"].Str("modelAlias", "missing") == "", "explicitly clear existing model alias");
            dialog.ModelAlias.Text = "  개발용 ";
            Click(dialog.SaveLocal);
            await Until(() => dialog.Form.IsEnabled);
            Check(fake.Requests["/api/update"]["patch"].Str("modelAlias") == "개발용", "trim edited model alias");
            dialog.Alias.Text = "custom";
            dialog.CallId.Text = "renamed-2";
            Click(dialog.SaveNames);
            await Until(() => dialog.Form.IsEnabled);
            payload = fake.Requests["/api/names"];
            Check(payload.Str("expectedRegistration").EndsWith("01") && payload.Str("expectedCallId") == "renamed" &&
                payload.Str("expectedAlias") == "test-label" && !payload.ContainsKey("modelAlias"), "names concurrency guards");
        });
        await InDialog(session, 1, async dialog =>
        {
            await Until(() => dialog.Code.Text == "TEST-0000");
            Check(!fake.Requests.ContainsKey("/api/auth") && fake.AuthChecks >= 2 && dialog.AuthLink.IsVisible &&
                !dialog.RemoveAccount.IsEnabled, "retry status without replaying login");
            Click(dialog.CancelAuth);
            await Until(() => dialog.AuthActions.IsVisible);
            Check(fake.Cancelled && fake.Requests["/api/auth/cancel"].Str("expectedRegistration").EndsWith("02") &&
                dialog.Code.Text == "" && dialog.RemoveAccount.IsEnabled, "auth cancellation and cleanup");
        });
        fake.Cancelled = false;
        fake.LoginUrl = "https://example.invalid/codex/device";
        await InDialog(session, 1, async dialog =>
        {
            await Until(() => dialog.CancelAuth.IsEnabled);
            Check(!dialog.AuthLink.IsVisible && !dialog.DeviceStep.IsVisible, "untrusted login URL");
        });
        await InDialog(session, 2, dialog =>
        {
            Check(dialog.ConvertKey.IsVisible && !dialog.PrivatePanel.IsVisible, "environment key state");
            Click(dialog.ConvertKey);
            dialog.SecretKey.Password = "TEST-KEY-MOCK";
            Click(dialog.ConvertKey);
            Check(!dialog.PrivatePanel.IsVisible && dialog.SecretKey.Password == "", "cancel conversion wipes key");
            return Task.CompletedTask;
        });
    }
}
