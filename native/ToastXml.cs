using System.Xml.Linq;

namespace Dsh.NativeSink;

/// <summary>
/// 生成 toast XML payload。
///
/// 这里刻意直接构造 XML 而不是只用 AppNotificationBuilder：协议里需要 <c>launchArgs</c>（toast@launch）
/// 与按钮级 <c>activationType</c>，builder 没有对应 API。生成的 XML 同时满足
/// Windows App SDK 的 AppNotification(payload) 与旧版 ToastNotification 两套解析器。
/// </summary>
internal static class ToastXml
{
    public static string Build(NotificationRequest request, bool silent)
    {
        var toast = new XElement("toast");

        if (!string.IsNullOrEmpty(request.LaunchArgs))
        {
            toast.SetAttributeValue("launch", request.LaunchArgs);
        }

        var scenario = silent ? null : ScenarioAttribute(request.Scenario);
        if (scenario is not null)
        {
            toast.SetAttributeValue("scenario", scenario);
        }

        if (request.Urgency == ToastUrgency.High && scenario is null)
        {
            toast.SetAttributeValue("duration", "long");
        }

        var binding = new XElement(
            "binding",
            new XAttribute("template", "ToastGeneric"),
            new XElement("text", request.Title));

        if (!string.IsNullOrEmpty(request.Body))
        {
            binding.Add(new XElement("text", request.Body));
        }

        if (!string.IsNullOrEmpty(request.Attribution))
        {
            binding.Add(new XElement("text", new XAttribute("placement", "attribution"), request.Attribution));
        }

        toast.Add(new XElement("visual", binding));

        if (request.Actions.Count > 0)
        {
            var actions = new XElement("actions");
            foreach (var action in request.Actions)
            {
                actions.Add(new XElement(
                    "action",
                    new XAttribute("content", action.Text),
                    new XAttribute("arguments", action.Arguments),
                    new XAttribute("activationType", action.ActivationType),
                    new XAttribute("hint-cancelButton", "false")));
            }

            toast.Add(actions);
        }

        switch (silent ? ToastUrgency.Low : request.Urgency)
        {
            case ToastUrgency.Low:
                toast.Add(new XElement("audio", new XAttribute("silent", "true")));
                break;
            case ToastUrgency.High:
                toast.Add(new XElement("audio", new XAttribute("src", "ms-winsoundevent:Notification.Reminder")));
                break;
        }

        return toast.ToString(SaveOptions.DisableFormatting);
    }

    private static string? ScenarioAttribute(ToastScenario scenario) => scenario switch
    {
        ToastScenario.Reminder => "reminder",
        ToastScenario.Alarm => "alarm",
        ToastScenario.IncomingCall => "incomingCall",
        ToastScenario.Urgent => "urgent",
        _ => null,
    };
}
