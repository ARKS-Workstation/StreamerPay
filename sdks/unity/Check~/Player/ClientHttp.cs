using System;
using System.Collections.Concurrent;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Threading;
using System.Threading.Tasks;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Conformance
{
    /// <summary>
    /// An ordinary HTTP client in the place of the engine's. As there, an answer comes to the thread
    /// that runs the game, and only when that asks for it.
    /// </summary>
    internal sealed class ClientHttp : IHttp
    {
        private readonly HttpClient _client = new HttpClient(
            new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
        {
            Timeout = Timeout.InfiniteTimeSpan,
        };

        private readonly BlockingCollection<Action> _arrived = new BlockingCollection<Action>();

        public Task<HttpAnswer?> Send(HttpRequest request)
        {
            var settled = new TaskCompletionSource<HttpAnswer?>();
            Task.Run(async () =>
            {
                var answer = await Carry(request);
                _arrived.Add(() => settled.SetResult(answer));
            });
            return settled.Task;
        }

        /// <summary>Waits for the next answer, and lets the game go on with it.</summary>
        public void Next() => _arrived.Take()();

        private async Task<HttpAnswer?> Carry(HttpRequest request)
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(request.TimeoutSeconds));
            using var message = new HttpRequestMessage(new HttpMethod(request.Method), request.Url);
            // Without a body, this client would send a request that got no answer up to four times by itself.
            message.Content = new ByteArrayContent(request.Body ?? Array.Empty<byte>());
            foreach (var header in request.Headers)
            {
                if (message.Headers.TryAddWithoutValidation(header.Key, header.Value)) continue;
                message.Content.Headers.TryAddWithoutValidation(header.Key, header.Value);
            }

            try
            {
                using var answer = await _client.SendAsync(message, timeout.Token);
                var body = await answer.Content.ReadAsByteArrayAsync();
                return new HttpAnswer((int)answer.StatusCode, body, First(answer.Headers, "Date"), First(answer.Headers, "Retry-After"));
            }
            catch (Exception fault) when (fault is HttpRequestException || fault is OperationCanceledException)
            {
                return null;
            }
        }

        private static string? First(HttpResponseHeaders headers, string name) =>
            headers.TryGetValues(name, out var values) ? values.FirstOrDefault() : null;
    }
}
