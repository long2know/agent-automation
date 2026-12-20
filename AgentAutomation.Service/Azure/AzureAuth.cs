using System.Net.Http.Headers;
using Azure.Core;
using Azure.Core.Pipeline;
using Azure.Identity;

namespace AgentAutomation;

internal sealed partial class AzureProvider
{
    internal static bool HeaderToken(string? text) => !string.IsNullOrEmpty(text) && text.All(c => c is >= '!' and <= '~');

    private static bool GuidId(string id) => id.Length == 36 && Guid.TryParseExact(id, "D", out _);

    private async Task AuthenticateAsync(HttpRequestMessage request, Connection connection, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var credentials = connection.Credentials;
        switch (connection.Config.Str("auth", "key"))
        {
            case "key":
                var apiKey = credentials.Str("apiKey");
                if (!HeaderToken(apiKey)) throw Authorization("Provide the Azure API key");
                request.Headers.Add("api-key", apiKey);
                return;
            case "entra":
                var tenantId = credentials.Str("tenantId");
                var clientId = credentials.Str("clientId");
                var secret = credentials.Str("clientSecret");
                if (!GuidId(tenantId) || !GuidId(clientId) || string.IsNullOrWhiteSpace(secret))
                    throw Authorization("Provide the Entra tenant ID, application ID and client secret");
                request.Headers.Authorization = await AuthorizeAsync(tenantId, clientId, secret, billing: false, ct);
                return;
            default:
                throw Invalid("Choose Azure API key or Entra authentication");
        }
    }

    // Keep SDK token acquisition on the same no-redirect transport, with a fixed public authority.
    private sealed class EntraHandler(App app) : HttpMessageHandler
    {
        public int? Status { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var target = request.RequestUri;
            if (target == null || target.GetLeftPart(UriPartial.Authority) !=
                AzureAuthorityHosts.AzurePublicCloud.GetLeftPart(UriPartial.Authority)) throw Forbidden();
            // HttpClient marks the SDK's original request as sent; the SDK retains its content.
            using var outgoing = new HttpRequestMessage(request.Method, target) { Content = request.Content };
            foreach (var header in request.Headers) outgoing.Headers.TryAddWithoutValidation(header.Key, header.Value);
            try
            {
                var response = await app.SendAsync(outgoing, ct);
                Status = (int)response.StatusCode;
                return response;
            }
            finally
            {
                outgoing.Content = null;
            }
        }
    }

    private async Task<AuthenticationHeaderValue> AuthorizeAsync(string tenantId, string clientId, string secret,
        bool billing, CancellationToken ct)
    {
        using var handler = new EntraHandler(app);
        using var transport = new HttpClientTransport(handler);
        var options = new ClientSecretCredentialOptions
        {
            AuthorityHost = AzureAuthorityHosts.AzurePublicCloud,
            DisableInstanceDiscovery = true,
            Transport = transport,
            Retry = { MaxRetries = 0 }
        };
        var scope = billing ? "https://management.azure.com/.default" : "https://cognitiveservices.azure.com/.default";
        AccessToken token;
        try
        {
            var credential = new ClientSecretCredential(tenantId, clientId, secret, options);
            token = await credential.GetTokenAsync(new TokenRequestContext([scope]), ct);
        }
        catch (Exception)
        {
            ct.ThrowIfCancellationRequested();
            if (billing)
            {
                var detail = handler.Status is >= 400 and <= 599 ? $" (HTTP {handler.Status})" : "";
                throw CreditUnavailable("Microsoft Entra ID could not authorize the billing service principal" + detail);
            }
            throw handler.Status switch
            {
                429 => new AppError(429, "rate_limited", "Provider rate limit reached"),
                >= 500 => new AppError(503, "provider_unavailable", "Provider unavailable"),
                _ => Authorization("Entra authentication failed. Check the service principal and Azure role assignment")
            };
        }
        ct.ThrowIfCancellationRequested();
        if (!HeaderToken(token.Token))
            throw billing ? CreditUnavailable("Microsoft Entra ID did not issue a usable billing access token")
                : Authorization("Entra did not issue an access token");
        return new AuthenticationHeaderValue("Bearer", token.Token);
    }
}
