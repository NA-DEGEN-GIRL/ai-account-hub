using System.Globalization;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;

namespace AccountHub.Desktop;

internal sealed partial class ActivityPanel : UserControl, IDisposable
{
    private readonly HubSession session;

    internal ActivityPanel(HubSession session)
    {
        InitializeComponent();
        this.session = session;
        session.Changed += Refresh;
        Refresh();
    }

    private void Refresh()
    {
        var snapshot = session.Snapshot;
        var accounts = snapshot.Rows("accounts").ToDictionary(a => a.Str("id"));
        Recent.ItemsSource = snapshot.Rows("recent").Take(40)
            .Select(e => Entry(e, accounts.GetValueOrDefault(e.Str("accountId")))).ToArray();
        Empty.Visibility = Recent.HasItems ? Visibility.Collapsed : Visibility.Visible;
        Header.Visibility = Recent.HasItems ? Visibility.Visible : Visibility.Collapsed;
    }

    private static object Entry(JsonObject e, JsonObject? account)
    {
        DateTimeOffset? at = long.TryParse(e.Str("at"), out long unix) && unix is >= 0 and <= 253402300799999
            ? DateTimeOffset.FromUnixTimeMilliseconds(unix).ToLocalTime() : null;
        var key = new RouteKey(account.Str("provider"), e.Str("purpose"));
        string provider = HubLabels.Providers.GetValueOrDefault(key.Provider, key.Provider);
        var status = e.Str("status");
        string alias = account.Str("alias");
        string callId = account.Str("callId", e.Str("accountId", "—"));
        return new
        {
            Time = at?.ToString("HH:mm:ss", CultureInfo.InvariantCulture) ?? "—",
            Date = at?.ToString("yyyy.MM.dd", CultureInfo.InvariantCulture) ?? "",
            Name = alias.Length > 0 ? alias : provider.Length > 0 ? provider : "이전 계정",
            CallId = "호출 ID " + callId,
            Purpose = key is { Provider: "antigravity", Purpose: "image" } ? "Nano Banana\n이미지 생성·편집" : key.Label,
            Provider = alias.Length > 0 ? provider : "",
            Status = status,
            Result = HubLabels.Status(status),
            Elapsed = long.TryParse(e.Str("elapsed"), out long elapsed) ? $"{elapsed:N0} ms" : "—"
        };
    }

    public void Dispose() => session.Changed -= Refresh;
}
