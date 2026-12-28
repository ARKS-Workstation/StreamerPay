#nullable enable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace StreamerPaySdk.Core
{
    /// <summary>What the client takes from the engine it runs in.</summary>
    internal interface IDevice
    {
        /// <summary>
        /// The time by the device's clock, in milliseconds since 1970, UTC. It can be wrong, and the
        /// player can set it.
        /// </summary>
        long Now { get; }

        /// <summary>
        /// Seconds by a clock that only runs forward: whatever the player sets, and also while the
        /// device sleeps.
        /// </summary>
        double Uptime { get; }

        /// <summary>
        /// Whether the device has a network. If it has one and nobody answers, our servers are down.
        /// </summary>
        bool Network { get; }

        /// <summary>The name the operating system gives this device.</summary>
        string Name { get; }

        /// <summary>The engine's log of the run before this one. Empty if there is none.</summary>
        byte[] LastLog { get; }

        /// <summary>The folder of the player's account, which is often named after the person.</summary>
        string Home { get; }

        IHttp Http { get; }

        Vault Vault { get; }

        /// <summary>Opens an address in the player's browser.</summary>
        void OpenUrl(string url);

        /// <summary>
        /// Tells the developers of the game that the SDK has a fault. The game goes on. Nothing about
        /// the player may be in it.
        /// </summary>
        void Report(Exception fault);
    }

    internal interface IHttp
    {
        /// <summary>
        /// Sends one request and never throws. Null: no answer came, whatever the reason. It follows no
        /// redirect: our API sends none, and the licence token must not go anywhere else.
        /// </summary>
        Task<HttpAnswer?> Send(HttpRequest request);
    }

    internal sealed class HttpRequest
    {
        public HttpRequest(string method, string url, int timeoutSeconds, byte[]? body = null)
        {
            Method = method;
            Url = url;
            TimeoutSeconds = timeoutSeconds;
            Body = body;
        }

        public string Method { get; }

        public string Url { get; }

        public int TimeoutSeconds { get; }

        public byte[]? Body { get; }

        /// <summary>All but <c>Content-Length</c>, which the engine takes from the body.</summary>
        public List<KeyValuePair<string, string>> Headers { get; } =
            new List<KeyValuePair<string, string>>();

        public void Header(string name, string value) =>
            Headers.Add(new KeyValuePair<string, string>(name, value));
    }

    internal sealed class HttpAnswer
    {
        public HttpAnswer(int status, byte[] body, string? date, string? retryAfter)
        {
            Status = status;
            Body = body;
            Date = date;
            RetryAfter = retryAfter;
        }

        public int Status { get; }

        public byte[] Body { get; }

        /// <summary>The header <c>Date</c>.</summary>
        public string? Date { get; }

        /// <summary>The header <c>Retry-After</c>.</summary>
        public string? RetryAfter { get; }

        public bool Ok => Status >= 200 && Status < 300;
    }
}
