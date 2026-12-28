#nullable enable
using System.Collections.Generic;
using System.Threading.Tasks;

namespace StreamerPaySdk.Core
{
    /// <summary>Another version that the player can have.</summary>
    internal sealed class Offer
    {
        public Offer(string version, string channel, bool required, string notes)
        {
            Version = version;
            Channel = channel;
            Required = required;
            Notes = notes;
        }

        public string Version { get; }

        /// <summary>The channel it is on.</summary>
        public string Channel { get; }

        /// <summary>
        /// The running version is no longer supported, or every player has to update. Then they cannot
        /// play this one (Game Licence 6.4).
        /// </summary>
        public bool Required { get; }

        public string Notes { get; }
    }

    /// <summary>What came of the player's wish to download it.</summary>
    internal enum DownloadState
    {
        None,
        Asking,
        Opened,
        Failed,
    }

    /// <summary>
    /// Looks for another version (plan 8.4). Whatever goes wrong here, the running one stays.
    /// </summary>
    internal sealed class Updates
    {
        private const double CheckEvery = 6 * 3600;

        private readonly GameConfig _config;
        private readonly IDevice _device;
        private readonly Background _background;
        private readonly Licence _licence;
        private readonly Store _store;
        private readonly Errand _check;

        /// <summary>
        /// The licence token under which the server did not let this build follow its own channel.
        /// </summary>
        private string? _turnedAway;

        public Updates(GameConfig config, IDevice device, Background background, Licence licence, Store store)
        {
            _config = config;
            _device = device;
            _background = background;
            _licence = licence;
            _store = store;
            _check = new Errand(device, background);
        }

        /// <summary>The version to offer. It can be older than the running one: that is a rollback.</summary>
        public Offer? Offer { get; private set; }

        public DownloadState Download { get; private set; }

        /// <summary>
        /// The channel to ask for: the build's own, for as long as its licence may follow that. The build
        /// of a playtest that is over, or of an early release that somebody no longer wants, goes on
        /// with <c>stable</c>. Otherwise no update would reach it any more.
        /// </summary>
        private string Channel
        {
            get
            {
                var claims = _licence.Claims;
                var over = _config.Channel == "playtest" && claims?.Kind != "playtest";
                return over || (claims != null && _turnedAway == claims.Id) ? "stable" : _config.Channel;
            }
        }

        public void Update()
        {
            if (_licence.Holds && _check.Ready) _check.Attempt(Check);
        }

        private async Task<Answer> Check()
        {
            var channel = Channel;
            var request = new Request(_config.Game);
            request.Query.Add(new KeyValuePair<string, string>("platform", _config.Platform));
            request.Query.Add(new KeyValuePair<string, string>("channel", channel));
            request.Query.Add(new KeyValuePair<string, string>("version", _config.Version));
            var answer = await _licence.Send(GameApi.GetManifest, request);
            if (answer.Body is { } signed)
            {
                var sequences = _store.Queue.ManifestSequences;
                var manifest = ReleaseManifest.Accept(
                    signed,
                    _config.ReleaseKeys,
                    _config.Game,
                    _config.Platform,
                    channel,
                    _device.Now,
                    sequences.TryGetValue(channel, out var last) ? last : (double?)null);
                if (manifest != null)
                {
                    Consider(manifest);
                    sequences[channel] = manifest.Sequence;
                    _store.Save();
                }

                _check.Rest(CheckEvery);
            }
            else if (answer.Code == "wrong_licence_kind" && channel != "stable")
            {
                _turnedAway = _licence.Claims?.Id;
                return Answer.Done;
            }

            return answer;
        }

        /// <summary>Whether this is a release to offer.</summary>
        private void Consider(ReleaseManifest manifest)
        {
            var order = Versions.Compare(manifest.Version, _config.Version);
            // Another channel has not come as far as this build yet. That is no reason to go back.
            if (manifest.Version == _config.Version || (manifest.Channel != _config.Channel && order <= 0))
            {
                Offer = null;
                return;
            }

            if (Offer?.Version != manifest.Version) Download = DownloadState.None;
            var unsupported = Versions.Compare(_config.Version, manifest.MinSupported) < 0;
            Offer = new Offer(manifest.Version, manifest.Channel, manifest.Required || unsupported, manifest.Notes);
        }

        /// <summary>
        /// The player chose "Download". The browser gets the file, and the system checks it there.
        /// </summary>
        public void Fetch()
        {
            if (!(Offer is { } offer) || Download == DownloadState.Asking) return;
            Download = DownloadState.Failed;
            if (!_licence.Holds || !_device.Network) return;
            Download = DownloadState.Asking;
            var body = new JsonObject
            {
                ["platform"] = _config.Platform,
                ["channel"] = offer.Channel,
                ["version"] = offer.Version,
            };
            var request = new Request(_config.Game, body, Request.NewId());
            _background.Run(async () =>
            {
                var answer = await _licence.Send(GameApi.CreateDownload, request);
                // An address of another kind could start a program on the device.
                var opens = answer.Body?.Url.Scheme == _config.Scheme;
                Download = opens ? DownloadState.Opened : DownloadState.Failed;
                if (opens) _device.OpenUrl(answer.Body!.Url.OriginalString);
                // Another release has taken its place.
                if (answer.Code == "release_not_found") _check.Rest(0);
            });
        }
    }
}
