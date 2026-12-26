using System.Text.Json;
using System.Text.Json.Serialization;

namespace Dsh.NativeSink;

internal enum ToastScenario
{
    Default,
    Reminder,
    Alarm,
    IncomingCall,
    Urgent,
}

internal enum ToastUrgency
{
    Low,
    Normal,
    High,
}

/// <summary>协议 DTO：字段名与 docs/native-sink.md 中的请求对象一致（大小写不敏感）。</summary>
internal sealed class NotificationRequestDto
{
    public bool Topmost { get; set; }
    public int Slot { get; set; }
    public string? Id { get; set; }

    public string? AppName { get; set; }

    public string? AppIconPath { get; set; }

    /// <summary>可选扩展：覆盖默认 AUMID。</summary>
    public string? Aumid { get; set; }

    public string? Title { get; set; }

    public string? Body { get; set; }

    public string? Tag { get; set; }

    public string? Group { get; set; }

    public string? Scenario { get; set; }

    public string? Urgency { get; set; }

    public string? Attribution { get; set; }

    public List<NotificationActionDto>? Actions { get; set; }

    public string? LaunchArgs { get; set; }
}

internal sealed class NotificationActionDto
{
    public string? Id { get; set; }

    public string? Text { get; set; }

    public string? Arguments { get; set; }

    public string? ActivationType { get; set; }
}

/// <summary>校验并归一化之后的请求。</summary>
internal sealed class NotificationRequest
{
    public const string DefaultAumid = "DeepSeek.DSH.SystemNotification";
    public const string DefaultAppName = "DeepSeek Harness";

