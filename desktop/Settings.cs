using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AccountHub.Desktop;

internal sealed record RemoteProfile(string Label, string Host, int Port)
{
    public void Validate()
    {
        if (string.IsNullOrWhiteSpace(Label) || Label.Length > 32 || Label.Any(char.IsControl))
            throw new UserErrorException("표시 이름을 32자 이내로 입력하세요.");
        if (Host == null || !Regex.IsMatch(Host, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\z"))
            throw new UserErrorException("SSH 설정의 Host 별칭만 입력하세요. 사용자 이름과 옵션은 SSH 설정에 둡니다.");
        if (Port is < 1024 or > 65535)
            throw new UserErrorException("원격 허브 포트는 1024~65535 사이로 입력하세요.");
    }
}

internal sealed record Installation(string Root, string Node);
internal sealed class Settings(string directoryPath)
{
    public static Settings Current { get; } = new(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AI Account Hub"));
    public string DirectoryPath { get; } = directoryPath;
    private string ProfilePath { get; } = Path.Combine(directoryPath, "desktop.json");
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    public Installation ReadInstall()
    {
        try
        {
            var app = JsonSerializer.Deserialize<Installation>(
                File.ReadAllText(Path.Combine(DirectoryPath, "installation.json")), Options);
            if (app != null && !string.IsNullOrWhiteSpace(app.Root) && Path.IsPathFullyQualified(app.Root) &&
                File.Exists(Path.Combine(app.Root, "scripts", "windows.ps1")) &&
                File.Exists(Path.Combine(app.Root, "bin", "ai-account-hub.js"))) return app;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { }
        throw new UserErrorException("이 PC의 허브 설치 위치를 찾지 못했습니다. 프로젝트에서 데스크톱 설치를 다시 실행하세요.");
    }

    public RemoteProfile? ReadProfile()
    {
        if (!File.Exists(ProfilePath)) return null;
        var profile = JsonSerializer.Deserialize<RemoteProfile>(File.ReadAllText(ProfilePath), Options);
        profile?.Validate();
        return profile;
    }

    public void Save(RemoteProfile? profile)
    {
        if (profile == null)
        {
            try { File.Delete(ProfilePath); }
            catch (DirectoryNotFoundException) { }
            return;
        }
        profile.Validate();
        Directory.CreateDirectory(DirectoryPath);
        string tmp = ProfilePath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(tmp, JsonSerializer.Serialize(profile, Options));
            File.Move(tmp, ProfilePath, true);
        }
        finally { File.Delete(tmp); }
    }
}
