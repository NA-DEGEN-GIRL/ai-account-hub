using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AccountHub.Desktop;

// One session per verified target. A switch never changes where a pending request goes.
internal sealed class HubSession : IDisposable
{
    private readonly HttpClient http;
    private readonly Func<bool> ownsPort;
    private readonly CancellationTokenSource lifetime;
    private readonly SemaphoreSlim writes = new(1);
    private readonly SemaphoreSlim lookups = new(2);
    private readonly Dictionary<(string Registration, string Revision), string?> identities = [];
    private readonly Dictionary<(string Registration, string Revision), object> pending = [];
    private bool disposed;
    public CancellationToken Token { get; }
    public JsonObject Snapshot { get; private set; } = new();
    public event Action? Changed;
    public event Action? IdentitiesChanged;

    public HubSession(Uri origin, Func<bool> ownsPort, CancellationToken token, HttpMessageHandler? handler = null)
    {
        if (origin.Scheme != "http" || origin.Host != "127.0.0.1" || origin.AbsolutePath != "/" ||
            origin.UserInfo.Length != 0 || origin.Query.Length != 0 || origin.Fragment.Length != 0)
            throw new ArgumentException("A loopback Hub origin is required.", nameof(origin));
        this.ownsPort = ownsPort;
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(token);
        Token = lifetime.Token;
        http = new HttpClient(handler ?? new HttpClientHandler
        {
            AllowAutoRedirect = false, UseProxy = false, UseCookies = false,
        })
        {
            BaseAddress = origin, MaxResponseContentBufferSize = 4 * 1024 * 1024,
            Timeout = Timeout.InfiniteTimeSpan
        };
        http.DefaultRequestHeaders.Add("X-AI-Hub", "local-ui");
        http.DefaultRequestHeaders.Add("Origin", origin.GetLeftPart(UriPartial.Authority));
    }

    private async Task<JsonObject> RequestAsync(string path, object? data, CancellationToken token)
    {
        if (!path.StartsWith("/api/", StringComparison.Ordinal) ||
            path.Skip(5).Any(c => !char.IsAsciiLetterOrDigit(c) && c != '/' && c != '-'))
            throw new ArgumentException("Invalid Hub endpoint.", nameof(path));
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(Token, token);
        deadline.CancelAfter(TimeSpan.FromSeconds(path switch
        {
            "/api/summary" => 15, "/api/identity" => 35, "/api/cli/update" => 600,
            _ when path.StartsWith("/api/cli/") || path.StartsWith("/api/settings") => 180,
            _ => 60
        }));
        try
        {
            deadline.Token.ThrowIfCancellationRequested();
            if (!ownsPort()) throw new UserErrorException("허브 연결이 끊겼습니다. 다시 연결하세요.");
            using var request = new HttpRequestMessage(data == null ? HttpMethod.Get : HttpMethod.Post, path);
            if (data != null) request.Content = JsonContent.Create(data);
            using var response = await http.SendAsync(request, deadline.Token);
            deadline.Token.ThrowIfCancellationRequested();
            if (!ownsPort()) throw new UserErrorException("허브 연결이 변경됐습니다. 다시 연결하세요.");
            if (response.Content.Headers.ContentType?.MediaType != "application/json")
                throw new UserErrorException("허브 응답 형식을 확인할 수 없습니다. 서버 버전을 확인하세요.",
                    response.IsSuccessStatusCode ? 0 : (int)response.StatusCode);
            var json = JsonNode.Parse(await response.Content.ReadAsByteArrayAsync(deadline.Token)) as JsonObject;
            if (!response.IsSuccessStatusCode)
            {
                var error = json.Str("error");
                throw new UserErrorException(error.Length is > 0 and <= 512 ? error :
                    $"요청에 실패했습니다. (HTTP {(int)response.StatusCode})", (int)response.StatusCode);
            }
            return json ?? throw new JsonException();
        }
        catch (OperationCanceledException) when (!Token.IsCancellationRequested && !token.IsCancellationRequested)
        {
            if (data == null) throw new UserErrorException("계정 목록을 불러오는 시간이 초과됐습니다.", 408);
            throw new UserErrorException("응답이 늦어 결과를 확인하지 못했습니다. 다시 실행하기 전에 새로고침하세요.", 408);
        }
        catch (HttpRequestException)
        {
            throw new UserErrorException("허브 응답을 받지 못했습니다. 연결 상태를 확인하고 새로고침하세요.", 502);
        }
        catch (JsonException)
        {
            throw new UserErrorException("허브 응답을 읽을 수 없습니다. 서버 버전을 확인하세요.");
        }
    }

