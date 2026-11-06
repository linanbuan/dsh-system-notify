using Microsoft.Win32;

namespace Dsh.NativeSink;

/// <summary>
/// 未打包(unpackaged)应用的 AUMID 注册。
///
/// 只写 HKCU\Software\Classes\AppUserModelId\&lt;AUMID&gt;，普通用户权限即可；
/// 不写系统级注册表、不安装 MSIX、不需要 UAC。注册后任务栏/通知中心显示的是
/// 我们自己的 DisplayName + IconUri，而不是 PowerShell/dotnet。
/// </summary>
internal static class AumidRegistrar
{
    private const string KeyRoot = @"Software\Classes\AppUserModelId\";

    public static void Register(string aumid, string displayName, string iconPath)
    {
        NotificationRequest.ValidateAumid(aumid);

        try
        {
            using var key = Registry.CurrentUser.CreateSubKey(KeyRoot + aumid, writable: true)
                ?? throw new SinkException(ErrorCodes.RegisterFailed, "无法创建 HKCU 注册表键：" + KeyRoot + aumid);

            EnsureStringValue(key, "DisplayName", displayName);
            EnsureStringValue(key, "IconUri", iconPath);
        }
        catch (SinkException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw new SinkException(
                ErrorCodes.RegisterFailed,
                $"写入 HKCU\\{KeyRoot}{aumid} 失败: {ex.GetType().Name}: {ex.Message}",
                ex);
        }
    }

    /// <summary>把当前进程的 AUMID 设为指定值，必须在 AppNotificationManager.Register() 之前调用。</summary>
    public static bool TrySetProcessAumid(string aumid)
    {
        var hr = NativeMethods.SetCurrentProcessExplicitAppUserModelID(aumid);
        if (hr != 0)
        {
            JsonOut.WriteWarn($"SetCurrentProcessExplicitAppUserModelID 失败 hr=0x{hr:X8}");
            return false;
        }

        return true;
    }

    public static string? GetProcessAumid()
    {
        var hr = NativeMethods.GetCurrentProcessExplicitAppUserModelID(out var ptr);
        if (hr != 0 || ptr == IntPtr.Zero)
        {
            return null;
        }

        try
        {
            return System.Runtime.InteropServices.Marshal.PtrToStringUni(ptr);
        }
        finally
        {
            System.Runtime.InteropServices.Marshal.FreeCoTaskMem(ptr);
        }
    }

    public static AumidRegistration ReadRegistration(string aumid)
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(KeyRoot + aumid, writable: false);
            if (key is null)
            {
                return new AumidRegistration(false, null, null);
            }

            return new AumidRegistration(
                true,
                key.GetValue("DisplayName") as string,
                key.GetValue("IconUri") as string);
        }
        catch (Exception ex)
        {
            JsonOut.WriteWarn("读取 AUMID 注册信息失败: " + ex.Message);
            return new AumidRegistration(false, null, null);
        }
    }

    private static void EnsureStringValue(RegistryKey key, string name, string value)
    {
        var existing = key.GetValue(name) as string;
        if (string.Equals(existing, value, StringComparison.Ordinal))
        {
            return;
        }

        key.SetValue(name, value, RegistryValueKind.String);
    }
}

internal sealed record AumidRegistration(bool KeyExists, string? DisplayName, string? IconUri);
