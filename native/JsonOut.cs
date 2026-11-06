using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Dsh.NativeSink;

/// <summary>
/// stdout 严格单行 JSON 输出器：任何模式下 stdout 只允许出现一行 JSON，
/// 诊断信息一律走 stderr，避免污染调用方解析。
/// </summary>
internal static class JsonOut
{
    public static int WriteOk(uint notificationId, string aumid, long elapsedMs, string? via)
    {
        Write(writer =>
        {
            writer.WriteStartObject();
            writer.WriteBoolean("ok", true);
            writer.WriteString("aumid", aumid);
            writer.WriteNumber("notificationId", notificationId);
            writer.WriteNumber("elapsedMs", elapsedMs);
            if (via is not null)
            {
                writer.WriteString("via", via);
            }

            writer.WriteEndObject();
        });
        return 0;
    }

    public static int WriteError(string code, string message, long? elapsedMs)
    {
        Write(writer =>
        {
            writer.WriteStartObject();
            writer.WriteBoolean("ok", false);
            writer.WriteString("code", code);
            writer.WriteString("message", message);
            if (elapsedMs is not null)
            {
                writer.WriteNumber("elapsedMs", elapsedMs.Value);
            }

            writer.WriteEndObject();
        });
        return ErrorCodes.ExitCodeFor(code);
    }

    public static void Write(Action<Utf8JsonWriter> body)
    {
        using var buffer = new MemoryStream(4096);
        using (var writer = new Utf8JsonWriter(buffer, new JsonWriterOptions
        {
            // 中文/路径原样输出：可读性更好，也让证据 JSON 便于做路径归一化。
            // 仍然是合法 JSON（UTF-8），Node 侧 JSON.parse 直接可用。
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        }))
        {
            body(writer);
        }

        using var stdout = Console.OpenStandardOutput();
        buffer.Position = 0;
        buffer.CopyTo(stdout);
        stdout.WriteByte((byte)'\n');
        stdout.Flush();
    }

    public static void WriteText(string text) => Console.Error.WriteLine(text);

    public static void WriteWarn(string text) => Console.Error.WriteLine("warn: " + text);

    /// <summary>控制台/管道输出统一 UTF-8 无 BOM，避免 Node 侧读到脏字符。</summary>
    public static void ConfigureConsole()
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.InputEncoding = new UTF8Encoding(false);
        }
        catch
        {
            // 某些宿主环境下设置编码会在 stdout 已被重定向时抛错，属于可忽略场景。
        }
    }
}
