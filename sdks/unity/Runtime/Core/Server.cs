#nullable enable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Threading.Tasks;

namespace StreamerPaySdk.Core
{
    /// <summary>What came of a request.</summary>
    internal class Answer
    {
        /// <summary>For a task that knows by itself when it is due again.</summary>
        public static readonly Answer Done = new Answer(true, null, false, 0);

        /// <summary>What a try that got no answer comes to.</summary>
        public static readonly Answer Nobody = new Answer(false, null, true, 0);

        protected Answer(bool ok, string? code, bool again, double retryAfterSeconds)
        {
            Ok = ok;
            Code = code;
            Again = again;
            RetryAfterSeconds = retryAfterSeconds;
        }

        public bool Ok { get; }

        /// <summary>The contract's code for what went wrong. Null if the server did not say.</summary>
        public string? Code { get; }

        /// <summary>
        /// The server did not get to say yes or no, so the same request may go out again after a while.
        /// If not, only the code says what to do.
        /// </summary>
        public bool Again { get; }

        public double RetryAfterSeconds { get; }
    }

    internal sealed class Answer<TBody> : Answer
        where TBody : class
    {
        public static new readonly Answer<TBody> Nobody = new Answer<TBody>(null, true, 0);

        public Answer(TBody body)
            : base(true, null, false, 0)
        {
            Body = body;
        }

        public Answer(string? code, bool again, double retryAfterSeconds)
            : base(false, code, again, retryAfterSeconds)
        {
        }

        /// <summary>Null unless it is <c>Ok</c>.</summary>
        public TBody? Body { get; }
    }

    internal sealed class Request
    {
        public Request(string? id = null, JsonObject? body = null, string? key = null)
        {
            Id = id;
            Body = body;
            Key = key;
        }

        /// <summary>Of the game or the session, for the path.</summary>
        public string? Id { get; }

        public JsonObject? Body { get; }

        /// <summary>The <c>Idempotency-Key</c>.</summary>
        public string? Key { get; }

        public List<KeyValuePair<string, string>> Query { get; } = new List<KeyValuePair<string, string>>();

        /// <summary>A random UUID, for everything that needs an ID of its own.</summary>
        public static string NewId() => Guid.NewGuid().ToString("D", CultureInfo.InvariantCulture);
    }

    /// <summary>Our server, as a game knows it: where it is, and what time it is there.</summary>
    internal sealed class Server
    {
        private const int TimeoutSeconds = 10;

        /// <summary>
        /// The header has whole seconds, and an answer takes a while. Steps smaller than this are none.
        /// </summary>
        private const double SmallStep = 15_000;

        private readonly string _api;
        private readonly IDevice _device;

        /// <summary>What the clock showed when the uptime began.</summary>
        private double _zero;

        public Server(string api, IDevice device)
        {
            _api = api;
            _device = device;
            _zero = device.Now - device.Uptime * 1000;
        }

        /// <summary>
        /// How far our clock was ahead of the device's when the game started, in milliseconds. Null
        /// until the server has answered for the first time in this run.
        /// </summary>
        public long? Ahead { get; private set; }

        /// <summary>
        /// The time by our clock, or by the device's while we have not answered yet. The player can set
        /// that one, so it is read once, at the start. From there on the uptime counts.
        /// </summary>
        public long Now => At(_device.Uptime);

        /// <summary>What time it was at this uptime.</summary>
        public long At(double uptime) => (long)(_zero + uptime * 1000);

        private void Says(string? date)
        {
            if (!(Moment.ReadHeader(date) is { } said)) return;
            var step = said - Now;
            var wrong = Math.Abs(step) >= SmallStep;
            if (wrong) _zero += step;
            Ahead ??= wrong ? step : 0;
        }