    // Serialize summary-producing operations so late reads cannot replace newer edits.
    public async Task RefreshAsync(CancellationToken token = default)
    {
        await writes.WaitAsync(token);
        try { Adopt(await RequestAsync("/api/summary", null, token)); }
        finally { writes.Release(); }
    }

    public async Task<JsonObject> PostAsync(string path, object data, CancellationToken token = default)
    {
        ArgumentNullException.ThrowIfNull(data);
        if (path is "/api/identity" or "/api/auth" or "/api/auth/status" or "/api/auth/cancel" or "/api/local/models" or "/api/settings" ||
            path.StartsWith("/api/cli/") || path.StartsWith("/api/settings/"))
            return await RequestAsync(path, data, token);
        await writes.WaitAsync(token);
        try { return await RequestAsync(path, data, token); }
        finally { writes.Release(); }
    }

    public void Adopt(JsonObject snapshot)
    {
        Token.ThrowIfCancellationRequested();
        if (snapshot["accounts"] is not JsonArray list || snapshot["routes"] is not JsonArray ||
            snapshot["routeRevisions"] is not JsonObject ||
            list.Any(n => n is not JsonObject || n.Str("id").Length == 0 || n.Str("registration").Length == 0) ||
            list.Select(n => n.Str("id")).Distinct().Count() != list.Count ||
            list.Select(n => n.Str("registration")).Distinct().Count() != list.Count)
            throw new UserErrorException("이 버전의 허브와 호환되지 않습니다. 서버를 업데이트하세요.");
        Snapshot = snapshot;
        var valid = Snapshot.Rows("accounts").Where(CanIdentify).Select(Key).ToHashSet();
        foreach (var stale in identities.Keys.Where(key => !valid.Contains(key)).ToArray())
            identities.Remove(stale);
        foreach (var stale in pending.Keys.Where(key => !valid.Contains(key)).ToArray())
            pending.Remove(stale);
        Changed?.Invoke();
    }

    private static (string, string) Key(JsonObject a) => (a.Str("registration"), a.Str("loginRevision"));
    private static bool CanIdentify(JsonObject a) => a.Str("mode") is "profile" or "system" && a.Str("auth") == "";
    public string? Identity(JsonObject a) => identities.GetValueOrDefault(Key(a));

    // Resolve names only after the first paint. Some providers must run a CLI for this.
    public void ResolveIdentities(bool refresh = false)
    {
        if (Token.IsCancellationRequested) return;
        if (refresh) { identities.Clear(); pending.Clear(); IdentitiesChanged?.Invoke(); }
        foreach (var account in Snapshot.Rows("accounts").Where(CanIdentify))
            if (!identities.ContainsKey(Key(account)) && !pending.ContainsKey(Key(account))) ResolveIdentity(account);
    }

    public void ResolveIdentity(JsonObject account)
    {
        if (!CanIdentify(account) || Token.IsCancellationRequested) return;
        var marker = new object();
        bool hadName = identities.Remove(Key(account));
        pending[Key(account)] = marker;
        if (hadName) IdentitiesChanged?.Invoke();
        _ = ResolveAsync(account, marker);
    }

    private async Task ResolveAsync(JsonObject account, object marker)
    {
        var key = Key(account);
        bool StillCurrent() => !Token.IsCancellationRequested && pending.GetValueOrDefault(key) == marker &&
            Snapshot.Rows("accounts").Any(a => CanIdentify(a) && Key(a) == key);
        try
        {
            for (int attempt = 0; attempt < 4; attempt++)
            {
                if (attempt > 0) await Task.Delay(600 << attempt, Token);
                await lookups.WaitAsync(Token);
                try
                {
                    if (!StillCurrent()) return;
                    var result = await PostAsync("/api/identity",
                        new { id = account.Str("id"), expectedRegistration = key.Item1 }, Token);
                    if (!StillCurrent()) return;
                    if (result.Flag("busy")) continue;
                    identities[key] = result.Str("identity");
                    IdentitiesChanged?.Invoke();
                    return;
                }
                finally { lookups.Release(); }
            }
        }
        catch (Exception e) when (e is OperationCanceledException or UserErrorException) { }
        finally { if (pending.GetValueOrDefault(key) == marker) pending.Remove(key); }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        Changed = IdentitiesChanged = null;
        lifetime.Cancel();
        http.Dispose();
        lifetime.Dispose();
    }
}
