using System.Diagnostics;
using System.Text;
using Microsoft.Windows.AppNotifications;

namespace Dsh.NativeSink;

internal static class Program
{
    private static readonly Stopwatch Clock = Stopwatch.StartNew();
    private static DateTime? _processStart;

    [STAThread]
    private static async Task<int> Main(string[] args)
    {
        JsonOut.ConfigureConsole();
        try
        {
            _processStart = Process.GetCurrentProcess().StartTime;
        }
        catch
        {
            _processStart = null;
        }

        try
        {
            return await RunAsync(args).ConfigureAwait(false);
        }
        catch (SinkException ex)
        {
            JsonOut.WriteText($"error: {ex.Code}: {ex.Message}");
            return JsonOut.WriteError(ex.Code, ex.Message, ElapsedMs());
        }
        catch (Exception ex)
        {
            JsonOut.WriteText("error: " + ex);
            return JsonOut.WriteError(ErrorCodes.Internal, AppSdkNotifier.Describe(ex), ElapsedMs());
        }
        finally
        {
            // 不调用 Bootstrap.Shutdown()：进程马上就要退出，Shutdown 会多花 ~100ms 做动态依赖解绑。
            // 需要长驻的 --listen 场景由调用方自行管理生命周期。
        }
    }

    private static async Task<int> RunAsync(string[] args)
    {
        var tokens = args.ToList();
        var noFallback = tokens.RemoveAll(t => t.Equals("--no-fallback", StringComparison.OrdinalIgnoreCase)) > 0;

        var mode = tokens.Count > 0 ? tokens[0].ToLowerInvariant() : string.Empty;
        switch (mode)
        {
            case "--help":
            case "-h":
            case "/?":
            case "help":
                PrintUsage();
                return 0;

            case "--history":
                return await NotificationHistory.DumpAppSdkAsync(
                    BuildContext(tokens), LimitOption(tokens), ElapsedMs()).ConfigureAwait(false);

            case "--history-legacy":
                return NotificationHistory.DumpLegacy(BuildContext(tokens), LimitOption(tokens), ElapsedMs());

            case "--selftest":
            case "--self-test":
                return await SelfTestAsync(BuildContext(tokens)).ConfigureAwait(false);

            default:
                return Send(tokens, noFallback);
        }
    }

    private static int Send(List<string> tokens, bool noFallback)
    {
        var json = ReadRequestText(tokens);
        var request = NotificationRequest.Parse(json);

        if (request.Topmost)
        {
            using var card = TopmostCard.TryShow(request);
            if (card is not null)
            {
                // 确认窗口已出现即可放行下一条。通知中心写入独立完成，失败也不重复弹出。
                JsonOut.WriteOk(0, request.Aumid, ElapsedMs(), "topmost");
                var history = Task.Run(() =>
                {
                    try { Deliver(request, noFallback, silent: true); }
                    catch (Exception ex) { JsonOut.WriteWarn("通知中心写入失败: " + ex.GetType().Name); }
                });
                Application.Run();
                history.Wait(TimeSpan.FromSeconds(1));
                return 0;
            }
        }
        var sent = Deliver(request, noFallback, silent: false);
        return JsonOut.WriteOk(sent.Id, request.Aumid, ElapsedMs(), sent.Via);
    }

    private static (uint Id, string Via) Deliver(NotificationRequest request, bool noFallback, bool silent)
    {
        // 未打包应用的 AUMID 注册（HKCU，普通用户权限）。两条路径都依赖它。
        AumidRegistrar.Register(request.Aumid, request.AppName, request.IconPath);

        uint notificationId;
        string via;

        try
        {
            notificationId = AppSdkNotifier.Show(request, silent);
            via = "winappsdk";
        }
        catch (SinkException ex)
        {
            if (noFallback)
            {
                throw;
            }

            JsonOut.WriteWarn($"Windows App SDK 路径失败（{ex.Code}）：{ex.Message}");
            JsonOut.WriteWarn("按设计降级到旧版 UWP ToastNotificationManager（按钮/urgency/应用图标等特性可能不完全生效）");

            try
            {
                notificationId = LegacyToaster.Show(request, silent);
                via = "legacy";
                JsonOut.WriteWarn("本次通知实际由旧版 ToastNotificationManager 发送");
            }
            catch (SinkException legacyEx)
            {
                throw new SinkException(
                    ErrorCodes.LegacyFallbackFailed,
                    $"Windows App SDK 路径失败（{ex.Code}: {ex.Message}）；降级路径也失败（{legacyEx.Code}: {legacyEx.Message}）",
                    legacyEx);
            }
        }

        return (notificationId, via);
    }

