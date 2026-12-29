using System.Text.Json.Nodes;

namespace AccountHub.Desktop;

internal static class HubLabels
{
    public static readonly IReadOnlyDictionary<string, string> Providers = new Dictionary<string, string>
    {
        ["codex"] = "Codex", ["claude"] = "Claude", ["antigravity"] = "Antigravity",
        ["grok"] = "Grok", ["muse"] = "Muse Code", ["local"] = "로컬 모델"
    };

    // Never display JSON objects, arrays, or an entire account as a label.
    public static string Str(this JsonNode? node, string key, string fallback = "") =>
        node is JsonObject o && o[key] is JsonValue value ? value.ToString() : fallback;
    public static bool Flag(this JsonNode? node, string key, bool fallback = false) =>
        node is JsonObject o && o[key] is JsonValue value && value.TryGetValue<bool>(out var b) ? b : fallback;
    public static IEnumerable<JsonObject> Rows(this JsonNode? node, string key) =>
        node is JsonObject o && o[key] is JsonArray rows ? rows.OfType<JsonObject>() : [];

    public static string AccountName(JsonObject account, string? identity) =>
        new[] { account.Str("alias"), CredentialName(account, identity), account.Str("callId"), account.Str("id") }
            .FirstOrDefault(n => !string.IsNullOrWhiteSpace(n)) ?? "계정";

    public static string CredentialName(JsonObject a, string? identity) => a.Str("mode") switch
    {
        "key" => a.Str("keyStorage") == "env" ? a.Str("keyRef") : "",
        "local" => a.Str("model"),
        _ => identity ?? ""
    };

    public static string CallLabel(JsonObject account)
    {
        var id = "호출 ID " + account.Str("callId", account.Str("id"));
        var alias = account.Str("modelAlias");
        return account.Str("mode") == "local" && alias.Length > 0 ? $"모델 호출명 {alias}\n{id}" : id;
    }

    internal const string LocalSelection = "모델 ID나 모델 호출명으로 모델을 선택합니다. 생략하면 로드된 모델을 우선하며, 후보가 여러 개면 모델을 지정하세요.";
    internal const string LocalOrder = "같은 모델을 제공하는 서버에만 호출 순서를 적용합니다.";

    public static string Status(string status) => status switch
    {
        "ready" => "로그인 확인", "key-present" => "키 설정됨", "file-present" => "인증 파일 있음",
        "login-required" => "로그인 필요", "key-missing" => "키 누락", "cli-missing" => "CLI 미설치",
        "unchecked" => "미확인", "probe-error" => "확인 실패", "model-missing" => "목록에 모델 없음", "model-unloaded" => "미로드",
        "local-unreachable" => "서버 연결 불가", "local-interrupted" => "연결 끊김",
        "local-tls" => "인증서 확인 실패", "local-timeout" => "응답 시간 초과", "local-invalid" => "모델 목록 형식 오류",
        "api-login" => "API 키로 별도 등록 필요", "plugin-missing" => "영상 플러그인 필요",
        "quota-exhausted" => "사용 한도 도달", "ok" => "성공", "error" => "오류", "skipped" => "건너뜀",
        _ when status.StartsWith("local-http-") => "HTTP " + status[11..],
        _ => status
    };
}
