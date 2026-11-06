using System.Runtime.InteropServices;

namespace Dsh.NativeSink;

/// <summary>本机 Win32 P/Invoke。全部为普通用户权限即可调用的 API。</summary>
internal static class NativeMethods
{
    /// <summary>把当前进程的 AUMID 显式设置为我们的 ID（未打包应用必需）。</summary>
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern int GetCurrentProcessExplicitAppUserModelID(out IntPtr appId);
}
