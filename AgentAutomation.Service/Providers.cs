namespace AgentAutomation;

internal sealed class Providers(App app) : IProvider
{
    private IProvider Adapter(Connection connection) => connection.Kind switch
    {
        "azure" => app.Azure,
        "copilot" => app.Copilot,
        "ollama" => app.Ollama,
        _ => throw Invalid("Choose an AI provider")
    };

    public Task<JsonArray> ModelsAsync(Connection connection, CancellationToken ct) =>
        Deadline(token => Adapter(connection).ModelsAsync(connection, token), 30, ct);

    public Task<ModelAnswer> GenerateAsync(ModelRequest request, CancellationToken ct) =>
        Deadline(token => Adapter(request.Connection).GenerateAsync(request, token), request.Connection.Kind == "ollama" ? 600 : 180, ct);

    internal static async Task<T> Deadline<T>(Func<CancellationToken, Task<T>> action, int seconds, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(seconds));
        try { return await action(timeout.Token); }
        catch (ModelFailure failure) when (timeout.IsCancellationRequested && !ct.IsCancellationRequested && failure.Code == "cancelled")
        {
            // The adapter only sees the linked token. Keep its receipt while
            // distinguishing the provider deadline from a user cancellation.
            throw new ModelFailure(new AppError(504, "timeout", "Provider timed out"), failure.Usage);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new AppError(504, "timeout", "Provider timed out");
        }
    }
}
