namespace Dsh.NativeSink;

internal static class ErrorCodes
{
    public const string Usage = "USAGE";
    public const string InvalidInput = "INVALID_INPUT";
    public const string InputReadFailed = "INPUT_READ_FAILED";
    public const string BootstrapFailed = "BOOTSTRAP_FAILED";
    public const string NotSupported = "WINAPPSDK_NOT_SUPPORTED";
    public const string RegisterFailed = "REGISTER_FAILED";
    public const string ShowFailed = "SHOW_FAILED";
    public const string NotificationsDisabled = "NOTIFICATIONS_DISABLED";
    public const string LegacyFallbackFailed = "LEGACY_FALLBACK_FAILED";
    public const string HistoryFailed = "HISTORY_FAILED";
    public const string Internal = "INTERNAL_ERROR";

    public static int ExitCodeFor(string code) => code switch
    {
        Usage or InvalidInput => 2,
        InputReadFailed => 3,
        BootstrapFailed => 4,
        NotSupported => 5,
        RegisterFailed => 6,
        ShowFailed => 7,
        NotificationsDisabled => 8,
        LegacyFallbackFailed => 9,
        HistoryFailed => 10,
        _ => 11,
    };
}

/// <summary>带错误码的失败，用于向调用方输出可诊断的 JSON。</summary>
internal sealed class SinkException : Exception
{
    public SinkException(string code, string message, Exception? inner = null)
        : base(message, inner)
    {
        Code = code;
    }

    public string Code { get; }
}
