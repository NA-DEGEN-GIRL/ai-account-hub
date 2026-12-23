using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Threading;

namespace AccountHub.Desktop;

public partial class App : Application
{
    private Mutex? instance;
    private EventWaitHandle? activate;
    private RegisteredWaitHandle? wait;

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int processId);

    private static void AllowExistingWindowToActivate()
    {
        using var self = Process.GetCurrentProcess();
        foreach (var process in Process.GetProcessesByName(self.ProcessName))
        {
            using (process)
            {
                try
                {
                    if (process.Id != self.Id && process.SessionId == self.SessionId &&
                        string.Equals(process.MainModule?.FileName, Environment.ProcessPath, StringComparison.OrdinalIgnoreCase))
                        AllowSetForegroundWindow(process.Id);
                }
                catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception)
                { /* The existing window may have closed during startup. */ }
            }
        }
    }

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        const string key = @"Local\AIAccountHub.Desktop.v1";
        activate = new EventWaitHandle(false, EventResetMode.AutoReset, key + ".activate");
        instance = new Mutex(true, key, out bool first);
        if (!first)
        {
            AllowExistingWindowToActivate();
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
