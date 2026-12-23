namespace AccountHub.Desktop;

internal static class SignInLink
{
    public static bool Allows(Uri uri) =>
        uri.Scheme == "https" && uri.IsDefaultPort && uri.UserInfo == "" && uri.Fragment == "" &&
        (uri.Host, uri.AbsolutePath) is ("auth.openai.com", "/codex/device") or
            ("auth.meta.com", "/oauth/device/") or ("cursor.com", "/api/auth/login");
}
