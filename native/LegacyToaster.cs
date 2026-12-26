using Windows.Data.Xml.Dom;
using Windows.UI.Notifications;

namespace Dsh.NativeSink;

/// <summary>
/// 降级路径：旧版 UWP ToastNotificationManager。
///
/// 仅在 Windows App SDK 路径失败时使用（bootstrap 失败 / IsSupported()==false /
/// Register/Show 抛错 / 通知被系统关闭到无法发送）。降级虽然能弹出通知，
/// 但丢失 WinAppSDK 的 Register(displayName, iconUri) 元数据，且不参与 AppNotificationManager
/// 的 History 查询，因此 notificationId 常常无法回读（返回 0 表示"平台未回传 id"）。
/// </summary>
internal static class LegacyToaster
{
    public static uint Show(NotificationRequest request, bool silent)
    {
        var payload = ToastXml.Build(request, silent);
        var document = new XmlDocument();
        try
        {
            document.LoadXml(payload);
        }
        catch (Exception ex)
        {
            throw new SinkException(ErrorCodes.LegacyFallbackFailed, "降级路径无法解析 toast XML: " + AppSdkNotifier.Describe(ex), ex);
        }

        ToastNotification toast;
        try
        {
            toast = new ToastNotification(document);
        }
        catch (Exception ex)
        {
            throw new SinkException(ErrorCodes.LegacyFallbackFailed, "创建 ToastNotification 失败: " + AppSdkNotifier.Describe(ex), ex);
        }

        if (silent) toast.SuppressPopup = true;
        if (request.Tag is not null)
        {
            toast.Tag = request.Tag;
        }

        if (request.Group is not null)
        {
            toast.Group = request.Group;
        }

        try
        {
            var notifier = ToastNotificationManager.CreateToastNotifier(request.Aumid);
            notifier.Show(toast);
        }
        catch (Exception ex)
        {
            throw new SinkException(
                ErrorCodes.LegacyFallbackFailed,
                $"ToastNotificationManager.CreateToastNotifier(\"{request.Aumid}\").Show() 失败: " + AppSdkNotifier.Describe(ex),
                ex);
        }

        // 旧版 ToastNotification / ToastNotificationHistory 不暴露数字 id（只有 Tag/Group/Content），
        // 因此降级路径固定回传 0 表示"平台未回传 id"。
        return 0;
    }
}
