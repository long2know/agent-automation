using System.Net;
using System.Net.Http.Headers;

namespace AgentAutomation;

internal sealed partial class Tools
{
    // Keep every SDK request on the checked URL and budget the entire session, including streamed responses.
    private sealed class McpHttpHandler(App app, Service service, CancellationToken deadline) : HttpMessageHandler
    {
        private int remaining = 2 * 1024 * 1024;
        public AppError? Failure { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline);
            try
            {
                if (request.RequestUri?.AbsoluteUri != service.Url.AbsoluteUri) throw Forbidden();
                using var outgoing = new HttpRequestMessage(request.Method, service.Url) { Content = request.Content };
                foreach (var header in request.Headers) outgoing.Headers.TryAddWithoutValidation(header.Key, header.Value);
                if (service.Token != null) outgoing.Headers.Authorization = new AuthenticationHeaderValue("Bearer", service.Token);
                var response = await app.SendAsync(outgoing, linked.Token);
                try
                {
                    if (request.Method == HttpMethod.Post || response.StatusCode != HttpStatusCode.MethodNotAllowed)
                        CheckResponse(response, app.Now);
                    var original = response.Content;
                    if (original.Headers.ContentLength > remaining) throw Unsupported("MCP response limit exceeded");
                    var stream = await original.ReadAsStreamAsync(linked.Token);
                    var limited = new StreamContent(new BudgetStream(this, original, stream));
                    foreach (var header in original.Headers) limited.Headers.TryAddWithoutValidation(header.Key, header.Value);
                    response.Content = limited;
                    return response;
                }
                catch
                {
                    response.Dispose();
                    throw;
                }
            }
            catch (AppError error)
            {
                Failure = error;
                throw;
            }
        }

        private int Charge(int count)
        {
            if (Interlocked.Add(ref remaining, -count) < 0)
                throw Failure = Unsupported("MCP response limit exceeded");
            return count;
        }

        private sealed class BudgetStream(McpHttpHandler session, HttpContent content, Stream stream) : Stream
        {
            public override bool CanRead => true;
            public override bool CanSeek => false;
            public override bool CanWrite => false;
            public override long Length => throw new NotSupportedException();
            public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
            public override int Read(byte[] buffer, int offset, int count) => session.Charge(stream.Read(buffer, offset, count));
            public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) =>
                session.Charge(await stream.ReadAsync(buffer, ct));
            public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
                ReadAsync(buffer.AsMemory(offset, count), ct).AsTask();
            public override void Flush() { }
            public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
            public override void SetLength(long value) => throw new NotSupportedException();
            public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
            protected override void Dispose(bool disposing)
            {
                if (disposing) content.Dispose();
                base.Dispose(disposing);
            }
        }
    }
}
