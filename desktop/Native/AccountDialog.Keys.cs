using System.Text.RegularExpressions;
using System.Windows;

namespace AccountHub.Desktop;

internal sealed partial class AccountDialog
{
    private long keyRevision;
    private bool converting;

    private void DisplayKey()
    {
        bool environment = account.Str("keyStorage") == "env";
        bool present = account.Flag("hasPrivateKey");
        keyRevision = long.TryParse(account.Str("loginRevision"), out var revision) ? revision : -1;
        converting = false;
        ShowIf(EnvironmentPanel, false);
        ShowIf(PrivatePanel, !environment);
        ShowIf(ConvertKey, environment);
        ShowIf(DeleteKey, !environment && present);
        ConvertKey.Content = "직접 저장으로 전환";
        SaveKey.Content = present ? "키 교체" : "키 저장";
        KeyHint.Text = environment
            ? $"환경 변수 {account.Str("keyRef")}에서 읽습니다. 변수 값을 바꾼 경우 허브를 다시 시작하세요."
            : present ? "키를 교체하면 다음 호출부터 새 키를 사용합니다." : "저장된 키가 없습니다.";
    }

    private void ConvertKeyClick(object sender, RoutedEventArgs e)
    {
        SecretKey.Clear();
        converting = !converting;
        ShowIf(PrivatePanel, converting);
        ConvertKey.Content = converting ? "전환 취소" : "직접 저장으로 전환";
        SaveKey.Content = "저장하고 전환";
        Notify(converting ? "기존 환경 변수 값은 가져오지 않습니다. 새 키를 직접 입력하세요." : "");
        if (converting) SecretKey.Focus();
    }

    // The write-only field never enters the account model or the session snapshot.
    private async Task WriteKeyAsync(string operation, Dictionary<string, object?> fields)
    {
        try
        {
            if (operation != "delete")
            {
                fields["key"] = SecretKey.Password.Trim();
                if (!Regex.IsMatch((string)fields["key"]!, "^[!-~]{1,8192}$"))
                    throw new UserErrorException("공백 없이 영문, 숫자, 기호로 된 API 키를 입력하세요. 최대 8,192자입니다.");
            }
            SecretKey.Clear();
            await SaveAsync("/api/private-key/" + operation, fields);
        }
        finally
        {
            fields.Remove("key");
            if (!token.IsCancellationRequested) SecretKey.Clear();
        }
    }

    private async void SaveKeyClick(object sender, RoutedEventArgs e) => await ChangeKeyAsync(false);
    private async void DeleteKeyClick(object sender, RoutedEventArgs e) => await ChangeKeyAsync(true);

    private async Task ChangeKeyAsync(bool remove)
    {
        var question = converting ? "직접 저장으로 전환하시겠어요?" : remove ? "저장된 키를 삭제하시겠어요?"
            : account.Flag("hasPrivateKey") ? "새 키로 교체하시겠어요?" : "새 키를 저장하시겠어요?";
        var detail = converting ? "입력한 키를 이 허브에 저장합니다. 기존 환경 변수와 호출 순서는 유지됩니다."
            : remove ? "이 허브에서 키만 지웁니다. 계정과 호출 순서는 유지되며 공급자의 키는 폐기되지 않습니다."
            : "새 키를 이 허브에 저장합니다. 저장한 키는 화면에서 다시 볼 수 없습니다.";
        if (!Confirm(question, detail))
        {
            SecretKey.Clear();
            return;
        }
        await RunAsync(async () =>
        {
            var operation = converting ? "convert" : remove ? "delete" : "replace";
            await WriteKeyAsync(operation, new()
            {
                ["id"] = id, ["confirm"] = true, ["expectedRevision"] = keyRevision, ["expectedRegistration"] = registration
            });
            DisplayKey();
            Notify(operation switch
            {
                "convert" => "직접 저장으로 전환했습니다. 기존 환경 변수는 유지됩니다.",
                "delete" => "저장된 키를 삭제했습니다.",
                _ => "새 키를 저장했습니다."
            });
        });
    }
}