    // Windows 对 toast tag/group 的硬限制，超长会导致 Show 失败。
    public const int MaxTagLength = 16;
    public const int MaxGroupLength = 64;
    public const int MaxTitleLength = 256;
    public const int MaxBodyLength = 2048;
    public const int MaxAttributionLength = 256;
    public const int MaxActions = 5;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        AllowTrailingCommas = true,
        ReadCommentHandling = JsonCommentHandling.Skip,
        NumberHandling = JsonNumberHandling.AllowReadingFromString,
    };

    public bool Topmost { get; private init; }
    public int Slot { get; private init; }
    public string? Id { get; private init; }

    public string AppName { get; private init; } = DefaultAppName;

    public string Aumid { get; private init; } = DefaultAumid;

    public string IconPath { get; private init; } = string.Empty;

    public string Title { get; private init; } = string.Empty;

    public string? Body { get; private init; }

    public string? Tag { get; private init; }

    public string? Group { get; private init; }

    public ToastScenario Scenario { get; private init; }

    public ToastUrgency Urgency { get; private init; }

    public string? Attribution { get; private init; }

    public string? LaunchArgs { get; private init; }

    public IReadOnlyList<NotificationAction> Actions { get; private init; } = [];

    public static NotificationRequest Parse(string json)
    {
        NotificationRequestDto? dto;
        try
        {
            dto = JsonSerializer.Deserialize<NotificationRequestDto>(json, JsonOptions);
        }
        catch (JsonException ex)
        {
            throw new SinkException(ErrorCodes.InvalidInput, "请求 JSON 解析失败: " + ex.Message, ex);
        }

        if (dto is null)
        {
            throw new SinkException(ErrorCodes.InvalidInput, "请求 JSON 为空（期望一个对象）");
        }

        return Normalize(dto);
    }

    private static NotificationRequest Normalize(NotificationRequestDto dto)
    {
        var rawTitle = Clean(dto.Title);
        if (string.IsNullOrWhiteSpace(rawTitle))
        {
            throw new SinkException(ErrorCodes.InvalidInput, "字段 title 不能为空");
        }

        var title = Truncate(rawTitle, MaxTitleLength, "title") ?? rawTitle;
        var appName = Truncate(
            Clean(dto.AppName) is { Length: > 0 } name ? name : DefaultAppName,
            128,
            "appName") ?? DefaultAppName;

        var aumid = Clean(dto.Aumid) is { Length: > 0 } explicitAumid ? explicitAumid : DefaultAumid;
        ValidateAumid(aumid);

        var body = Truncate(Clean(dto.Body), MaxBodyLength, "body");
        var attribution = Truncate(Clean(dto.Attribution), MaxAttributionLength, "attribution");
        var launchArgs = Truncate(Clean(dto.LaunchArgs), 2048, "launchArgs");

        var tag = Truncate(Clean(dto.Tag), MaxTagLength, "tag");
        var group = Truncate(Clean(dto.Group), MaxGroupLength, "group");

        var actions = new List<NotificationAction>();
        if (dto.Actions is { Count: > 0 } rawActions)
        {
            if (rawActions.Count > MaxActions)
            {
                JsonOut.WriteWarn($"actions 数量 {rawActions.Count} 超过 Windows 上限 {MaxActions}，只保留前 {MaxActions} 个");
            }

            foreach (var action in rawActions.Take(MaxActions))
            {
                var text = Truncate(Clean(action.Text), 64, "actions[].text");
                if (string.IsNullOrWhiteSpace(text))
                {
                    JsonOut.WriteWarn("忽略一个缺少 text 的 action");
                    continue;
                }

                var actionId = Clean(action.Id) ?? string.Empty;
                var arguments = Clean(action.Arguments);
                if (string.IsNullOrEmpty(arguments))
                {
                    arguments = actionId.Length > 0 ? "action=" + actionId : "action=" + actions.Count;
                }

                var activationType = (Clean(action.ActivationType) ?? "foreground").ToLowerInvariant();
                if (activationType is not ("foreground" or "background"))
                {
                    JsonOut.WriteWarn($"action '{text}' 的 activationType='{activationType}' 非法，按 foreground 处理");
                    activationType = "foreground";
                }

                actions.Add(new NotificationAction(actionId, text, arguments, activationType));
            }
        }

        return new NotificationRequest
        {
            Topmost = dto.Topmost,
            Slot = Math.Clamp(dto.Slot, 0, 2),
            Id = Clean(dto.Id),
            AppName = appName,
            Aumid = aumid,
            IconPath = ResolveIconPath(dto.AppIconPath),
            Title = title,
            Body = body,
            Tag = string.IsNullOrEmpty(tag) ? null : tag,
            Group = string.IsNullOrEmpty(group) ? null : group,
            Scenario = ParseScenario(dto.Scenario),
            Urgency = ParseUrgency(dto.Urgency),
            Attribution = string.IsNullOrEmpty(attribution) ? null : attribution,
            LaunchArgs = string.IsNullOrEmpty(launchArgs) ? null : launchArgs,
            Actions = actions,
        };
    }

    /// <summary>构造仅用于 --history / --selftest 的上下文对象（不经过协议校验）。</summary>
    public static NotificationRequest CreateContext(string aumid, string appName, string? iconPath)
    {
        var resolved = ResolveIconPath(iconPath);
        return new NotificationRequest
        {
            AppName = appName,
            Aumid = aumid,
            IconPath = resolved,
            Title = appName,
        };
    }

    public static void ValidateAumid(string aumid)
    {
        if (aumid.Length is < 3 or > 128)
        {
            throw new SinkException(ErrorCodes.InvalidInput, "aumid 长度必须在 3..128 之间");
        }

        foreach (var ch in aumid)
        {
            var ok = char.IsAsciiLetterOrDigit(ch) || ch is '.' or '-' or '_';
            if (!ok)
            {
                throw new SinkException(
                    ErrorCodes.InvalidInput,
                    $"aumid 只允许字母、数字和 . - _ ：'{aumid}'");
            }
        }
    }

    private static string? Clean(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return null;
        }

        // 去掉控制字符（含 \r\n\t 以外的一切控制符）避免破坏 toast XML 与注册表值。
        var sb = new System.Text.StringBuilder(value.Length);
        foreach (var ch in value)
        {
            if (char.IsControl(ch) && ch is not ('\t' or '\n' or '\r'))
            {
                continue;
            }

            sb.Append(ch);
        }

        var cleaned = sb.ToString().Trim();
        return cleaned.Length == 0 ? null : cleaned;
    }

    private static string? Truncate(string? value, int max, string field)
    {
        if (value is null || value.Length <= max)
        {
            return value;
        }

        JsonOut.WriteWarn($"{field} 超过 {max} 字符，已截断");
        return value[..max];
    }

    private static ToastScenario ParseScenario(string? raw)
    {
        var value = (raw ?? string.Empty).Trim().ToLowerInvariant().Replace("_", string.Empty).Replace("-", string.Empty);
        switch (value)
        {
            case "":
            case "default":
            case "none":
                return ToastScenario.Default;
            case "reminder":
                return ToastScenario.Reminder;
            case "alarm":
                return ToastScenario.Alarm;
            case "incomingcall":
                return ToastScenario.IncomingCall;
            case "urgent":
                return ToastScenario.Urgent;
            default:
                JsonOut.WriteWarn($"未知 scenario='{raw}'，按 default 处理");
                return ToastScenario.Default;
        }
    }

    private static ToastUrgency ParseUrgency(string? raw)
    {
        var value = (raw ?? string.Empty).Trim().ToLowerInvariant();
        switch (value)
        {
            case "":
            case "normal":
            case "default":
                return ToastUrgency.Normal;
            case "low":
            case "minor":
                return ToastUrgency.Low;
            case "high":
            case "critical":
            case "urgent":
                return ToastUrgency.High;
            default:
                JsonOut.WriteWarn($"未知 urgency='{raw}'，按 normal 处理");
                return ToastUrgency.Normal;
        }
    }

    private static string ResolveIconPath(string? appIconPath)
    {
        var fallback = Path.Combine(AppContext.BaseDirectory, "assets", "dsh-notification.png");
        if (string.IsNullOrWhiteSpace(appIconPath))
        {
            return File.Exists(fallback) ? fallback : Environment.ProcessPath ?? fallback;
        }

        string candidate;
        try
        {
            candidate = Environment.ExpandEnvironmentVariables(appIconPath.Trim().Trim('"'));
            candidate = Path.GetFullPath(candidate);
        }
        catch (Exception ex)
        {
            JsonOut.WriteWarn($"appIconPath 无法解析（{ex.Message}），改用默认图标");
            return File.Exists(fallback) ? fallback : Environment.ProcessPath ?? fallback;
        }

        if (File.Exists(candidate))
        {
            return candidate;
        }

        JsonOut.WriteWarn($"appIconPath 不存在：{candidate}，改用默认图标");
        return File.Exists(fallback) ? fallback : Environment.ProcessPath ?? fallback;
    }
}

internal sealed record NotificationAction(string Id, string Text, string Arguments, string ActivationType);
