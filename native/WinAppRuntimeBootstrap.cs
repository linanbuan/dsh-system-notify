using Microsoft.Windows.ApplicationModel.DynamicDependency;

namespace Dsh.NativeSink;

/// <summary>
/// Windows App Runtime bootstrap（MddBootstrapInitialize 的托管封装）。
///
/// 未打包(unpackaged)应用引用 Microsoft.WindowsAppSDK 后必须先把 Windows App Runtime
/// 框架包显式加载进进程，否则 AppNotificationManager 之类的激活会失败。
///
/// NuGet 包自带的 module initializer 默认使用 InitializeOptions.OnNoMatch_ShowUI，
/// 在缺少运行时会弹出模态错误对话框并 Exit —— 对无窗口 CLI 助手是灾难。
/// 所以 .csproj 里把 WindowsAppSdkBootstrapInitialize 关掉，在这里用 None 选项自己初始化，
/// 失败时返回结构化错误码而不是弹窗。
/// </summary>
internal static class WinAppRuntimeBootstrap
{
    // 与 NuGet 包 Microsoft.WindowsAppSDK 1.8.250907003 对齐（升级包时必须同步）：
    //   Release.MajorMinor            = 0x00010008  (1.8)
    //   Runtime.Version.DotQuadString = 8000.616.304.0
    // 值来源：包内 include/WindowsAppSDK-VersionInfo.cs
    private const uint RequiredMajorMinor = 0x00010008;
    private const ushort RequiredRuntimeMajor = 8000;
    private const ushort RequiredRuntimeMinor = 616;
    private const ushort RequiredRuntimeBuild = 304;
    private const ushort RequiredRuntimeRevision = 0;
    private const string RequiredRuntimeText = "1.8 (8000.616.304.0)";

    private static BootstrapState? _state;

    public static bool IsInitialized => _state is { Ok: true };

    public static BootstrapState Ensure()
    {
        if (_state is not null)
        {
            return _state;
        }

        var minVersion = new PackageVersion(
            RequiredRuntimeMajor,
            RequiredRuntimeMinor,
            RequiredRuntimeBuild,
            RequiredRuntimeRevision);

        var ok = Bootstrap.TryInitialize(
            RequiredMajorMinor,
            string.Empty,
            minVersion,
            Bootstrap.InitializeOptions.None,
            out var hr);

        if (ok)
        {
            _state = new BootstrapState(true, 0, null);
            return _state;
        }

        var hint = hr switch
        {
            unchecked((int)0x80073D54) => "未安装 Windows App Runtime 1.8 框架包",
            unchecked((int)0x80073CF3) => "Windows App Runtime 包依赖解析失败（可能需要重启或重装 WindowsAppRuntime）",
            unchecked((int)0x80040154) => "COM/WinRT 激活失败",
            _ => "MddBootstrapInitialize 失败",
        };

        _state = new BootstrapState(false, hr, $"{hint}；hr=0x{hr:X8}；需要 Windows App Runtime {RequiredRuntimeText} 或更高版本");
        return _state;
    }

    public static void EnsureOrThrow()
    {
        var state = Ensure();
        if (!state.Ok)
        {
            throw new SinkException(
                ErrorCodes.BootstrapFailed,
                state.Message + "（可用 native/build.ps1 -Check 或 --selftest 复查）");
        }
    }

    public static void Shutdown()
    {
        try
        {
            Bootstrap.Shutdown();
        }
        catch
        {
            // 进程即将退出，Shutdown 失败无需处理。
        }
    }
}

internal sealed record BootstrapState(bool Ok, int HResult, string? Message);
