using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;

namespace AccountHub.Desktop;

// Opt-in only. Exercise the real connection lifecycle without emitting account data,
// invoking editor commands, saving screenshots or closing another instance.
internal static class LiveChecks
{
    public static async Task RunAsync(bool withSsh)
    {
        using var process = Process.GetCurrentProcess();
        var window = new MainWindow { Opacity = 0, ShowInTaskbar = false, ShowActivated = false };
        async Task Ready(string expected)
        {
            var watch = Stopwatch.StartNew();
            while (window.ConnectionStatus.Text != expected)
            {
                if (window.ConnectionStatus.Text == "연결 안 됨" || watch.Elapsed.TotalSeconds > 105)
                    throw new Exception("Manager connection error: " + window.Details.Text);
                await Task.Delay(80);
            }
            await Dispatcher.Yield(DispatcherPriority.ApplicationIdle);
            var grid = window.Pages.Children.OfType<Grid>().Single(g => g.IsVisible);
            var board = grid.Children.OfType<HubBoard>().Single();
            if (board.Panels.Children[0] is not OverviewPanel { IsVisible: true })
                throw new Exception("No visible overview.");
            Console.WriteLine($"{expected} (+{(DateTime.Now - process.StartTime).TotalSeconds:F2}s)");
            Console.WriteLine(window.ConnectionStatus.ToolTip);
        }

        try
        {
            window.ContentRendered += (_, _) => Console.WriteLine($"First render +{(DateTime.Now - process.StartTime).TotalSeconds:F2}s");
            window.Show();
            await Ready("로컬 연결됨");
            await Task.Delay(4500);
            process.Refresh();
            Console.WriteLine($"Manager test host: private {process.PrivateMemorySize64 / 1048576d:F1} MiB, working set {process.WorkingSet64 / 1048576d:F1} MiB");
            if (!withSsh) return;
            if (Settings.Current.ReadProfile() == null) throw new Exception("No saved SSH target.");
            window.Remote.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await Ready("SSH 연결됨");
            window.Local.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            await Ready("로컬 연결됨");
            if (window.Pages.Children.Count != 2) throw new Exception("Connection was not retained.");
        }
        finally { window.Close(); }
    }
}
