using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace AccountHub.Desktop;

internal sealed partial class OverviewPanel : UserControl, IDisposable
{
    private readonly HubSession session;
    private readonly Action<int, string?> open;
    private readonly Action<string> warn;
    private readonly HashSet<string> collapsed = [];
    private readonly HashSet<string> busy = [];
    private bool disposed, refreshDeferred;
    private string Filter => Filters.SelectedItem is KeyValuePair<string, string> pair ? pair.Key : "";
    internal static readonly DependencyProperty ActionsWidthProperty = DependencyProperty.Register(
        nameof(ActionsWidth), typeof(double), typeof(OverviewPanel), new PropertyMetadata(206d));
    public double ActionsWidth => (double)GetValue(ActionsWidthProperty);

    public OverviewPanel(HubSession session, Action<int, string?> open, Action<string> warn)
    {
        this.session = session;
        this.open = open;
        this.warn = warn;
        InitializeComponent();
        SizeChanged += (_, _) => SetValue(ActionsWidthProperty, ActualWidth < 825 ? 110d : 206d);
        Filters.ItemsSource = new Dictionary<string, string> { [""] = "전체" }.Concat(HubLabels.Providers);
        Filters.SelectedIndex = 0;
        session.Changed += Refresh;
        session.IdentitiesChanged += NamesChanged;
    }

    private void NamesChanged()
    {
        foreach (var row in Rows.Items.OfType<OverviewAccount>()) row.UpdateName();
    }

    private void Refresh()
    {
        // An unrelated login or probe can return a fresh snapshot while the user types.
        if (Keyboard.FocusedElement is TextBox { DataContext: OverviewAccount current } &&
            session.Snapshot.Rows("accounts").Any(a => a.Str("registration") == current.Registration))
        {
            refreshDeferred = true;
            return;
        }
        Render();
    }

    private void Render()
    {
        if (disposed) return;
        refreshDeferred = false;
        var list = session.Snapshot.Rows("accounts").ToArray();
        var stats = session.Snapshot.Rows("stats");
        long Count(string key) => stats.Sum(s => long.TryParse(s.Str(key), out var n) ? n : 0L);
        var skipped = Count("skipped");
        Summary.Text = $"활성 계정  {list.Count(a => a.Flag("enabled"))} / {list.Length}     │     최근 24시간     실행  {Count("calls") - skipped}     성공  {Count("succeeded")}     건너뜀  {skipped}";
        var rows = new List<object>();
        int groups = 0;
        bool anyOpen = false;
        foreach (var (provider, title) in HubLabels.Providers)
        {
            if (Filter.Length != 0 && Filter != provider) continue;
            var accounts = list.Where(a => a.Str("provider") == provider).ToArray();
            if (accounts.Length == 0) continue;
            groups++;
            bool closed = collapsed.Contains(provider);
            rows.Add(new ProviderHeading(provider, title, accounts.Length, closed));
            if (closed) continue;
            anyOpen = true;
            foreach (var a in accounts)
            {
                var row = new OverviewAccount(session, a);
                if (busy.Contains(row.Registration)) row.SetAvailable(false);
                rows.Add(row);
            }
        }
        Empty.Visibility = groups == 0 ? Visibility.Visible : Visibility.Collapsed;
        Fold.Content = anyOpen ? "모두 접기" : "모두 펼치기";
        Fold.Visibility = groups < 2 ? Visibility.Collapsed : Visibility.Visible;
        Rows.ItemsSource = rows;
    }

    private void ApplyFilter(object sender, SelectionChangedEventArgs e)
    {
        collapsed.Remove(Filter);
        Render();
        if (Rows.Items.Count > 0) Rows.ScrollIntoView(Rows.Items[0]);
    }

    private void ToggleGroup(object sender, RoutedEventArgs e)
    {
        if (((Button)sender).DataContext is not ProviderHeading group) return;
        if (!collapsed.Add(group.Provider)) collapsed.Remove(group.Provider);
        Render();
    }

    private void ToggleAll(object sender, RoutedEventArgs e)
    {
        var groups = Rows.Items.OfType<ProviderHeading>().ToArray();
        if (groups.Any(g => !g.Closed)) collapsed.UnionWith(groups.Select(g => g.Provider));
        else collapsed.Clear();
        Render();
    }