        /// <summary>Sends one request, and says what came of it. It never throws.</summary>
        public async Task<Answer<TBody>> Call<TBody>(
            Operation<TBody> operation,
            Request request,
            string? licence = null)
            where TBody : class
        {
            var body = request.Body == null ? null : Json.Bytes(request.Body);
            var sent = new HttpRequest(operation.Method, Address(operation.Path, request), TimeoutSeconds, body);
            if (body != null) sent.Header("Content-Type", "application/json");
            if (request.Key != null) sent.Header("Idempotency-Key", request.Key);
            if (licence != null) sent.Header("Authorization", "Bearer " + licence);

            var answer = await _device.Http.Send(sent);
            // Whoever stands between us and the server may answer too, with whatever they like.
            if (answer == null || !Json.TryRead(answer.Body, out var value)) return Answer<TBody>.Nobody;
            if (!(value is JsonObject said)) return Answer<TBody>.Nobody;
            if (answer.Ok)
            {
                var read = operation.Read(said);
                if (read == null) return Answer<TBody>.Nobody;
                Says(answer.Date);
                return new Answer<TBody>(read);
            }

            var code = said.Object("error")?.Text("code");
            if (code == null) return Answer<TBody>.Nobody;
            Says(answer.Date);
            var again = answer.Status >= 500 || answer.Status == 429 || code == "idempotency_in_progress";
            return new Answer<TBody>(code, again, Seconds(answer.RetryAfter));
        }

        private string Address(string path, Request request)
        {
            var address = new StringBuilder(_api);
            address.Append(request.Id == null ? path : path.Replace("{}", Uri.EscapeDataString(request.Id)));
            var separator = '?';
            foreach (var part in request.Query)
            {
                address.Append(separator).Append(part.Key).Append('=').Append(Uri.EscapeDataString(part.Value));
                separator = '&';
            }

            return address.ToString();
        }

        private static double Seconds(string? retryAfter)
        {
            const NumberStyles style = NumberStyles.None;
            return int.TryParse(retryAfter, style, CultureInfo.InvariantCulture, out var seconds) ? seconds : 0;
        }
    }

    /// <summary>What happens in the background. The game never waits for it, except when it quits.</summary>
    internal sealed class Background
    {
        private readonly Action<Exception> _report;
        private int _running;
        private TaskCompletionSource<bool>? _idle;

        public Background(Action<Exception> report)
        {
            _report = report;
        }

        public bool Busy => _running > 0;

        public void Run(Func<Task> work) => _ = See(work);

        /// <summary>Settles when nothing is under way any more.</summary>
        public Task Idle() => Busy ? (_idle ??= new TaskCompletionSource<bool>()).Task : Task.CompletedTask;

        private async Task See(Func<Task> work)
        {
            _running += 1;
            try
            {
                await work();
            }
            catch (Exception fault)
            {
                // A fault of the SDK is no reason to disturb the game.
                _report(fault);
            }

            _running -= 1;
            if (_running > 0 || _idle == null) return;
            var idle = _idle;
            _idle = null;
            idle.SetResult(true);
        }
    }

    /// <summary>
    /// Something that is done over the net, one try at a time. When a try fails it waits: 2 seconds,
    /// then twice as long each time, up to 5 minutes, and never less than <c>Retry-After</c>. When the
    /// server says no, it does not ask again soon.
    /// </summary>
    internal sealed class Errand
    {
        private const double LongestWait = 300;
        private const double AfterANo = 3600;

        private static readonly Random Dice = new Random();

        private readonly IDevice _device;
        private readonly Background _background;
        private bool _running;
        private double _notBefore;

        public Errand(IDevice device, Background background)
        {
            _device = device;
            _background = background;
        }

        /// <summary>How many tries in a row got no answer.</summary>
        public int Failures { get; private set; }

        /// <summary>
        /// Whether it can try now: there is a network, no try is on its way, and the last wait is over.
        /// </summary>
        public bool Ready => !_running && _device.Uptime >= _notBefore && _device.Network;

        public void Attempt(Func<Task<Answer>> work)
        {
            if (!Ready) return;
            _running = true;
            _background.Run(async () =>
            {
                var answer = Answer.Nobody;
                try
                {
                    answer = await work();
                }
                finally
                {
                    _running = false;
                    Settle(answer);
                }
            });
        }

        private void Settle(Answer answer)
        {
            if (answer.Again && !answer.Ok)
            {
                Failures += 1;
                // Not all of them at the same moment, when a server comes back.
                var wait = Math.Min(Math.Pow(2, Failures), LongestWait) * (0.9 + Dice.NextDouble() / 10);
                Rest(Math.Max(wait, answer.RetryAfterSeconds));
                return;
            }

            Failures = 0;
            if (!answer.Ok) Rest(AfterANo);
        }

        /// <summary>No try for so many seconds.</summary>
        public void Rest(double seconds) => _notBefore = _device.Uptime + seconds;

        /// <summary>The player does not want to wait. No less than two seconds, all the same.</summary>
        public void Hurry() => _notBefore = Math.Min(_notBefore, _device.Uptime + 2);
    }
}
