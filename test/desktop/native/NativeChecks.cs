using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace AccountHub.Desktop;

// Run the real XAML on an STA without starting the desktop singleton or loading user settings.
internal sealed class NativeChecks : Application
{
    [STAThread]
    public static int Main()
    {
        var app = new NativeChecks();
        app.Resources = new ResourceDictionary { Source = new Uri("/AI Account Hub;component/Theme.xaml", UriKind.Relative) };
        app.ShutdownMode = ShutdownMode.OnExplicitShutdown;
        return app.Run();
    }

    protected override async void OnStartup(StartupEventArgs e)
    {
        try
        {
            if (e.Args.Contains("--live"))
            {
                await LiveChecks.RunAsync(e.Args.Contains("--ssh"));
                Shutdown(0);
                return;
            }
            await OverviewAsync(e.Args.Contains("--render"));
            await AccountChecks.RunAsync();
            await RouteChecks.RunAsync();
            await ModelChecks.RunAsync();
            Console.WriteLine("Native Manager checks passed.");
            Shutdown(0);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            Shutdown(1);
        }
    }

    private static void Require(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    private sealed class Fixture : HttpMessageHandler
    {
        public int Reads, Writes, InFlight, Peak;
        public bool Fail;
        public readonly JsonObject Summary = JsonNode.Parse("""
            {"accounts":[], "routes":[], "routeRevisions":{}, "stats":[{"calls":31,"succeeded":29,"skipped":1}],
             "recent":[], "platform":"win32", "suggestedIds":{}, "defaultBilling":{}}
            """)!.AsObject();

        public Fixture()
        {
            var accounts = Summary["accounts"]!.AsArray();
            foreach (string provider in HubLabels.Providers.Keys)
                for (int n = 1; n <= 3; n++)
                {
                    var id = provider + "-" + n.ToString("00");
                    accounts.Add(new JsonObject
                    {
                        ["id"] = id, ["callId"] = id, ["alias"] = new[] { "", "주 계정", "개발 테스트", "보조 계정" }[n],
                        ["provider"] = provider, ["mode"] = provider == "local" ? "local" : n == 2 ? "key" : "profile",
                        ["keyStorage"] = "private", ["hasPrivateKey"] = true, ["registration"] = "test-" + id,
                        ["enabled"] = n != 3, ["priority"] = n * 10, ["status"] = n == 2 ? "key-present" : n == 3 ? "login-required" : "ready",
                        ["model"] = "test-model", ["baseUrl"] = "http://localhost:8080/v1"
                    });
                }
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Require(request.Headers.GetValues("Origin").Single() == "http://127.0.0.1:12345" &&
                    request.Headers.GetValues("X-AI-Hub").Single() == "local-ui", "Unexpected API headers");
            JsonObject result = Summary;
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/summary")
            {
                Reads++;
                Require(request.Method == HttpMethod.Get, "Summary method");
            }
            else if (path == "/api/identity")
            {
                var data = await request.Content!.ReadFromJsonAsync<JsonObject>(token);
                Require(data.Str("expectedRegistration") == "test-" + data.Str("id"), "Unpinned identity");
                Peak = Math.Max(Peak, ++InFlight);
                await Task.Delay(15, token);
                InFlight--;
                result = new JsonObject { ["identity"] = data.Str("id") + "@example.test" };
            }
            else
            {
                Writes++;
                Require(path == "/api/update" && request.Method == HttpMethod.Post, "Unexpected request");
                var data = await request.Content!.ReadFromJsonAsync<JsonObject>(token);
                Require(data.Str("expectedRegistration") == "test-codex-01", "Unpinned edit");
                Summary["accounts"]![0]!["enabled"] = data!["patch"]!.Flag("enabled");
            }
            return Fail ? new(HttpStatusCode.Conflict) { Content = JsonContent.Create(new { error = "conflict" }) }
                : new(HttpStatusCode.OK) { Content = JsonContent.Create(result) };
        }
    }

    private static async Task OverviewAsync(bool render)
    {
        var fake = new Fixture();
        bool owned = true;
        using var session = new HubSession(new Uri("http://127.0.0.1:12345/"), () => owned, default, fake);
        await session.RefreshAsync();
        using var board = new HubBoard(session);
        var host = new Window
        {
            Content = board, Width = 1130, Height = 775, ShowInTaskbar = false,
            ShowActivated = false, WindowStyle = WindowStyle.None, Opacity = 0,
            Background = new SolidColorBrush(Color.FromRgb(245,247,248)), Style = (Style)Current.FindResource("HubWindow")
        };
        host.Show();
        await System.Windows.Threading.Dispatcher.Yield(DispatcherPriority.ApplicationIdle);
        var overview = (OverviewPanel)board.Panels.Children[0];
        Require(board.Panels.Children.Count == 1 && overview.Rows.Items.Count == 24, "Eager tab or missing rows");
        for (int i = 0; fake.Peak == 0 || fake.InFlight != 0; ++i)
        {
            Require(i < 200, "Identity queue stalled");
            await Task.Delay(25);
        }
        Require(fake.Peak == 2 && fake.Reads == 1 && fake.Writes == 0, "Unexpected background traffic");
        var item = (OverviewAccount)overview.Rows.Items[1];
        Require(item.Title.Contains("@example.test") && item.Enabled, "Missing identity or state");
        foreach (int width in new[] { 1120, 680 })
        {
            host.Width = width;
            host.UpdateLayout();
            await System.Windows.Threading.Dispatcher.Yield(DispatcherPriority.ApplicationIdle);
            if (render)
            {
                var bitmap = new RenderTargetBitmap((int)board.ActualWidth, (int)board.ActualHeight, 96, 96, PixelFormats.Pbgra32);
                bitmap.Render(board);
                var png = new PngBitmapEncoder();
                png.Frames.Add(BitmapFrame.Create(bitmap));
                using var output = File.Create(Path.Combine(AppContext.BaseDirectory, $"overview-{width}.png"));
                png.Save(output);
            }
        }
        overview.Filters.SelectedIndex = 1;
        Require(overview.Rows.Items.Count == 4, "Provider filter");
        overview.Fold.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Require(overview.Rows.Items.Count == 1, "Group collapse");
        overview.Fold.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        var update = new { id = item.Id, expectedRegistration = item.Registration, patch = new { enabled = false } };
        session.Adopt(await session.PostAsync("/api/update", update));
        Require(!((OverviewAccount)overview.Rows.Items[1]).Enabled, "Update not applied");
        fake.Fail = true;
        try { await session.PostAsync("/api/update", update); throw new Exception("Accepted a 409"); }
        catch (UserErrorException e) when (e.Status == 409) { }
        owned = false;
        try { await session.PostAsync("/api/update", update); throw new Exception("Unowned port"); }
        catch (UserErrorException) { }
        Require(fake.Writes == 2, "A write was replayed or sent after losing ownership");
        try { await session.PostAsync("//other.invalid/api/update", update); throw new Exception("External URI"); }
        catch (ArgumentException) { }
        var invalid = fake.Summary.DeepClone().AsObject();
        invalid["accounts"]!.AsArray().Add(invalid["accounts"]![0]!.DeepClone());
        try { session.Adopt(invalid); throw new Exception("Accepted duplicate registration"); }
        catch (UserErrorException) { }
        host.Close();
        Console.WriteLine("Overview, lazy tabs, bounded identity lookups and API guards passed.");
    }
}
