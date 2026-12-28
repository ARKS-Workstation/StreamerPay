#nullable enable
using System.Threading.Tasks;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// The badge of a creator copy (plan 9.6, P15). Its words come from the server, all of them.
    /// </summary>
    internal sealed class Badge
    {
        private readonly Licence _licence;
        private readonly Store _store;
        private readonly Errand _settings;
        private readonly Errand _sales;

        /// <summary>
        /// The licence token the settings were read with: a new one means to read them again.
        /// </summary>
        private string? _readWith;
        private string? _cursor;
        private bool _flashed;

        public Badge(IDevice device, Background background, Licence licence, Store store)
        {
            _licence = licence;
            _store = store;
            _settings = new Errand(device, background);
            _sales = new Errand(device, background);
        }

        /// <summary>False in a cutscene.</summary>
        public bool Visible { get; set; } = true;

        /// <summary>The streamer has hidden it with its key, until the game ends.</summary>
        public bool HiddenByPlayer { get; set; }

        /// <summary>True while the game's own option for less motion or flashing is on.</summary>
        public bool Calm { get; set; }

        /// <summary>Whether this copy has a badge that is switched on.</summary>
        public bool Exists => _licence.Claims?.IsCreator == true && _store.Queue.Badge?.Enabled == true;

        /// <summary>What to show now, if anything.</summary>
        public BadgeSettings? Shown(bool playing) =>
            playing && Visible && !HiddenByPlayer && Exists ? _store.Queue.Badge : null;

        /// <summary>Whether it has flashed since the last time somebody asked.</summary>
        public bool TakeFlash()
        {
            var flashed = _flashed;
            _flashed = false;
            return flashed;
        }

        public void Update(bool playing)
        {
            if (_licence.Claims?.IsCreator != true || !_licence.Holds) return;
            if (_readWith != _licence.Claims.Id && _settings.Ready) _settings.Attempt(ReadSettings);
            if (!Calm && Shown(playing)?.SaleFlash == true && _sales.Ready) _sales.Attempt(AskForSales);
        }

        private async Task<Answer> ReadSettings()
        {
            var token = _licence.Claims?.Id;
            var answer = await _licence.Send(GameApi.GetCreatorBadge, new Request());
            if (answer.Ok)
            {
                _readWith = token;
                _store.Queue.Badge = answer.Body;
                _store.Save();
            }
            else if (!answer.Again && answer.Code != "licence_suspended")
            {
                // The streamer has left, and their badge goes with that (Creator Terms 30.3).
                _store.Queue.Badge = null;
                _store.Save();
            }

            return answer;
        }

        private async Task<Answer> AskForSales()
        {
            var request = new Request();
            if (_cursor != null) request.Query.Add(new System.Collections.Generic.KeyValuePair<string, string>("since", _cursor));
            var answer = await _licence.Send(GameApi.GetCreatorBadgeEvents, request);
            if (answer.Body is { } sales)
            {
                _cursor = sales.Cursor;
                // The option may have been switched on while the question was under way.
                _flashed |= sales.Any && !Calm;
                _sales.Rest(sales.Interval);
            }

            return answer;
        }
    }
}