    private void Configure(object sender, RoutedEventArgs e)
    {
        if (((Button)sender).DataContext is ProviderHeading heading)
            open(heading.Provider == "local" ? 1 : 2, heading.Provider);
    }

    private void Add(object sender, RoutedEventArgs e)
    {
        var dialog = new AccountDialog(session, null, Filter == "" ? null : Filter) { Owner = Window.GetWindow(this) };
        if (dialog.ShowDialog() != true || disposed) return;
        if (session.Snapshot.Rows("accounts").FirstOrDefault(a => a.Str("id") == dialog.RegisteredId) is { } added)
        {
            collapsed.Remove(added.Str("provider"));
            if (Filter != "" && Filter != added.Str("provider")) Filters.SelectedIndex = 0;
            Render();
            if (Rows.Items.OfType<OverviewAccount>().FirstOrDefault(r => r.Id == dialog.RegisteredId) is { } row)
                Rows.ScrollIntoView(row);
        }
    }

    private async void Edit(object sender, RoutedEventArgs e)
    {
        if (((Button)sender).DataContext is not OverviewAccount row || !row.Available) return;
        new AccountDialog(session, row.Account) { Owner = Window.GetWindow(this) }.ShowDialog();
        // Closing the dialog can cancel the response while the server continues a login.
        if (disposed || row.Account.Str("mode") is not ("system" or "profile")) return;
        try { await session.RefreshAsync(); }
        catch (OperationCanceledException) { }
        catch (UserErrorException error) { warn(error.Message); }
    }

    private static OverviewAccount? Row(object sender) => ((FrameworkElement)sender).DataContext as OverviewAccount;
    private void ToggleEnabled(object sender, RoutedEventArgs e)
    {
        if (Row(sender) is { } row) _ = RunAsync(row, "/api/update", new { enabled = !row.Enabled });
    }

    private void Check(object sender, RoutedEventArgs e)
    {
        if (Row(sender) is { } row) _ = RunAsync(row, "/api/probe");
    }

    private void Limits(object sender, RoutedEventArgs e)
    {
        if (Row(sender) is { } row) _ = RunAsync(row, "/api/limits");
    }

    private void PriorityKey(object sender, KeyEventArgs e)
    {
        if (sender is not TextBox field || Row(sender) is not { } row) return;
        if (e.Key == Key.Escape) field.Text = row.Priority;
        else if (e.Key == Key.Enter) SavePriority(field, row);
        else return;
        e.Handled = true;
    }

    private void PriorityLostFocus(object sender, KeyboardFocusChangedEventArgs e)
    {
        if (sender is TextBox { IsVisible: true } field && Row(sender) is { } row) SavePriority(field, row);
        if (refreshDeferred) Dispatcher.InvokeAsync(() => { if (refreshDeferred && !disposed) Refresh(); });
    }

    private void SavePriority(TextBox field, OverviewAccount row)
    {
        if (field.Text == row.Priority || !row.Available || disposed) return;
        if (!int.TryParse(field.Text, out var priority) || priority is < 0 or > 9999)
        {
            field.Text = row.Priority;
            warn("우선순위는 0부터 9999까지 입력하세요.");
            return;
        }
        _ = RunAsync(row, "/api/update", new { priority });
    }

    private async Task RunAsync(OverviewAccount row, string path, object? patch = null)
    {
        if (disposed || !busy.Add(row.Registration)) return;
        row.SetAvailable(false);
        try
        {
            object body = patch == null ? new { id = row.Id, expectedRegistration = row.Registration }
                : new { id = row.Id, expectedRegistration = row.Registration, patch };
            var snapshot = await session.PostAsync(path, body);
            busy.Remove(row.Registration);
            session.Adopt(snapshot);
            if (path == "/api/probe" && snapshot.Rows("accounts").FirstOrDefault(a => a.Str("registration") == row.Registration) is { } fresh)
                session.ResolveIdentity(fresh);
        }
        catch (OperationCanceledException) { }
        catch (UserErrorException e) { warn(e.Message); }
        finally
        {
            if (busy.Remove(row.Registration) && !disposed) Render();
        }
    }

    public void Dispose()
    {
        disposed = true;
        session.Changed -= Refresh;
        session.IdentitiesChanged -= NamesChanged;
    }
}
