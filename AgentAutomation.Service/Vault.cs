using System.Security.Cryptography;
using System.Text;

namespace AgentAutomation;

internal sealed class Vault
{
    private readonly Dictionary<string, byte[]> keys;
    private readonly string current;

    public Vault(byte[][] keyring)
    {
        if (keyring.Length == 0 || keyring.Any(key => key.Length != 32)) throw new InvalidOperationException("Invalid encryption key ring");
        keys = keyring.ToDictionary(key => Convert.ToHexStringLower(SHA256.HashData(key))[..24]);
        current = keys.Keys.First();
    }

    public string Seal(string context, JsonObject value)
    {
        var nonce = RandomNumberGenerator.GetBytes(12);
        var plain = JsonSerializer.SerializeToUtf8Bytes(value);
        var data = new byte[plain.Length];
        var tag = new byte[16];
        using var cipher = new AesGcm(keys[current], tag.Length);
        try { cipher.Encrypt(nonce, plain, data, tag, Encoding.UTF8.GetBytes(context)); }
        finally { CryptographicOperations.ZeroMemory(plain); }
        return string.Join(':', current, Convert.ToBase64String(nonce), Convert.ToBase64String(data), Convert.ToBase64String(tag));
    }

    public JsonObject Open(string context, string ciphertext)
    {
        var parts = ciphertext.Split(':');
        if (parts.Length != 4 || !keys.TryGetValue(parts[0], out var key))
            throw new AppError(500, "key_missing", "Credential key unavailable; check key rotation");
        var data = Convert.FromBase64String(parts[2]);
        var plain = new byte[data.Length];
        using var cipher = new AesGcm(key, 16);
        try
        {
            cipher.Decrypt(Convert.FromBase64String(parts[1]), data, Convert.FromBase64String(parts[3]), plain, Encoding.UTF8.GetBytes(context));
            return JsonNode.Parse(plain)?.AsObject() ?? throw new CryptographicException();
        }
        finally { CryptographicOperations.ZeroMemory(plain); }
    }
}
