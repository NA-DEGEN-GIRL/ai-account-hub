using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace AccountHub.Desktop;

internal sealed partial class RoutePanel : UserControl, IDisposable
{
    private readonly HubSession session;
    private readonly RouteOrder route = new();
    private bool saving;
    private bool disposed;

    internal RoutePanel(HubSession session)
    {
        this.session = session;
        InitializeComponent();
        route.Reconcile(session.Snapshot);
        Service.ItemsSource = HubLabels.Providers;
        Service.SelectedIndex = 0;
        session.Changed += Refresh;
        session.IdentitiesChanged += RefreshNames;
        Unloaded += (_, _) => CancelDrag();
    }

    internal void SelectProvider(string provider)
    {
        if (HubLabels.Providers.ContainsKey(provider)) Service.SelectedValue = provider;
    }

    private void ServiceChanged(object sender, SelectionChangedEventArgs e)
    {
        if (Service.SelectedValue is not string provider) return;
        Purpose.ItemsSource = RouteKey.Purposes(provider).Select(t => new RouteKey(provider, t)).ToArray();
        Purpose.SelectedIndex = 0;
    }

    private void PurposeChanged(object sender, SelectionChangedEventArgs e)
    {
        if (Purpose.SelectedItem is not RouteKey) return;
        Viewport.ScrollToTop();
        Render();
    }

    private void Refresh()
    {
        route.Reconcile(session.Snapshot);
        if (!saving) Render();
    }

    private void RefreshNames()
    {
        foreach (RouteAccount row in Included.Items) row.UpdateName(session);
        foreach (RouteAccount row in Excluded.Items) row.UpdateName(session);
    }

    private void Render(string notice = "", bool error = false)
    {
        CancelDrag();
        if (disposed || Purpose.SelectedItem is not RouteKey key) return;
        route.Load(session.Snapshot, key);
        var selected = route.Order.ToHashSet();
        Included.ItemsSource = route.Order.Select((id, i) =>
            new RouteAccount(route.Accounts[id], i + 1, route.Order.Length)).ToArray();
        Excluded.ItemsSource = route.Accounts.Where(p => !selected.Contains(p.Key))
            .Select(p => new RouteAccount(p.Value, 0, 0)).ToArray();
        RefreshNames();
        Remaining.Visibility = Excluded.HasItems ? Visibility.Visible : Visibility.Collapsed;
        Empty.Visibility = Included.HasItems ? Visibility.Collapsed : Visibility.Visible;
        Empty.Text = route.Manual != null
            ? route.Dirty ? "저장하면 이 기능에서 계정을 자동으로 선택하지 않습니다."
                          : "모든 계정이 제외되어 있습니다. 계정을 추가하거나 기본 순서로 복원하세요."
            : route.Accounts.Count == 0 ? "이 기능에 등록된 계정이 없습니다." : "기본 순서에 사용 가능한 계정이 없습니다.";
        bool excludeAll = route.Manual is { Length: 0 };
        Mode.Text = (excludeAll ? "모두 제외" : route.Manual == null ? "기본 순서" : "직접 지정") +
            (route.Dirty ? " · 저장 전" : "");
        Reset.IsEnabled = route.Manual != null;
        Discard.Visibility = route.Dirty ? Visibility.Visible : Visibility.Collapsed;
        OrderHint.Text = (key.Provider == "local" ? HubLabels.LocalOrder :
            "위에서부터 사용 가능한 계정을 찾습니다.") + " 손잡이를 드래그하거나 화살표로 옮기세요.";
        Billing.Text = route.Billing;
        Save.IsEnabled = !saving && route.CanSave;
        Save.Content = saving ? "저장 중…" : !route.Dirty ? "순서 저장" : excludeAll ? "모두 제외하고 저장" : "변경한 순서 저장";
        if (route.Revision.Length == 0)
        {
            notice = "계정 등록 정보를 확인할 수 없습니다. Hub를 업데이트한 뒤 새로고침하세요.";
            error = true;
        }
        Notice.Foreground = error ? Brushes.Firebrick : Brushes.Teal;
        Notice.Text = notice;
        Notice.Visibility = notice.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
    }

    private void ResetOrder(object sender, RoutedEventArgs e)
    {
        route.Edit(null);
        Render("저장하면 기본 우선순위를 따릅니다.");
    }

    private void DiscardOrder(object sender, RoutedEventArgs e)
    {
        route.Discard(route.Key);
        Render("저장 전 변경을 취소했습니다.");
    }

    private async void SaveOrder(object sender, RoutedEventArgs e)
    {
        if (saving || disposed || !route.CanSave) return;
        var key = route.Key;
        saving = true;
        IsEnabled = false;
        Save.Content = "저장 중…";
        string message = "호출 순서를 저장했습니다.";
        bool error = false;
        try
        {
            var result = await session.PostAsync("/api/routes", route.Request(), session.Token);
            if (disposed) return;
            session.Adopt(result);
            route.Discard(key);
        }
        catch (OperationCanceledException) when (disposed || session.Token.IsCancellationRequested) { }
        catch (Exception ex)
        {
            error = true;
            message = ex is UserErrorException ? ex.Message : "호출 순서를 저장하지 못했습니다. 새로고침한 뒤 다시 시도하세요.";
        }
        finally
        {
            saving = false;
            if (!disposed)
            {
                IsEnabled = true;
                Render(message, error);
            }
        }
    }

    private void ToggleAccount(object sender, RoutedEventArgs e)
    {
        var row = (RouteAccount)((Button)sender).DataContext;
        string[] next = row.Included ? route.Order.Where(id => id != row.Id).ToArray() : [..route.Order, row.Id];
        route.Edit(next);
        Render(row.CallId + (row.Included ? " 계정을 제외했습니다." : " 계정을 추가했습니다."));
        FocusControl(row.Included && next.Length > 0 ? next[Math.Min(row.Rank - 1, next.Length - 1)] : row.Id, "Toggle");
    }

    private void MoveUp(object sender, RoutedEventArgs e) => Step(sender, -1);
    private void MoveDown(object sender, RoutedEventArgs e) => Step(sender, 1);

    private void Step(object sender, int delta)
    {
        var row = (RouteAccount)((Button)sender).DataContext;
        Move(row, row.Rank - 1 + delta);
    }

    private void Move(RouteAccount row, int to)
    {
        int from = row.Rank - 1;
        if (from == to || to < 0 || to >= route.Order.Length || route.Order[from] != row.Id) return;
        var next = route.Order.ToList();
        next.RemoveAt(from);
        next.Insert(to, row.Id);
        route.Edit([..next]);
        Render($"{row.CallId} 계정을 {to + 1}번째로 옮겼습니다.");
        FocusControl(row.Id, to == 0 || (from < to && to < next.Count - 1) ? "Down" : "Up");
    }

    private static FrameworkElement? Part(ItemsControl items, int index, string name) =>
        items.ItemContainerGenerator.ContainerFromIndex(index) is ContentPresenter container
            ? items.ItemTemplate.FindName(name, container) as FrameworkElement : null;

    private void FocusControl(string id, string name)
    {
        // Repeated keyboard moves should follow the same account as its rank changes.
        UpdateLayout();
        var items = route.Order.Contains(id) ? Included : Excluded;
        for (int i = 0; i < items.Items.Count; i++)
        {
            if (((RouteAccount)items.Items[i]).Id != id) continue;
            Part(items, i, name)?.Focus();
            return;
        }
    }

    public void Dispose()
    {
        disposed = true;
        CancelDrag();
        session.Changed -= Refresh;
        session.IdentitiesChanged -= RefreshNames;
    }
}
