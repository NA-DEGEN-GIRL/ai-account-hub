using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;

namespace AccountHub.Desktop;

public partial class MainWindow : Window
{
    private RemoteProfile? profile;
    private readonly Dashboard?[] dashboards = new Dashboard?[2];
    private readonly string?[] failures = new string?[2];
    private readonly DispatcherTimer check = new() { Interval = TimeSpan.FromSeconds(3) };
    private int selected;
    private bool closing;
    private static readonly Brush Mint = new SolidColorBrush(Color.FromRgb(220, 255, 242));
    private static readonly Brush Ink = new SolidColorBrush(Color.FromRgb(18, 60, 52));

    public MainWindow()
    {
        InitializeComponent();
        Width = Math.Min(Width, SystemParameters.WorkArea.Width * .96);
        Height = Math.Min(Height, SystemParameters.WorkArea.Height * .96);
        try { profile = Settings.Current.ReadProfile(); }
        catch { Remote.ToolTip = "저장된 연결을 읽을 수 없습니다. 연결 설정에서 다시 입력하세요."; }
        check.Tick += (_, _) =>
        {
            if (WindowState == WindowState.Minimized) return;
            for (int i = 0; i < dashboards.Length; i++)
                if (dashboards[i] is { Ready: true, Connected: false } page) Disconnected(i, page);
        };
        ContentRendered += StartConnection;
        void StartConnection(object? sender, EventArgs args)
        {
            ContentRendered -= StartConnection;
            check.Start();
            if (dashboards[selected] == null) ShowTarget(selected);
        }
        Closed += (_, _) =>
        {
            closing = true;
            check.Stop();
            for (int i = 0; i < dashboards.Length; i++) RemovePage(i);
        };
    }

    internal void BringToFront()
    {
        if (closing) return;
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
        Focus();
    }

    private void LocalClick(object sender, RoutedEventArgs e) => ShowTarget(0);
    private void RemoteClick(object sender, RoutedEventArgs e)
    {
        if (profile == null) ConfigureClick(sender, e);
        else ShowTarget(1);
    }
    private void RetryClick(object sender, RoutedEventArgs e) => ShowTarget(selected);

    private void TransferClick(object sender, RoutedEventArgs e)
    {
        if (profile == null) ConfigureClick(sender, e);
        if (profile == null || closing) return;
        var dialog = new TransferDialog(profile) { Owner = this };
        if (dialog.ShowDialog() != true || closing) return;
        // Either dashboard can contain unsaved edits.
        int target = dialog.DestinationIsLocal ? 0 : 1;
        string label = target == 0 ? "이 PC" : "서버";
        if (dashboards[target] is { Ready: true, Connected: true } page)
        {
            if (MessageBox.Show(this, $"{label} 화면을 새로 고칠까요? 이 화면에서 저장하지 않은 설정은 사라집니다.",
                $"{label} 화면 열기", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No)
                == MessageBoxResult.Yes && dashboards[target] == page && page.Connected)
            {
                RemovePage(target);
            }
        }
        ShowTarget(target);
    }

    private void ConfigureClick(object sender, RoutedEventArgs e)
    {
        var editor = new ProfileDialog(profile) { Owner = this };
        if (editor.ShowDialog() != true) return;
        if (profile != editor.Result)
        {
            RemovePage(1);
            profile = editor.Result;
            failures[1] = null;
        }
        ShowTarget(profile == null ? 0 : 1);
    }

    private void RemovePage(int index)
    {
        var page = dashboards[index];
        dashboards[index] = null;
        if (page == null) return;
        Pages.Children.Remove(page.View);
        page.Dispose();
    }

    private void Disconnected(int index, Dashboard page)
    {
        if (closing || dashboards[index] != page) return;
        RemovePage(index);
        failures[index] = index == 0 ? "허브와의 연결이 끊겼습니다. 다시 연결하면 실행 상태를 확인합니다."
            : "SSH 연결이 끊겼습니다. 서버 연결을 다시 시도하세요.";
        if (selected == index) Render();
    }

    private async void ShowTarget(int index)
    {
        if (closing) return;
        selected = index;
        if (dashboards[index] is { } existing)
        {
            if (!existing.Ready || existing.Connected) { Render(); return; }
            RemovePage(index);
        }
        failures[index] = null;
        Dashboard? page = null;
        try
        {
            page = new Dashboard();
            dashboards[index] = page;
            Pages.Children.Add(page.View);
            page.ProgressChanged += () => { if (selected == index && !closing) Render(); };
            Render();
            await page.ConnectAsync(index == 0 ? null : profile);
        }
        catch (Exception e)
        {
            if (closing || dashboards[index] != page) return;
            RemovePage(index);
            failures[index] = e switch
            {
                UserErrorException => e.Message,
                TimeoutException or OperationCanceledException => "허브 응답 시간이 초과됐습니다. 잠시 후 다시 연결하세요.",
                System.Net.Http.HttpRequestException => "허브에서 응답하지 않습니다. 잠시 후 다시 연결하세요.",
                _ => "관리 화면을 불러오지 못했습니다. 설치와 연결 상태를 확인한 뒤 다시 시도하세요."
            };
        }
        if (!closing && selected == index) Render();
    }

    private void Render()
    {
        bool isLocal = selected == 0;
        string name = isLocal ? "이 PC" : profile!.Label;
        RemoteName.Text = profile?.Label ?? "SSH 연결";
        Title = $"AI Account Hub  ·  {name}";
        foreach (var button in new[] { Local, Remote })
        {
            bool active = button == (isLocal ? Local : Remote);
            button.Foreground = active ? Ink : Mint;
            button.Background = active ? Brushes.White : Brushes.Transparent;
        }
        var error = failures[selected];
        bool ready = dashboards[selected]?.Ready == true;
        for (int i = 0; i < dashboards.Length; i++)
            if (dashboards[i] is { } page)
                page.View.Visibility = selected == i && ready ? Visibility.Visible : Visibility.Collapsed;

        Message.Visibility = ready ? Visibility.Collapsed : Visibility.Visible;
        ConnectionStatus.Text = ready ? (isLocal ? "로컬 연결됨" : "SSH 연결됨")
            : error != null ? "연결 안 됨" : "연결 중";
        Indicator.Fill = ready ? Brushes.Aquamarine : error != null ? Brushes.LightSalmon : Brushes.Khaki;
        Headline.Text = error != null ? "연결을 확인해 주세요" : name + "에 연결 중";
        Details.Text = error ?? dashboards[selected]?.Progress ?? "";
        ConnectionStatus.ToolTip = dashboards[selected]?.Timing;
        Retry.Visibility = error == null ? Visibility.Collapsed : Visibility.Visible;
        Progress.Visibility = error == null ? Visibility.Visible : Visibility.Collapsed;
    }
}
