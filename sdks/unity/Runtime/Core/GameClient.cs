#nullable enable
using System.Threading.Tasks;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// All that the SDK does, without an engine (plan 8.6). It is a port of the reference client in
    /// <c>sdks/conformance/reference</c>, file by file. A game makes one when it starts and calls
    /// <see cref="Update"/> in every frame. Nothing here makes the game wait: requests run in the
    /// background, on the game's own thread, and what they bring shows afterwards.
    /// </summary>
    internal sealed class GameClient
    {
        private readonly Background _background;

        public GameClient(GameConfig config, IDevice device)
        {
            _background = new Background(device.Report);
            var store = new Store(device.Vault);
            var server = new Server(config.Api, device);
            Config = config;
            Licence = new Licence(config, device, _background, server, () => Playtime?.Playing == true);
            Updates = new Updates(config, device, _background, Licence, store);
            Playtime = new Playtime(config, device, _background, server, Licence, store);
            Crashes = new Crashes(config, device, _background, server, Licence, store);
            Chapters = new Chapters(device, _background, Licence, store);
            Badge = new Badge(device, _background, Licence, store);
        }

        public GameConfig Config { get; }

        public Licence Licence { get; }

        public Updates Updates { get; }

        public Playtime Playtime { get; }

        public Crashes Crashes { get; }

        public Chapters Chapters { get; }

        public Badge Badge { get; }

        /// <summary>Whether the player can play on this device now.</summary>
        public bool MayPlay => Licence.MayPlay && Updates.Offer?.Required != true;

        /// <summary>The badge to show now, if any.</summary>
        public BadgeSettings? ShownBadge => Badge.Shown(Playtime.Playing);

        /// <summary>Whether a request is on its way.</summary>
        public bool Busy => _background.Busy;

        /// <summary>Settles when none is.</summary>
        public Task Idle() => _background.Idle();

        public void Update()
        {
            Licence.Update();
            Updates.Update();
            Playtime.Update();
            Chapters.Update();
            Crashes.Update();
            Badge.Update(Playtime.Playing);
        }

        public void Play()
        {
            if (MayPlay) Playtime.Play();
        }

        /// <summary>The player quits. A game gives <see cref="Idle"/> a second or two after this.</summary>
        public void Quit()
        {
            Playtime.Stop();
            Crashes.Quit();
        }
    }
}
