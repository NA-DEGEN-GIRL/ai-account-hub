using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.ComponentModel;

namespace AccountHub.Desktop;

internal sealed record TransferRow(string Id, string Provider, string Alias, string? Identity,
    string Status, string TargetId, bool Portable, bool ApiKey);
internal sealed record SettingCounts(int Routes, int Defaults, bool Paid);
internal sealed record ProviderSettings(string Provider, int Accounts, bool Matched, SettingCounts Local, SettingCounts Remote);
internal sealed record TransferPreview(string Stamp, TransferRow[] Rows, ProviderSettings[]? Settings = null);
internal sealed record TransferOptions(bool Credentials, bool Names, bool Routes, bool Defaults, bool ApiKeys);
internal sealed record SettingsTransfer(string Direction, string[] Providers, bool Routes, bool Defaults);
internal sealed record TransferResult(string Id, string TargetId, string Status);
internal sealed record TransferReport(TransferResult[] Results, int Routes, int Defaults, int Skipped);

// The browser has no IPC bridge to this service. Only non-secret selections and
// summaries cross the WPF boundary. The helper owns the SSH stream end-to-end.
internal static class TransferService
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static Task<TransferPreview> PreviewAsync(RemoteProfile profile, CancellationToken token) =>
        RunAsync<TransferPreview>(profile, new { action = "preview" }, token);

    public static Task<TransferReport> ApplyAsync(RemoteProfile profile, string stamp, string[] ids,
        TransferOptions options, CancellationToken token) =>
        RunAsync<TransferReport>(profile, new { action = "apply", stamp, ids, options }, token);

    public static Task<TransferReport> ApplySettingsAsync(RemoteProfile profile, string stamp,
        SettingsTransfer selection, CancellationToken token) =>
        RunAsync<TransferReport>(profile, new
        {
            action = "settings", stamp, selection.Direction, selection.Providers, selection.Routes, selection.Defaults
        }, token);

    private static async Task<T> RunAsync<T>(RemoteProfile profile, object request, CancellationToken token)
    {
        profile.Validate();
        var installation = Settings.Current.ReadInstall();
        string helper = Path.Combine(installation.Root, "bin", "account-transfer.js");
        if (!File.Exists(helper) || !File.Exists(installation.Node))
            throw new UserErrorException("이 PC의 계정 전송 도구를 찾지 못했습니다. 앱을 다시 설치하세요.");
        var start = new ProcessStartInfo(installation.Node)
        {
            WorkingDirectory = installation.Root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8
        };
        start.ArgumentList.Add(helper);
        start.ArgumentList.Add("desktop");
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_DEBUG");
        start.Environment.Remove("NODE_DEBUG_NATIVE");
        using var service = new Process { StartInfo = start };
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromMinutes(4));
        try
        {
            token.ThrowIfCancellationRequested();
            service.Start();
            using var stop = deadline.Token.Register(() =>
            {
                try { if (!service.HasExited) service.Kill(entireProcessTree: true); }
                catch (Exception e) when (e is InvalidOperationException or Win32Exception) { }
            });
            service.BeginErrorReadLine();
            var response = service.StandardOutput.ReadToEndAsync(deadline.Token);
            await service.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { profile.Host, profile.Port, request }, Json));
            service.StandardInput.Close();
            await service.WaitForExitAsync(deadline.Token);
            var data = await response;
            using var doc = JsonDocument.Parse(data);
            if (doc.RootElement.TryGetProperty("error", out var problem))
                throw new UserErrorException(problem.GetString() switch
                {
                    "changed" => "계정이나 설정이 변경됐습니다. 목록을 다시 확인해 주세요.",
                    "names" => "계정 ID에 API 키가 포함돼 있습니다. 두 허브의 계정 이름과 호출 ID를 확인하세요.",
                    "busy" => "사용 중인 계정이 있습니다. 작업이 끝난 뒤 다시 확인해 주세요.",
                    "missing-key" => "이 PC에서 API 키를 읽을 수 없습니다. 계정 관리에서 키를 직접 저장한 뒤 다시 확인하세요.",
                    "update" => "서버의 계정 전송 도구를 확인해 주세요. 두 곳에 같은 버전의 허브가 필요합니다.",
                    "ssh" => "SSH 연결 또는 원격 서비스를 확인해 주세요. 전송 중 끊겼다면 받는 쪽의 계정과 설정을 확인하세요.",
                    _ => "전송을 완료하지 못했습니다. 양쪽 허브의 계정 상태를 다시 확인하세요."
                });
            if (service.ExitCode != 0 || doc.RootElement.Deserialize<T>(Json) is not { } result)
                throw new InvalidDataException();
            return result;
        }
        catch (Exception) when (deadline.IsCancellationRequested)
        {
            token.ThrowIfCancellationRequested();
            throw new UserErrorException("전송 시간이 초과되었습니다. 받는 쪽에 반영된 계정과 설정을 확인하세요.");
        }
        catch (UserErrorException) { throw; }
        catch (Exception e) when (e is IOException or InvalidDataException or JsonException or Win32Exception or InvalidOperationException)
        {
            throw new UserErrorException("계정 전송 도구를 실행할 수 없습니다. 연결과 설치 상태를 확인하세요.");
        }
    }
}
