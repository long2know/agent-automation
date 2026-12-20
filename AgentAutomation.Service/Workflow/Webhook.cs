using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed partial class Notifications
{
    private static string NotificationText(string value)
    {
        const RegexOptions options = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking;
        var text = Regex.Replace(value.Replace("\0", ""), @"\b(Bearer|Basic)\s+\S+", "$1 [redacted]", options);
        text = Regex.Replace(text,
            """(["']?(?:password|secret|token|api[-_]?key|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)""",
            "$1[redacted]", options);
        text = Regex.Replace(text, @"(https?://)[^/\s@]+@", "$1[redacted]@", options).Trim();
        // Replace unmatched surrogates, including a pair split by the character limit.
        return Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(text[..Math.Min(text.Length, 16000)]));
    }

    private async Task WebhookAsync(JsonObject claim, CancellationToken ct)
    {
        if (claim.Text("channelId") is not { } channelId || claim["channelRevision"] == null)
            throw Conflict("Missing approved webhook destination");
        // Recheck grants, account status, the approved destination and credentials on every attempt.
        var channel = await app.Connections.GetAsync(claim.Str("ownerId"), channelId, "webhook", ct);
        if (channel.AccessRevision != claim.Int("channelRevision")) throw Conflict("Webhook access changed");
        var endpoint = channel.Config.Str("endpoint");
        if (channel.Kind != "webhook" || endpoint.Length == 0) throw Invalid("Choose a webhook connection");
        var uri = app.Endpoint(endpoint);
        var token = channel.Credentials.Str("token");
        var auth = channel.Config.Text("auth");
        if (channel.Status is "disconnecting" or "disconnected" or "authorization" ||
            auth is not (null or "none" or "bearer") || auth == "bearer" && token.Length == 0)
            throw Authorization("Reconnect the notification channel");

        using var request = new HttpRequestMessage(HttpMethod.Post, uri);
        request.Headers.Add("Idempotency-Key", claim.Str("id"));
        if (token.Length > 0 && auth != "none")
        {
            if (token.Any(char.IsWhiteSpace)) throw Invalid("Invalid webhook authorization");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        }
        var text = claim.Str("message").Replace(endpoint, "[redacted]", StringComparison.Ordinal);
        foreach (var (_, credential) in channel.Credentials)
        {
            if (credential?.GetValue<string>() is { Length: > 0 } secret)
                text = text.Replace(secret, "[redacted]", StringComparison.Ordinal);
        }
        request.Content = new StringContent(JsonSerializer.Serialize(new { message = NotificationText(text) }),
            Encoding.UTF8, "application/json");
        ct.ThrowIfCancellationRequested();
        var response = await app.SendAsync(request, ct);
        try
        {
            if (response.IsSuccessStatusCode) return;
            var status = (int)response.StatusCode;
            var retry = response.Headers.RetryAfter;
            var seconds = retry?.Delta?.TotalSeconds ?? (retry?.Date - app.Now)?.TotalSeconds;
            int? retryAfter = seconds > 0 ? (int)Math.Min(int.MaxValue, Math.Ceiling(seconds.Value)) : null;
            throw new AppError(status, "webhook_response", $"Webhook returned HTTP {status}", retryAfter);
        }
        finally
        {
            // A 2xx acknowledges the side effect; discarding its untrusted body cannot cause a retry.
            try { response.Dispose(); }
            catch (Exception) { app.Log.LogWarning("Could not discard webhook response for {NotificationId}", claim.Str("id")); }
        }
    }
}
