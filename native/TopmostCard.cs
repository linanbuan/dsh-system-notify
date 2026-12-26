using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Dsh.NativeSink;

/// <summary>一个助手只管理一张卡片。位置由宿主分配，关闭不改变前台应用。</summary>
internal sealed class TopmostCard : Form
{
    private const int WS_EX_NOACTIVATE = 0x08000000, WS_EX_TOOLWINDOW = 0x80;
    private const int WM_MOUSEACTIVATE = 0x21, MA_NOACTIVATE = 3;
    private const uint SWP_NOACTIVATE = 0x10, SWP_SHOWWINDOW = 0x40;
    private static readonly IntPtr HWND_TOPMOST = new(-1);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

    private readonly NotificationRequest request;
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 400 };
    private readonly long expires;
    private readonly Screen monitor;
    private readonly bool urgent;
    private readonly Color accent;

    private TopmostCard(NotificationRequest request)
    {
        this.request = request;
        monitor = Screen.FromHandle(GetForegroundWindow());
        urgent = request.Urgency == ToastUrgency.High;
        expires = Environment.TickCount64 + (urgent ? 14000 : 8000);
        accent = urgent ? Color.FromArgb(255, 195, 98) : Color.FromArgb(110, 222, 197);
        Text = "DSH · " + request.AppName;
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Location = monitor.WorkingArea.Location;
        BackColor = Color.FromArgb(27, 32, 44);
        DoubleBuffered = true;
        Cursor = Cursors.Hand;
        MouseClick += (_, _) => Close();
        FormClosed += (_, _) => Application.ExitThread();
        timer.Tick += (_, _) =>
        {
            if (Environment.TickCount64 >= expires) Close();
            else PositionCard();
        };
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var style = base.CreateParams;
            style.ExStyle |= WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
            return style;
        }
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == WM_MOUSEACTIVATE)
        {
            message.Result = MA_NOACTIVATE;
            return;
        }
        base.WndProc(ref message);
    }

    private int Px(int value) => (int)Math.Round(value * DeviceDpi / 96.0);

    private bool PositionCard(bool show = true)
    {
        var area = monitor.WorkingArea;
        int margin = Px(14), gap = Px(9);
        int width = Math.Min(Px(366), area.Width - 2 * margin);
        int height = Math.Min(Px(134), (area.Height - 2 * (gap + margin)) / 3);
        int y = area.Bottom - margin - height - request.Slot * (height + gap);
        return SetWindowPos(Handle, HWND_TOPMOST, area.Right - margin - width, y,
            width, height, SWP_NOACTIVATE | (show ? SWP_SHOWWINDOW : 0));
    }

    internal static TopmostCard? TryShow(NotificationRequest request)
    {
        TopmostCard? card = null;
        try
        {
            Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
            card = new TopmostCard(request);
            // 在目标显示器创建句柄，先计算物理尺寸，再让窗口可见。
            _ = card.Handle;
            if (OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000))
            {
                int rounded = 2;
                DwmSetWindowAttribute(card.Handle, 33, ref rounded, sizeof(int));
            }
            card.PositionCard(show: false);
            card.Show();
            if (!card.PositionCard() || !IsWindowVisible(card.Handle)) throw new Win32Exception();
            card.Refresh();
            card.timer.Start();
            return card;
        }
        catch (Exception ex)
        {
            card?.Dispose();
            JsonOut.WriteWarn("置顶卡片不可用，退回系统横幅: " + ex.GetType().Name);
            return null;
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var g = e.Graphics;
        int left = Px(19);
        using var mark = new SolidBrush(accent);
        g.FillRectangle(mark, 0, 0, Px(4), Height);
        using var small = new Font("Microsoft YaHei UI", Px(12), FontStyle.Regular, GraphicsUnit.Pixel);
        using var title = new Font("Microsoft YaHei UI", Px(17), FontStyle.Bold, GraphicsUnit.Pixel);
        using var body = new Font("Microsoft YaHei UI", Px(14), FontStyle.Regular, GraphicsUnit.Pixel);
        const TextFormatFlags flags = TextFormatFlags.NoPrefix | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding;
        var single = flags | TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter;
        TextRenderer.DrawText(g, request.AppName, small, new Rectangle(left, Px(10), Width - Px(62), Px(20)), accent, single);
        TextRenderer.DrawText(g, "×", title, new Rectangle(Width - Px(35), Px(6), Px(26), Px(26)),
            Color.Silver, single | TextFormatFlags.HorizontalCenter);
        TextRenderer.DrawText(g, request.Title, title, new Rectangle(left, Px(34), Width - 2 * left, Px(26)), Color.White, single);
        TextRenderer.DrawText(g, request.Body, body, new Rectangle(left, Px(65), Width - 2 * left, Height - Px(72)),
            Color.FromArgb(213, 222, 235), flags | TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) timer.Dispose();
        base.Dispose(disposing);
    }
}
