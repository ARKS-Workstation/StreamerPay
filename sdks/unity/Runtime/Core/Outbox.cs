#nullable enable
using System;
using System.Threading.Tasks;

namespace StreamerPaySdk.Core
{
    /// <summary>A request, and what it holds as the device has it stored.</summary>
    internal sealed class Parcel<TContent>
    {
        public Parcel(Request request, TContent content)
        {
            Request = request;
            Content = content;
        }

        public Request Request { get; }

        public TContent Content { get; }
    }

    /// <summary>
    /// Sends what waits on the device, one request after another. Until a request has its answer, the
    /// very same one goes out again, with the same <c>Idempotency-Key</c>.
    /// </summary>
    internal sealed class Outbox<TAnswer, TContent>
        where TAnswer : class
    {
        private readonly Operation<TAnswer> _operation;
        private readonly Licence _licence;
        private readonly Func<Parcel<TContent>?> _next;
        private readonly Action<TContent, string?> _settle;
        private readonly Errand _errand;
        private Parcel<TContent>? _parcel;

        /// <param name="operation">What the parcels are sent with.</param>
        /// <param name="device">The device.</param>
        /// <param name="background">Where it happens.</param>
        /// <param name="licence">The licence they go out with.</param>
        /// <param name="next">The next parcel there is to send, or null.</param>
        /// <param name="settle">
        /// The server has answered this one: with nothing to complain of, or with this code.
        /// </param>
        public Outbox(
            Operation<TAnswer> operation,
            IDevice device,
            Background background,
            Licence licence,
            Func<Parcel<TContent>?> next,
            Action<TContent, string?> settle)
        {
            _operation = operation;
            _licence = licence;
            _next = next;
            _settle = settle;
            _errand = new Errand(device, background);
        }

        public void Update()
        {
            if (!_licence.Holds || !_errand.Ready) return;
            _parcel ??= _next();
            if (_parcel != null) _errand.Attempt(Send);
        }

        private async Task<Answer> Send()
        {
            var parcel = _parcel!;
            var answer = await _licence.Send(_operation, parcel.Request);
            if (answer.Ok || !answer.Again)
            {
                _parcel = null;
                _settle(parcel.Content, answer.Code);
            }

            return answer;
        }
    }
}
