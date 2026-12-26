using Microsoft.Windows.AppNotifications;

namespace Dsh.NativeSink;

/// <summary>
/// 主路径：Windows App SDK 的 AppNotificationManager（Microsoft.Windows.AppNotifications）。
/// </summary>
internal static class AppSdkNotifier
{
    public static uint Show(NotificationRequest request, bool silent)
    {
        // 关键顺序：AUMID 必须在第一次触碰 AppNotificationManager.Default 之前设置。
        // 否则运行时会把 AUMID 固化成"由 exe 路径派生"的默认值，宿主注册表里我们自己的
        // AppUserModelId 键（DisplayName/IconUri）就完全不生效，History 查询也查不到。
        AumidRegistrar.TrySetProcessAumid(request.Aumid);
        Diag.Mark("aumid-set");

        WinAppRuntimeBootstrap.EnsureOrThrow();
        Diag.Mark("bootstrap");

        if (!AppNotificationManager.IsSupported())
        {
            throw new SinkException(
                ErrorCodes.NotSupported,
                "AppNotificationManager.IsSupported() == false：当前系统/运行时组合不支持 App SDK 通知（需要 Windows 10 1809+ 与 Windows App Runtime）");
        }

        var manager = AppNotificationManager.Default;
        Diag.Mark("manager");

        RegisterWithDisplayName(manager, request);
        Diag.Mark("register");

        var setting = ReadSetting(manager);
        if (setting is AppNotificationSetting.DisabledForApplication
            or AppNotificationSetting.DisabledForUser
            or AppNotificationSetting.DisabledByGroupPolicy)
        {
            throw new SinkException(
                ErrorCodes.NotificationsDisabled,
                $"通知被系统关闭：AppNotificationManager.Setting == {setting}（请在 设置 > 系统 > 通知 中允许本应用）");
        }

        var payload = ToastXml.Build(request, silent);

        AppNotification notification;
        try
        {
            notification = new AppNotification(payload);
        }
        catch (Exception ex)
        {
            throw new SinkException(ErrorCodes.ShowFailed, "toast payload 被判定为非法: " + Describe(ex), ex);
        }

        if (silent) notification.SuppressDisplay = true;
        if (request.Tag is not null)
        {
            notification.Tag = request.Tag;
        }

        if (request.Group is not null)
        {
            notification.Group = request.Group;
        }

        if (request.Urgency == ToastUrgency.High)
        {
            try
            {
                notification.Priority = AppNotificationPriority.High;
            }
            catch (Exception ex)
            {
                JsonOut.WriteWarn("设置 Priority=High 失败（继续以默认优先级发送）: " + Describe(ex));
            }
        }

        try
        {
            manager.Show(notification);
        }
        catch (Exception ex)
        {
            throw new SinkException(ErrorCodes.ShowFailed, "AppNotificationManager.Show() 失败: " + Describe(ex), ex);
        }

        Diag.Mark("show");
        return notification.Id;
    }

    private static void RegisterWithDisplayName(AppNotificationManager manager, NotificationRequest request)
    {
        // Windows App SDK 1.8 新增 Register(displayName, iconUri) 重载：未打包应用用它
        // 指定通知里显示的应用名与图标。失败时退回无参 Register()，不至于整个链路失败。
        if (File.Exists(request.IconPath))
        {
            try
            {
                manager.Register(request.AppName, new Uri(request.IconPath));
                return;
            }
            catch (Exception ex)
            {
                JsonOut.WriteWarn("Register(displayName, iconUri) 失败，退回 Register(): " + Describe(ex));
            }
        }

        try
        {
            manager.Register();
        }
        catch (Exception ex)
        {
            throw new SinkException(ErrorCodes.RegisterFailed, "AppNotificationManager.Register() 失败: " + Describe(ex), ex);
        }
    }

    private static AppNotificationSetting? ReadSetting(AppNotificationManager manager)
    {
        try
        {
            return manager.Setting;
        }
        catch (Exception ex)
        {
            JsonOut.WriteWarn("读取 AppNotificationManager.Setting 失败: " + Describe(ex));
            return null;
        }
    }

    internal static string Describe(Exception ex)
        => $"{ex.GetType().Name}: {ex.Message} (0x{ex.HResult:X8})";
}
