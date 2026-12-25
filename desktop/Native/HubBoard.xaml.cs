using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;

namespace AccountHub.Desktop;

internal sealed partial class HubBoard : UserControl, IDisposable
{
    private readonly HubSession session;
    private readonly UserControl?[] views = new UserControl?[4];
    private readonly DispatcherTimer auth = new() { Interval = TimeSpan.FromSeconds(4) };
    private int active;
    private bool disposed;
    private bool polling;

    internal HubBoard(HubSession session)
    {
        InitializeComponent();
        this.session = session;
        session.Changed += Changed;
        SizeChanged += (_, _) => Brand.Visibility = ActualWidth < 760 ? Visibility.Collapsed : Visibility.Visible;
        IsVisibleChanged += (_, _) => Changed();
        auth.Tick += PollPending;
        Open(0);
    }

    private void Changed()
    {
        if (disposed || !IsVisible) { auth.Stop(); return; }
        if (session.Snapshot.Rows("accounts").Any(a => a.Str("auth") != "")) auth.Start();
        else auth.Stop();
        Dispatcher.InvokeAsync(() => { if (!disposed && IsVisible) session.ResolveIdentities(); },
            DispatcherPriority.ContextIdle);
    }

    private async void PollPending(object? sender, EventArgs args)
    {
        if (polling || disposed || Window.GetWindow(this) is not { WindowState: not WindowState.Minimized, IsEnabled: true }) return;
        polling = true;
        try { await session.RefreshAsync(); }
        catch (OperationCanceledException) { }
        catch (UserErrorException e) { auth.Stop(); ShowWarning(e.Message); }
        finally { polling = false; }
    }

    private void SelectTab(object sender, RoutedEventArgs e) => Open(int.Parse((string)((RadioButton)sender).Tag));

    private void Open(int index, string? provider = null)
    {
        if (disposed) return;
        Notice.Visibility = Visibility.Collapsed;
        var tabs = new[] { Accounts, Routes, Models, Activity };
        tabs[index].IsChecked = true;
        if (views[active] is { } old) old.Visibility = Visibility.Collapsed;
        active = index;
        if (views[index] == null)
        {
            views[index] = index switch
            {
                0 => new OverviewPanel(session, Open, ShowWarning),
                1 => new RoutePanel(session),
                2 => new ModelPanel(session),
                _ => new ActivityPanel(session)
            };
            Panels.Children.Add(views[index]!);
        }
        var view = views[index]!;
        view.Visibility = Visibility.Visible;
        if (provider != null)
        {
            if (view is ModelPanel models) models.SelectProvider(provider);
            if (view is RoutePanel routes) routes.SelectProvider(provider);
        }
    }

    private void Dismiss(object sender, RoutedEventArgs e) => Notice.Visibility = Visibility.Collapsed;
    private void ShowWarning(string message)
    {
        if (disposed) return;
        Warning.Text = message;
        Notice.Visibility = Visibility.Visible;
    }

    private async void RefreshClick(object sender, RoutedEventArgs e)
    {
        Notice.Visibility = Visibility.Collapsed;
        Refresh.IsEnabled = false;
        try
        {
            await session.RefreshAsync();
            if (disposed) return;
            session.ResolveIdentities(true);
            if (views[active] is ModelPanel models) models.Reload();
        }
        catch (OperationCanceledException) { }
        catch (UserErrorException ex) { ShowWarning(ex.Message); }
        finally { Refresh.IsEnabled = true; }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        auth.Stop();
        auth.Tick -= PollPending;
        session.Changed -= Changed;
        foreach (var panel in views.OfType<IDisposable>()) panel.Dispose();
    }
}
