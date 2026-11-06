using System.Text.Json;
using Microsoft.Windows.AppNotifications;

namespace Dsh.NativeSink;

/// <summary>
/// 证据/自检模式：读取 AppNotificationManager.GetAllAsync()（= 通知中心里属于本应用的通知）。
/// 输出同样是一行 JSON，用于自动化取证。
/// </summary>
internal static class NotificationHistory
{
    public static async Task<int> DumpAppSdkAsync(NotificationRequest? context, int limit, long startedMs)
    {
        var appName = context?.AppName ?? NotificationRequest.DefaultAppName;
        var aumid = context?.Aumid ?? NotificationRequest.DefaultAumid;
        var iconPath = context?.IconPath ?? Path.Combine(AppContext.BaseDirectory, "assets", "dsh-notification.png");

        AumidRegistrar.TrySetProcessAumid(aumid);
        WinAppRuntimeBootstrap.EnsureOrThrow();

        var manager = AppNotificationManager.Default;
        try
        {
            manager.Register(appName, new Uri(iconPath));
        }
        catch (Exception ex)
        {
            JsonOut.WriteWarn("history 模式 Register(displayName, iconUri) 失败，退回 Register(): " + AppSdkNotifier.Describe(ex));
            manager.Register();
        }

        IList<AppNotification> all;
        try
        {
            all = await manager.GetAllAsync();
        }
        catch (Exception ex)
        {
            throw new SinkException(ErrorCodes.HistoryFailed, "GetAllAsync() 失败: " + AppSdkNotifier.Describe(ex), ex);
        }

        JsonOut.Write(writer =>
        {
            writer.WriteStartObject();
            writer.WriteBoolean("ok", true);
            writer.WriteString("source", "AppNotificationManager.GetAllAsync");
            writer.WriteString("aumid", aumid);
            writer.WriteString("appName", appName);
            writer.WriteNumber("count", all.Count);
            writer.WriteNumber("elapsedMs", startedMs);
            writer.WriteStartArray("notifications");

            foreach (var notification in all.Take(Math.Max(limit, 0)))
            {
                writer.WriteStartObject();
                writer.WriteNumber("id", notification.Id);
                writer.WriteString("tag", notification.Tag);
                writer.WriteString("group", notification.Group);
                writer.WriteString("expiration", notification.Expiration.ToString("O"));
                writer.WriteString("createdAt", ReadCreationTime(notification.Payload));
                writer.WriteString("payload", notification.Payload);
                writer.WriteEndObject();
            }

            writer.WriteEndArray();
            writer.WriteEndObject();
        });

        return 0;
    }

    private static string? ReadCreationTime(string? payload)
    {
        if (string.IsNullOrEmpty(payload))
        {
            return null;
        }

        try
        {
            var document = System.Xml.Linq.XDocument.Parse(payload);
            return document.Root?.Attribute("creationTime")?.Value;
        }
        catch
        {
            return null;
        }
    }

    public static int DumpLegacy(NotificationRequest? context, int limit, long startedMs)
    {
        var aumid = context?.Aumid ?? NotificationRequest.DefaultAumid;

        List<Windows.UI.Notifications.ToastNotification> entries;
        try
        {
            var history = Windows.UI.Notifications.ToastNotificationManager.History.GetHistory(aumid);
            entries = history is null
                ? []
                : history.Cast<Windows.UI.Notifications.ToastNotification>().ToList();
        }
        catch (Exception ex)
        {
            throw new SinkException(ErrorCodes.HistoryFailed, "旧版 ToastNotificationManager.History.GetHistory 失败: " + AppSdkNotifier.Describe(ex), ex);
        }

        JsonOut.Write(writer =>
        {
            writer.WriteStartObject();
            writer.WriteBoolean("ok", true);
            writer.WriteString("source", "ToastNotificationManager.History.GetHistory");
            writer.WriteString("aumid", aumid);
            writer.WriteNumber("count", entries.Count);
            writer.WriteNumber("elapsedMs", startedMs);
            writer.WriteStartArray("notifications");

            foreach (var entry in entries.Take(Math.Max(limit, 0)))
            {
                writer.WriteStartObject();
                writer.WriteString("tag", entry.Tag);
                writer.WriteString("group", entry.Group);
                writer.WriteString("payload", entry.Content?.GetXml());
                writer.WriteEndObject();
            }

            writer.WriteEndArray();
            writer.WriteEndObject();
        });

        return 0;
    }
}
