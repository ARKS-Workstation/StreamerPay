#nullable enable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using StreamerPaySdk.Core;
using UnityEngine;
using UnityEngine.Networking;

namespace StreamerPaySdk
{
    /// <summary>
    /// <c>UnityWebRequest</c>. The engine works on the requests beside the game. Here they are only looked
    /// at, once in each frame, so no frame ever waits. That also works while the game quits, when no
    /// coroutine runs any more.
    /// </summary>
    internal sealed class UnityHttp : IHttp
    {
        private readonly List<Carried> _carried = new List<Carried>();
        private bool _warned;

        public Task<HttpAnswer?> Send(HttpRequest request)
        {
            var web = new UnityWebRequest();
            try
            {
                web.url = request.Url;
                web.method = request.Method;
                web.downloadHandler = new DownloadHandlerBuffer();
                web.timeout = request.TimeoutSeconds;
                web.redirectLimit = 0;
                if (request.Body != null) web.uploadHandler = new UploadHandlerRaw(request.Body);
                foreach (var header in request.Headers) web.SetRequestHeader(header.Key, header.Value);
                web.SendWebRequest();
            }
            catch (Exception fault) when (fault is InvalidOperationException || fault is ArgumentException || fault is FormatException)
            {
                // The engine refuses plain HTTP, unless the Player settings allow it in development builds.
                if (!_warned) Debug.LogWarning($"StreamerPay: the engine sends no request: {fault.Message}");
                _warned = true;
                web.Dispose();
                return Task.FromResult<HttpAnswer?>(null);
            }

            var carried = new Carried(web);
            _carried.Add(carried);
            return carried.Settled.Task;
        }

        /// <summary>Hands on every answer that has come.</summary>
        public void Update()
        {
            var i = 0;
            while (i < _carried.Count)
            {
                var one = _carried[i];
                if (!one.Web.isDone)
                {
                    i += 1;
                    continue;
                }

                // First, because what goes on with the answer may send another request.
                _carried.RemoveAt(i);
                one.Settled.SetResult(Read(one.Web));
            }
        }

        private static HttpAnswer? Read(UnityWebRequest web)
        {
            using (web)
            {
                // A status such as 403 is an answer too, and the engine calls that an error of the protocol.
                var answered = web.result == UnityWebRequest.Result.Success || web.result == UnityWebRequest.Result.ProtocolError;
                if (!answered || web.responseCode == 0) return null;
                return new HttpAnswer(
                    (int)web.responseCode,
                    web.downloadHandler.data ?? Array.Empty<byte>(),
                    web.GetResponseHeader("Date"),
                    web.GetResponseHeader("Retry-After"));
            }
        }

        private sealed class Carried
        {
            public Carried(UnityWebRequest web)
            {
                Web = web;
            }

            public UnityWebRequest Web { get; }

            public TaskCompletionSource<HttpAnswer?> Settled { get; } = new TaskCompletionSource<HttpAnswer?>();
        }
    }
}
