using System.Data.Common;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Npgsql;
using NpgsqlTypes;

namespace AgentAutomation;

internal sealed class DbConflict(string? constraint) : AppError(409, "duplicate", "A matching resource already exists")
{
    public string? Constraint { get; } = constraint;
}

internal sealed partial class Db
{
    private readonly SqliteConnection? sqlite;
    private readonly SemaphoreSlim? gate;
    private readonly NpgsqlDataSource? postgres;
    private readonly DbTransaction? transaction;
    private readonly Db? parent;
    private string? transactionTime;
    private string? statementTime;

    public Db(AppSettings config)
    {
        IsSqlite = config.DatabaseUrl is null;
        if (config.DatabaseUrl is { } url)
        {
            postgres = NpgsqlDataSource.Create(PostgresOptions(url).ConnectionString);
            return;
        }
        sqlite = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = config.SqlitePath,
            Pooling = false,
            ForeignKeys = true,
            DefaultTimeout = 5
        }.ToString());
        gate = new SemaphoreSlim(1, 1);
        sqlite.Open();
        using var setup = sqlite.CreateCommand();
        setup.CommandText = "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;";
        setup.ExecuteNonQuery();
        sqlite.CreateFunction("gen_random_uuid", () => Guid.NewGuid().ToString());
        sqlite.CreateFunction("now", () => transactionTime ?? statementTime ?? DateTimeOffset.UtcNow.Iso());
        sqlite.CreateFunction("statement_timestamp", () => statementTime ?? DateTimeOffset.UtcNow.Iso());
        sqlite.CreateFunction("clock_timestamp", () => DateTimeOffset.UtcNow.Iso());
        sqlite.CreateFunction("starts_with", (string text, string prefix) => text.StartsWith(prefix, StringComparison.Ordinal));
        sqlite.CreateFunction("json_equal", (string? a, string? b) =>
            a != null && b != null && JsonNode.DeepEquals(JsonNode.Parse(a), JsonNode.Parse(b)));
        sqlite.CreateFunction("elapsed_ms", (string end, string start) => (long)(ParseTime(end) - ParseTime(start)).TotalMilliseconds);
        sqlite.CreateFunction("time_add", (string? date, double? ms) =>
            date is null || ms is null ? null : ParseTime(date).AddMilliseconds(ms.Value).Iso());
        sqlite.CreateFunction("greatest", (object? a, object? b) => Extreme(a, b, true));
        sqlite.CreateFunction("least", (object? a, object? b) => Extreme(a, b, false));
    }

    private Db(Db parent, DbTransaction tx)
    {
        this.parent = parent;
        transaction = tx;
        IsSqlite = parent.IsSqlite;
    }

    private static DateTimeOffset ParseTime(string s) => DateTimeOffset.Parse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal);
    private static object? Extreme(object? a, object? b, bool greatest)
    {
        if (a is null || b is null) return a ?? b;
        var comparison = a is string text ? string.CompareOrdinal(text, (string)b)
            : Convert.ToDouble(a, CultureInfo.InvariantCulture).CompareTo(Convert.ToDouble(b, CultureInfo.InvariantCulture));
        return (comparison >= 0) == greatest ? a : b;
    }

    internal static NpgsqlConnectionStringBuilder PostgresOptions(string url)
    {
        if (!url.StartsWith("postgres://", StringComparison.OrdinalIgnoreCase) &&
            !url.StartsWith("postgresql://", StringComparison.OrdinalIgnoreCase))
            return new NpgsqlConnectionStringBuilder(url);
        var uri = new Uri(url);
        var login = uri.UserInfo.Split(':', 2);
        var builder = new NpgsqlConnectionStringBuilder
        {
            Host = uri.Host.Trim('[', ']'),
            Port = uri.IsDefaultPort ? 5432 : uri.Port,
            Database = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/')),
            Username = Uri.UnescapeDataString(login[0]),
            Password = login.Length > 1 ? Uri.UnescapeDataString(login[1]) : null,
            MaxPoolSize = 20,
            Timeout = 5,
            CommandTimeout = 30,
            Timezone = "UTC"
        };
        foreach (var (key, values) in Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(uri.Query))
        {
            var value = values.ToString();
            switch (key.ToLowerInvariant())
            {
                case "host": builder.Host = value; break;
                case "options": builder.Options = value; break;
                case "sslmode": builder.SslMode = Enum.Parse<SslMode>(value.Replace("-", ""), true); break;
                case "application_name": builder.ApplicationName = value; break;
                case "sslrootcert": builder.RootCertificate = value; break;
                case "sslcert": builder.SslCertificate = value; break;
                case "sslkey": builder.SslKey = value; break;
                default: throw new InvalidOperationException("Unsupported PostgreSQL connection parameter");
            }
        }
        return builder;
    }

    private async Task<T> WithConnection<T>(Func<DbConnection, Task<T>> action, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        try
        {
            if (transaction != null)
            {
                if (transaction.Connection == null) throw new InvalidOperationException("Transaction has ended");
                return await action(transaction.Connection);
            }
            if (postgres != null)
            {
                await using var connection = await postgres.OpenConnectionAsync(ct);
                return await action(connection);
            }
            if (sqlite == null || gate == null) throw new InvalidOperationException("Database unavailable");
            // A single lease spans every await through commit, including reads between writes.
            await gate.WaitAsync(ct);
            try { return await action(sqlite); }
            finally { gate.Release(); }
        }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        {
            throw new DbConflict(ex.ConstraintName);
        }
        catch (SqliteException ex) when (ex.SqliteExtendedErrorCode is 1555 or 2067)
        {
            throw new DbConflict(Regex.Match(ex.Message, "UNIQUE constraint failed: index '(\\w+)'").Groups[1].Value);
        }
        catch (Exception ex) when (ex is PostgresException { SqlState: PostgresErrorCodes.ForeignKeyViolation } or
                                      SqliteException { SqliteExtendedErrorCode: 787 })
        {
            throw new AppError(409, "reference", "A referenced resource is missing or in use");
        }
        catch (Exception ex) when (ex is SqliteException { SqliteErrorCode: 5 or 6 } or NpgsqlException { IsTransient: true })
        {
            ct.ThrowIfCancellationRequested();
            throw new AppError(503, "database_unavailable", "Database temporarily unavailable");
        }
    }

    public async Task<T> TransactionAsync<T>(Func<Db, Task<T>> action, CancellationToken ct = default)
    {
        if (transaction != null) return await action(this);
        return await WithConnection(async connection =>
        {
            await using DbTransaction tx = connection is SqliteConnection local
                ? local.BeginTransaction(deferred: false) : await connection.BeginTransactionAsync(ct);
            if (IsSqlite) transactionTime = DateTimeOffset.UtcNow.Iso();
            try
            {
                var value = await action(new Db(this, tx));
                ct.ThrowIfCancellationRequested();
                await tx.CommitAsync(ct);
                return value;
            }
            finally { transactionTime = null; }
        }, ct);
    }

    private DbCommand Command(DbConnection connection, string sql, object?[]? args)
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        args ??= [];
        for (int i = 0; i < args.Length; i++)
        {
            var parameter = command.CreateParameter();
            object? value = args[i];
            if (IsSqlite)
            {
                parameter.ParameterName = $"${i + 1}";
                parameter.Value = value switch
                {
                    null => DBNull.Value,
                    DateTimeOffset date => date.Iso(),
                    DateTime date => new DateTimeOffset(date.ToUniversalTime()).Iso(),
                    Guid id => id.ToString(),
                    bool flag => flag ? 1 : 0,
                    byte[] bytes => bytes,
                    JsonNode node => node.ToJsonString(),
                    string or int or long or float or double or short => value,
                    decimal number => (double)number,
                    _ => JsonSerializer.Serialize(value, J.Options)
                };
            }
            else
            {
                var pg = (NpgsqlParameter)parameter;
                switch (value)
                {
                    case null:
                    case string:
                        pg.NpgsqlDbType = NpgsqlDbType.Unknown;
                        pg.Value = value ?? DBNull.Value;
                        break;
                    case JsonNode node:
                        pg.NpgsqlDbType = NpgsqlDbType.Jsonb;
                        pg.Value = node.ToJsonString();
                        break;
                    case string[] list when !sql.Contains($"${i + 1}::text[]", StringComparison.OrdinalIgnoreCase)
                                              && list.All(s => Guid.TryParse(s, out _)):
                        pg.Value = list.Select(Guid.Parse).ToArray();
                        break;
                    case DateTimeOffset date: pg.Value = date.ToUniversalTime(); break;
                    default: pg.Value = value; break;
                }
            }
            command.Parameters.Add(parameter);
        }
        if (IsSqlite) (parent ?? this).statementTime = DateTimeOffset.UtcNow.Iso();
        return command;
    }

    public Task<int> ExecuteAsync(string sql, object?[]? args = null, CancellationToken ct = default) =>
        WithConnection(async connection =>
        {
            await using var command = Command(connection, sql, args);
            return await command.ExecuteNonQueryAsync(ct);
        }, ct);

    public Task<List<JsonObject>> QueryAsync(string sql, object?[]? args = null, CancellationToken ct = default) =>
        WithConnection(async connection =>
        {
            await using var command = Command(connection, sql, args);
            await using var reader = await command.ExecuteReaderAsync(ct);
            var rows = new List<JsonObject>();
            while (await reader.ReadAsync(ct))
            {
                var row = new JsonObject();
                for (int i = 0; i < reader.FieldCount; i++)
                {
                    var field = reader.GetName(i);
                    var tag = field.IndexOf(':');
                    var type = tag > 0 ? field[..tag] : reader.GetDataTypeName(i);
                    var key = tag > 0 ? field[(tag + 1)..] : field;
                    var value = reader.GetValue(i);
                    row[key] = value switch
                    {
                        DBNull => null,
                        DateTime t => new DateTimeOffset(t.ToUniversalTime()).Iso(),
                        DateTimeOffset t => t.Iso(),
                        Guid id => id.ToString(),
                        byte[] bytes => Convert.ToBase64String(bytes),
                        string s when type.ToLowerInvariant() is "json" or "jsonb" or "json_text" => JsonNode.Parse(s),
                        _ when type.ToLowerInvariant() is "boolean" or "bool" => Convert.ToBoolean(value, CultureInfo.InvariantCulture),
                        _ => J.Node(value)
                    };
                }
                rows.Add(row);
            }
            return rows;
        }, ct);

    public Task MigrateAsync(CancellationToken ct = default) => TransactionAsync(async tx =>
    {
        var dir = Path.Combine(AppContext.BaseDirectory, "migrations", IsSqlite ? "sqlite" : "");
        var versions = Directory.GetFiles(dir, "*.sql").Order(StringComparer.Ordinal).ToArray();
        if (versions.Length == 0) throw new InvalidOperationException("No migrations found");
        if (!IsSqlite) await tx.ExecuteAsync("SELECT pg_advisory_xact_lock(801322)", ct: ct);
        await tx.ExecuteAsync("""
            CREATE TABLE IF NOT EXISTS schema_migrations(
              name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT (now()))
            """, ct: ct);
        foreach (var version in versions)
        {
            var name = Path.GetFileName(version);
            var data = await File.ReadAllBytesAsync(version, ct);
            var hash = Convert.ToHexStringLower(SHA256.HashData(data));
            var applied = await tx.OneAsync("SELECT checksum FROM schema_migrations WHERE name=$1", [name], ct);
            if (applied != null)
            {
                if (applied.Str("checksum") != hash) throw new InvalidOperationException($"Migration changed: {name}");
                continue;
            }
            await tx.ExecuteAsync(System.Text.Encoding.UTF8.GetString(data), ct: ct);
            await tx.ExecuteAsync("INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)", [name, hash], ct);
        }
    }, ct);

    public async ValueTask DisposeAsync()
    {
        if (sqlite != null) await sqlite.DisposeAsync();
        if (postgres != null) await postgres.DisposeAsync();
        gate?.Dispose();
    }
}
