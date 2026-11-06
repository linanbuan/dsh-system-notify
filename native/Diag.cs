using System.Diagnostics;

namespace Dsh.NativeSink;

/// <summary>
/// 可选分段计时：设置环境变量 DSH_SINK_TRACE=1 时把各阶段耗时写到 stderr，
/// 便于排查启动/注册/发送哪一步拖慢了单次调用。默认完全静默。
/// </summary>
internal static class Diag
{
    private static readonly Stopwatch Clock = Stopwatch.StartNew();
    private static readonly bool Enabled =
        string.Equals(Environment.GetEnvironmentVariable("DSH_SINK_TRACE"), "1", StringComparison.Ordinal);

    public static long Mark(string label)
    {
        var ms = Clock.ElapsedMilliseconds;
        if (Enabled)
        {
            Console.Error.WriteLine($"trace: {label} @{ms}ms");
        }

        return ms;
    }
}