    private static async Task<int> SelfTestAsync(NotificationRequest? context)
    {
        var aumid = context?.Aumid ?? NotificationRequest.DefaultAumid;
        var appName = context?.AppName ?? NotificationRequest.DefaultAppName;
        var iconPath = context?.IconPath ?? Path.Combine(AppContext.BaseDirectory, "assets", "dsh-notification.png");

        var bootstrap = WinAppRuntimeBootstrap.Ensure();
        bool? supported = null;
        string? setting = null;
        int? historyCount = null;
        string? error = null;

        if (bootstrap.Ok)
        {
            try
            {
                supported = AppNotificationManager.IsSupported();
                AumidRegistrar.TrySetProcessAumid(aumid);
                var manager = AppNotificationManager.Default;
                try
                {
                    manager.Register(appName, new Uri(iconPath));
                }
                catch
                {
                    manager.Register();
                }

                setting = manager.Setting.ToString();

                try
                {
                    var all = await manager.GetAllAsync();
                    historyCount = all.Count;
                }
                catch (Exception ex)
                {
                    JsonOut.WriteWarn("GetAllAsync 失败: " + AppSdkNotifier.Describe(ex));
                }
            }
            catch (Exception ex)
            {
                error = AppSdkNotifier.Describe(ex);
            }
        }

        var registration = AumidRegistrar.ReadRegistration(aumid);

        JsonOut.Write(writer =>
        {
            writer.WriteStartObject();
            writer.WriteBoolean("ok", true);
            writer.WriteNumber("elapsedMs", ElapsedMs());
            writer.WriteStartObject("selftest");
            writer.WriteString("exePath", Environment.ProcessPath);
            writer.WriteString("exeDir", AppContext.BaseDirectory);
            writer.WriteString("osVersion", Environment.OSVersion.VersionString);
            writer.WriteString("osArchitecture", System.Runtime.InteropServices.RuntimeInformation.OSArchitecture.ToString());
            writer.WriteString("clrVersion", Environment.Version.ToString());
            writer.WriteString("processAumid", AumidRegistrar.GetProcessAumid());
            writer.WriteString("targetAumid", aumid);
            writer.WriteString("appName", appName);
            writer.WriteBoolean("iconExists", File.Exists(iconPath));
            writer.WriteString("iconPath", iconPath);

            writer.WriteStartObject("aumidRegistration");
            writer.WriteBoolean("keyExists", registration.KeyExists);
            writer.WriteString("displayName", registration.DisplayName);
            writer.WriteString("iconUri", registration.IconUri);
            writer.WriteEndObject();

            writer.WriteStartObject("windowsAppSdk");
            writer.WriteBoolean("bootstrapOk", bootstrap.Ok);
            writer.WriteString("bootstrapHResult", "0x" + bootstrap.HResult.ToString("X8"));
            writer.WriteString("bootstrapMessage", bootstrap.Message);
            if (supported is not null)
            {
                writer.WriteBoolean("isSupported", supported.Value);
            }

            writer.WriteString("notificationSetting", setting);
            if (historyCount is not null)
            {
                writer.WriteNumber("historyCount", historyCount.Value);
            }

            writer.WriteString("error", error);
            writer.WriteEndObject();

            writer.WriteEndObject();
            writer.WriteEndObject();
        });

        return 0;
    }

