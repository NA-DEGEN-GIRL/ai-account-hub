using System.Windows;
using System.Windows.Threading;

namespace AccountHub.Desktop;

public partial class App : Application
{
    private Mutex? instance;
    private EventWaitHandle? activate;
    private RegisteredWaitHandle? wait;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        const string key = @"Local\AIAccountHub.Desktop.v1";
        activate = new EventWaitHandle(false, EventResetMode.AutoReset, key + ".activate");
        instance = new Mutex(true, key, out bool first);
        if (!first)
        {
            activate.Set();
            instance.Dispose();
            instance = null;
            Shutdown();
            return;
        }
        try
        {
            var window = new MainWindow();
            MainWindow = window;
            wait = ThreadPool.RegisterWaitForSingleObject(activate,
                (_, _) => Dispatcher.BeginInvoke(window.BringToFront), null, Timeout.Infinite, false);
            window.Show();
        }
        catch
        {
            MessageBox.Show("앱을 열 수 없습니다. 데스크톱 설치를 확인하세요.", "AI Account Hub");
            Shutdown(1);
        }
    }

    protected override void OnExit(ExitEventArgs e)
    {
        wait?.Unregister(null);
        activate?.Dispose();
        instance?.ReleaseMutex();
        instance?.Dispose();
        base.OnExit(e);
    }
}
