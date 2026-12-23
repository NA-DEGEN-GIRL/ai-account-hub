using System.Windows;

namespace AccountHub.Desktop;

public partial class ProfileDialog : Window
{
    internal RemoteProfile? Result { get; private set; }
    internal ProfileDialog(RemoteProfile? current)
    {
        InitializeComponent();
        LabelBox.Text = current?.Label ?? "SSH 서버";
        HostBox.Text = current?.Host ?? "";
        PortBox.Text = (current?.Port ?? 4766).ToString();
        if (current == null) Remove.Visibility = Visibility.Collapsed;
        Loaded += (_, _) => HostBox.Focus();
    }

    private void SaveClick(object sender, RoutedEventArgs e)
    {
        int.TryParse(PortBox.Text.Trim(), out int port);
        Save(new RemoteProfile(LabelBox.Text.Trim(), HostBox.Text.Trim(), port));
    }

    private void RemoveClick(object sender, RoutedEventArgs e)
    {
        if (MessageBox.Show(this, "이 PC에 저장한 SSH 연결 설정을 삭제할까요?\n서버의 계정과 실행 중인 작업은 유지됩니다.",
            "연결 삭제", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes)
            Save(null);
    }

    private void Save(RemoteProfile? profile)
    {
        try
        {
            Settings.Current.Save(profile);
            Result = profile;
            DialogResult = true;
        }
        catch (Exception e)
        {
            Problem.Text = e is UserErrorException ? e.Message : "이 사용자 계정의 설정 폴더에 저장할 수 없습니다.";
            Problem.Visibility = Visibility.Visible;
        }
    }
}