    /// <summary>请求来源：argv[1] 文件路径、argv[1] 内联 JSON，或 stdin。</summary>
    private static string ReadRequestText(List<string> tokens)
    {
        if (tokens.Count > 0)
        {
            var first = tokens[0];
            if (first.TrimStart().StartsWith('{'))
            {
                return first;
            }

            if (!File.Exists(first))
            {
                throw new SinkException(ErrorCodes.InputReadFailed, "请求文件不存在：" + first);
            }

            try
            {
                return File.ReadAllText(first, Encoding.UTF8);
            }
            catch (Exception ex)
            {
                throw new SinkException(ErrorCodes.InputReadFailed, "读取请求文件失败: " + ex.Message, ex);
            }
        }

        if (Console.IsInputRedirected)
        {
            try
            {
                using var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
                var text = reader.ReadToEnd();
                if (string.IsNullOrWhiteSpace(text))
                {
                    throw new SinkException(ErrorCodes.InvalidInput, "stdin 为空（期望一个 JSON 请求对象）");
                }

                return text;
            }
            catch (SinkException)
            {
                throw;
            }
            catch (Exception ex)
            {
                throw new SinkException(ErrorCodes.InputReadFailed, "读取 stdin 失败: " + ex.Message, ex);
            }
        }

        throw new SinkException(
            ErrorCodes.Usage,
            "缺少请求：把 JSON 文件路径或内联 JSON 作为 argv[1]，或通过 stdin 传入；--help 查看用法");
    }

    private static NotificationRequest? BuildContext(List<string> tokens)
    {
        var aumid = OptionValue(tokens, "--aumid");
        var appName = OptionValue(tokens, "--app-name");
        var icon = OptionValue(tokens, "--icon");
        if (aumid is null && appName is null && icon is null)
        {
            return null;
        }

        try
        {
            NotificationRequest.ValidateAumid(aumid ?? NotificationRequest.DefaultAumid);
        }
        catch (SinkException ex)
        {
            throw new SinkException(ErrorCodes.InvalidInput, "--aumid 非法: " + ex.Message, ex);
        }

        return NotificationRequest.CreateContext(
            aumid ?? NotificationRequest.DefaultAumid,
            appName ?? NotificationRequest.DefaultAppName,
            icon ?? string.Empty);
    }

    private static int LimitOption(List<string> tokens)
    {
        var raw = OptionValue(tokens, "--limit");
        if (raw is null)
        {
            return 200;
        }

        return int.TryParse(raw, out var value) && value > 0 ? value : 200;
    }

    private static string? OptionValue(List<string> tokens, string name)
    {
        for (var i = 0; i < tokens.Count - 1; i++)
        {
            if (tokens[i].Equals(name, StringComparison.OrdinalIgnoreCase))
            {
                return tokens[i + 1];
            }
        }

        return null;
    }

    private static long ElapsedMs()
    {
        if (_processStart is { } start)
        {
            var total = (long)(DateTime.Now - start).TotalMilliseconds;
            if (total is >= 0 and < 120_000)
            {
                return total;
            }
        }

        return Clock.ElapsedMilliseconds;
    }

    private static void PrintUsage()
    {
        Console.Error.WriteLine("""
            DshNotificationSink - DSH 系统弹窗的 Windows App SDK 原生发送端

            用法：
              DshNotificationSink.exe <request.json>          从 JSON 文件读请求并弹通知
              DshNotificationSink.exe '{"title":"..."}'       从 argv[1] 内联 JSON 读请求
              Get-Content req.json | DshNotificationSink.exe  从 stdin 读请求
              DshNotificationSink.exe --history [--limit N] [--aumid X] [--app-name N] [--icon PATH]
                                                              读取通知中心里本应用的通知（证据/自检）
              DshNotificationSink.exe --history-legacy [...]  读取旧版 ToastNotificationManager 历史
              DshNotificationSink.exe --selftest              环境自检（不弹通知）
              DshNotificationSink.exe --help

            选项：
              --no-fallback      禁用旧版 ToastNotificationManager 降级路径

            请求字段（大小写不敏感，未知字段忽略）：
              id, appName, appIconPath, aumid, title, body, tag, group,
              scenario(default|reminder|alarm|incomingCall|urgent),
              urgency(low|normal|high), attribution, launchArgs,
              actions:[{ id, text, arguments, activationType(foreground|background) }]

            输出（stdout 严格单行 JSON）：
              成功 {"ok":true,"aumid":"...","notificationId":123,"elapsedMs":87,"via":"winappsdk"}
              失败 {"ok":false,"code":"SHOW_FAILED","message":"...","elapsedMs":91}
            """);
    }
}
