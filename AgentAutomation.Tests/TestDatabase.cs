using Npgsql;

namespace AgentAutomation.Tests;

internal sealed class TestDatabase(AppSettings settings, string? schema) : IAsyncDisposable
{
    public AppSettings Settings { get; } = settings;

    public static async Task<TestDatabase> OpenAsync(AppSettings settings)
    {
        var url = Environment.GetEnvironmentVariable("TEST_DATABASE_URL");
        if (string.IsNullOrEmpty(url) || settings.DatabaseUrl != null || settings.SqlitePath != ":memory:")
            return new(settings, null);
        var name = $"test_{Guid.NewGuid():N}";
        var options = Db.PostgresOptions(url);
        await using var admin = new NpgsqlConnection(options.ConnectionString);
        await admin.OpenAsync();
        await using var command = new NpgsqlCommand($"CREATE SCHEMA {name}", admin);
        await command.ExecuteNonQueryAsync();
        options.SearchPath = name;
        options.Pooling = false;
        return new(settings with { DatabaseUrl = options.ConnectionString }, name);
    }
    public async ValueTask DisposeAsync()
    {
        if (schema == null) return;
        await using var admin = new NpgsqlConnection(Settings.DatabaseUrl);
        await admin.OpenAsync();
        await using var command = new NpgsqlCommand($"DROP SCHEMA {schema} CASCADE", admin);
        await command.ExecuteNonQueryAsync();
    }
}
