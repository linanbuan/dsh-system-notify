using System.Drawing.Drawing2D;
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
    private const TextFormatFlags TextFlags = TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding;
    private const TextFormatFlags BodyFlags = TextFlags | TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl;
    private const TextFormatFlags Single = TextFlags | TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter;
    private bool hoverClose;
    private int measuredWidth, measuredDpi, measuredHeight;
    private Rectangle CloseBounds => new(Width - Px(36), Px(9), Px(26), Px(26));

    private TopmostCard(NotificationRequest request)
    {
        this.request = request;
        monitor = Screen.FromHandle(GetForegroundWindow());
        urgent = request.Urgency == ToastUrgency.High;
        expires = Environment.TickCount64 + (urgent ? 14000 : 8000);
        Text = "DSH · " + request.AppName;
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Location = monitor.WorkingArea.Location;
        BackColor = Color.White;
        ForeColor = Color.Black;
        ResizeRedraw = true;
        MouseMove += (_, e) => SetCloseHover(CloseBounds.Contains(e.Location));
        MouseLeave += (_, _) => SetCloseHover(false);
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

    private void SetCloseHover(bool value)
    {
        if (hoverClose == value) return;
        hoverClose = value;
        Invalidate(CloseBounds);
    }

    private Font CardFont(float size, FontStyle style = FontStyle.Regular) =>
        new("Microsoft YaHei UI", size * DeviceDpi / 96f, style, GraphicsUnit.Pixel);

    private int BodyWidth(int width) => Math.Max(1, width - Px(54) - Px(16));

    private int CardHeight(int width)
    {
        if (measuredWidth == width && measuredDpi == DeviceDpi) return measuredHeight;
        measuredDpi = DeviceDpi;
        measuredWidth = width;
        if (string.IsNullOrWhiteSpace(request.Body)) return measuredHeight = Px(56);
        using var font = CardFont(13);
        using var g = CreateGraphics();
        var size = TextRenderer.MeasureText(g, request.Body, font, Size.Empty, Single);
        int lines = size.Width > BodyWidth(width) || request.Body.Contains('\n') ? 2 : 1;
        return measuredHeight = Px(39) + lines * Math.Max(Px(20), size.Height) + Px(14);
    }

    private bool PositionCard(bool show = true)
    {
        var area = monitor.WorkingArea;
        int margin = Px(14), gap = Px(9);
        int width = Math.Min(Px(350), area.Width - 2 * margin);
        // Separate processes own the slots. Equal pitch keeps mixed card heights from colliding.
        int pitch = Math.Min(Px(98), (area.Height - 2 * (gap + margin)) / 3);
        int height = Math.Min(CardHeight(width), pitch);
        int y = area.Bottom - margin - height - request.Slot * (pitch + gap);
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
                int border = ColorTranslator.ToWin32(Color.FromArgb(223, 224, 227));
                DwmSetWindowAttribute(card.Handle, 34, ref border, sizeof(int));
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

    private void DrawSymbol(Graphics g)
    {
        var state = g.Save();
        g.ScaleTransform(DeviceDpi / 96f, DeviceDpi / 96f);
        g.TranslateTransform(30, string.IsNullOrWhiteSpace(request.Body) ? 28 : 30);
        using var surface = new SolidBrush(Color.FromArgb(242, 243, 245));
        g.FillEllipse(urgent ? Brushes.Black : surface, -16, -16, 32, 32);
        using var pen = new Pen(urgent ? Color.White : Color.Black, 1.65f)
        {
            StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round
        };
        if (urgent)
        {
            g.DrawLine(pen, 0, -6, 0, 1);
            g.FillEllipse(Brushes.White, -1.2f, 4, 2.4f, 2.4f);
        }
        else
        {
            using var bell = new GraphicsPath();
            bell.AddBezier(-7, 4, -7, 2, -5.4f, 2, -5.4f, -1.8f);
            bell.AddBezier(-5.4f, -1.8f, -5.4f, -9.1f, 5.4f, -9.1f, 5.4f, -1.8f);
            bell.AddBezier(5.4f, -1.8f, 5.4f, 2, 7, 2, 7, 4);
            bell.CloseFigure();
            g.DrawPath(pen, bell);
            g.DrawArc(pen, -2, 3.2f, 4, 4, 40, 100);
        }
        g.Restore(state);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        DrawSymbol(g);
        var close = CloseBounds;
        if (hoverClose) g.FillEllipse(Brushes.WhiteSmoke, close);
        using var pen = new Pen(hoverClose ? ForeColor : Color.DimGray, 1.35f * DeviceDpi / 96)
            { StartCap = LineCap.Round, EndCap = LineCap.Round };
        var cross = Rectangle.Inflate(close, -Px(9), -Px(9));
        g.DrawLine(pen, cross.Left, cross.Top, cross.Right, cross.Bottom);
        g.DrawLine(pen, cross.Left, cross.Bottom, cross.Right, cross.Top);

        int left = Px(54), y = string.IsNullOrWhiteSpace(request.Body) ? Px(16) : Px(11), max = Math.Max(1, close.Left - left - Px(4));
        using var title = CardFont(15, FontStyle.Bold);
        using var app = new Font("Segoe UI", 12f * DeviceDpi / 96f, FontStyle.Regular, GraphicsUnit.Pixel);
        int titleWidth = Math.Min(max, TextRenderer.MeasureText(g, request.Title, title, Size.Empty, Single).Width + Px(2));
        var header = new Rectangle(left, y, titleWidth, Px(24));
        TextRenderer.DrawText(g, request.Title, title, header, ForeColor, Single | TextFormatFlags.EndEllipsis);
        int appWidth = TextRenderer.MeasureText(g, request.AppName, app, Size.Empty, Single).Width + Px(2);
        if (titleWidth + Px(18) + appWidth <= max)
        {
            int divider = header.Right + Px(8);
            g.DrawLine(Pens.Gainsboro, divider, y + Px(7), divider, y + Px(18));
            var label = new Rectangle(divider + Px(9), y + Px(1), appWidth, header.Height);
            TextRenderer.DrawText(g, request.AppName, app, label, Color.FromArgb(88, 90, 94), Single);
        }
        if (string.IsNullOrWhiteSpace(request.Body)) return;
        using var body = CardFont(13);
        var bounds = new Rectangle(left, Px(39), BodyWidth(Width), Math.Max(1, Height - Px(39) - Px(13)));
        TextRenderer.DrawText(g, request.Body, body, bounds, ForeColor, BodyFlags | TextFormatFlags.EndEllipsis);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) timer.Dispose();
        base.Dispose(disposing);
    }
}
