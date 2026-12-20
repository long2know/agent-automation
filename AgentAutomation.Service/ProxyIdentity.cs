using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace AgentAutomation;

internal sealed class ProxyIdentity(App app)
{
    public static bool ValidPeer(string peer) => IPAddress.TryParse(peer, out _) ||
        IPNetwork.TryParse(peer, out var network) && network.PrefixLength > (network.BaseAddress.IsIPv4MappedToIPv6 ? 96 : 0);

    private static bool Matches(IPAddress remote, string peer)
    {
        if (remote.IsIPv4MappedToIPv6) remote = remote.MapToIPv4();
        if (IPAddress.TryParse(peer, out var address))
            return remote.Equals(address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address);
        if (!IPNetwork.TryParse(peer, out var network)) return false;
        return network.Contains(network.BaseAddress.IsIPv4MappedToIPv6 ? remote.MapToIPv6() : remote);
    }

    private static string Origin(HttpRequest request)
    {
        // Only the TLS gateway's validated Host is authoritative, never Origin or X-Forwarded-Host.
        if (!request.Host.HasValue || !request.Host.Value.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or ':' or '-' or '[' or ']') ||
            !Uri.TryCreate("https://" + request.Host.Value, UriKind.Absolute, out var host)) throw Forbidden();
        if (host.IsLoopback && !request.IsHttps) host = new Uri("http://" + request.Host.Value);
        return host.GetLeftPart(UriPartial.Authority);
    }

    public async Task AuthenticateAsync(HttpContext ctx)
    {
        var config = app.Config;
        var peer = ctx.Connection.RemoteIpAddress;
        var headers = ctx.Request.Headers;
        if ((!config.RequireProxySecret || config.TrustedProxies.Length != 0) &&
            (peer == null || !config.TrustedProxies.Any(ip => Matches(peer, ip)))) throw Forbidden();
        const string secretHeader = "X-Agent-Automation-Proxy-Secret";
        if (config.RequireProxySecret || headers.ContainsKey(secretHeader))
        {
            if (config.ProxySecret == null || headers[secretHeader].Count != 1 ||
                !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(headers[secretHeader].ToString()),
                    Encoding.UTF8.GetBytes(config.ProxySecret))) throw Forbidden();
        }
        var origin = config.PublicOrigin ?? Origin(ctx.Request);
        if (!HttpMethods.IsGet(ctx.Request.Method) && !HttpMethods.IsHead(ctx.Request.Method) &&
            (headers.Origin.ToString() != origin || headers["X-Agent-Automation"].ToString() != "1")) throw Forbidden();
        var uid = headers["X-Authentik-Uid"].ToString().Trim();
        if (uid.Length is 0 or > 256 || uid.Any(c => c == ',' || char.IsWhiteSpace(c) || char.IsControl(c)))
            throw new AppError(401, "unauthenticated", "Sign in through the Authentik proxy");
        var name = headers["X-Authentik-Name"].ToString().Trim();
        if (name.Length == 0) name = headers["X-Authentik-Username"].ToString().Trim();
        if (name.Length == 0) name = "Member";
        var admin = headers["X-Authentik-Groups"].ToString().Split('|', StringSplitOptions.TrimEntries)
            .Contains(config.AdminGroup, StringComparer.Ordinal);
        var row = await app.Db.OneAsync("""
            INSERT INTO users(uid,name,admin) VALUES($1,$2,$3)
            ON CONFLICT(uid) DO UPDATE SET name=excluded.name,admin=excluded.admin,last_seen=now()
            RETURNING id,name,admin,enabled,settings
            """, [uid, name[..Math.Min(160, name.Length)], admin], ctx.RequestAborted);
        if (row == null || !row.Bool("enabled")) throw new AppError(403, "disabled", "This account has been disabled");
        var actor = new Actor(row.Str("id"), uid, row.Str("name"), row.Bool("admin"), Schema.Parse("settings", row.Obj("settings")));
        await app.Connections.SyncManagedAsync(actor, ctx.RequestAborted);
        ctx.Items[typeof(Actor)] = actor;
        ctx.Items["publicOrigin"] = origin;
    }
}
