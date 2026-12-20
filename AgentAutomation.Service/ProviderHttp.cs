using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal static class ProviderHttp
{
    public static string WireName(string name)
    {
        if (Regex.IsMatch(name, @"^[a-zA-Z0-9_-]{1,64}$")) return name;
        var prefix = Regex.Replace(name, @"[^a-zA-Z0-9_-]", "_");
        var suffix = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(name)))[..16];
        return $"{prefix[..Math.Min(prefix.Length, 47)]}_{suffix}";
    }

    public static void Check(HttpResponseMessage response)
    {
        if (response.IsSuccessStatusCode) return;
        var retry = response.Headers.RetryAfter;
        var seconds = retry?.Delta?.TotalSeconds ?? (retry?.Date - DateTimeOffset.UtcNow)?.TotalSeconds;
        int? retryAfter = seconds > 0 ? (int)Math.Min(int.MaxValue, Math.Ceiling(seconds.Value)) : null;
        throw (int)response.StatusCode switch
        {
            403 when retryAfter != null => new AppError(429, "rate_limited", "Provider rate limit reached", retryAfter),
            401 or 403 => Authorization("Provider access denied. Check your connection and model access"),
            402 => new AppError(402, "quota", "Provider quota reached"),
            429 => new AppError(429, "rate_limited", "Provider rate limit reached", retryAfter),
            408 or 504 => new AppError(504, "timeout", "Provider timed out"),
            >= 400 and < 500 => Unsupported("Provider rejected the request. Check the selected model and capabilities"),
            _ => new AppError(503, "provider_unavailable", "Provider unavailable", retryAfter)
        };
    }

    public static async Task<byte[]> ReadBytesAsync(HttpResponseMessage response, CancellationToken ct, int limit = 4 * 1024 * 1024)
    {
        if (response.Content.Headers.ContentLength > limit) throw BadResponse();
        using var output = new MemoryStream();
        var stream = await response.Content.ReadAsStreamAsync(ct);
        byte[] buffer = new byte[16384];
        int read;
        while ((read = await stream.ReadAsync(buffer, ct)) != 0)
        {
            if (output.Length + read > limit) throw BadResponse();
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }

    public static async Task<JsonObject> ReadJsonAsync(HttpResponseMessage response, CancellationToken ct, int limit = 4 * 1024 * 1024)
    {
        try { return JsonNode.Parse(await ReadBytesAsync(response, ct, limit)) as JsonObject ?? throw BadResponse(); }
        catch (JsonException) { throw BadResponse(); }
    }
}
