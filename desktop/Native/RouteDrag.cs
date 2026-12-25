using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace AccountHub.Desktop;

internal sealed partial class RoutePanel
{
    private readonly DispatcherTimer edgeScroll = new() { Interval = TimeSpan.FromMilliseconds(32) };
    private Border? handle;
    private Border? marker;
    private int destination;

    // Keep the drag inside this control. No account information is placed on the
    // clipboard or exposed to other applications through a drag-and-drop object.
    private void DragStart(object sender, MouseButtonEventArgs e)
    {
        if (sender is not Border { DataContext: RouteAccount { Draggable: true } row } source) return;
        CancelDrag();
        source.Focus();
        if (!source.CaptureMouse()) return;
        handle = source;
        destination = row.Rank - 1;
        edgeScroll.Tick += UpdateScroll;
        e.Handled = true;
    }

    private void DragMove(object sender, MouseEventArgs e)
    {
        if (handle == null) return;
        if (e.LeftButton != MouseButtonState.Pressed) { CancelDrag(); return; }
        UpdateDropPosition();
        var y = e.GetPosition(Viewport).Y;
        edgeScroll.IsEnabled = y < 32 || y > Viewport.ActualHeight - 32;
    }

    private void UpdateScroll(object? sender, EventArgs e)
    {
        double y = Mouse.GetPosition(Viewport).Y;
        double delta = y < 32 ? -14 : y > Viewport.ActualHeight - 32 ? 14 : 0;
        if (delta == 0 || (delta < 0 ? Viewport.VerticalOffset <= 0 : Viewport.VerticalOffset >= Viewport.ScrollableHeight))
        {
            edgeScroll.Stop();
            return;
        }
        Viewport.ScrollToVerticalOffset(Viewport.VerticalOffset + delta);
        UpdateDropPosition();
    }

    private void UpdateDropPosition()
    {
        if (handle?.DataContext is not RouteAccount row) return;
        int from = row.Rank - 1;
        int target = from;
        double y = Mouse.GetPosition(Included).Y;
        for (int i = 0; i < Included.Items.Count; i++)
        {
            if (Included.ItemContainerGenerator.ContainerFromIndex(i) is not ContentPresenter item) continue;
            double center = item.TranslatePoint(new Point(0, item.ActualHeight / 2), Included).Y;
            if (i < from && y <= center) { target = i; break; }
            if (i > from && y >= center) target = i;
        }
        if (target == destination) return;
        destination = target;
        ClearMarker();
        if (target != from && Part(Included, target, "Line") is Border line)
        {
            marker = line;
            line.BorderBrush = Brushes.Teal;
            line.BorderThickness = target < from ? new Thickness(0, 2, 0, 0) : new Thickness(0, 0, 0, 2);
        }
    }

    private void ClearMarker()
    {
        marker?.ClearValue(Border.BorderThicknessProperty);
        marker?.ClearValue(Border.BorderBrushProperty);
        marker = null;
    }

    private void DragEnd(object sender, MouseButtonEventArgs e)
    {
        if (handle?.DataContext is not RouteAccount row) return;
        UpdateDropPosition();
        CancelDrag();
        Move(row, destination);
        e.Handled = true;
    }

    private void DragKey(object sender, KeyEventArgs e)
    {
        if (handle != null && e.Key == Key.Escape)
        {
            CancelDrag();
            e.Handled = true;
        }
    }

    private void DragCancelled(object sender, MouseEventArgs e) => CancelDrag();

    private void CancelDrag()
    {
        if (handle == null) return;
        var previous = handle;
        handle = null;
        edgeScroll.Stop();
        edgeScroll.Tick -= UpdateScroll;
        ClearMarker();
        if (previous.IsMouseCaptured) previous.ReleaseMouseCapture();
    }
}
