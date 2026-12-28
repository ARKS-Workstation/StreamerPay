#nullable enable
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Conformance
{
    /// <summary>
    /// A device whose clocks somebody else moves. Its HTTP client and its files are real ones, so that a
    /// run in the engine tries out those of the engine.
    /// </summary>
    internal sealed class TestDevice : IDevice
    {
        private readonly IHttp _http;
        private readonly Action _wipe;

        /// <param name="http">What carries the requests.</param>
        /// <param name="vault">Where the game stores things.</param>
        /// <param name="wipe">Deletes all that it has stored.</param>
        public TestDevice(IHttp http, Vault vault, Action wipe)
        {
            _http = http;
            _wipe = wipe;
            Vault = vault;
            Http = new Wire(this);
        }

        public long Now { get; set; }

        public double Uptime { get; private set; }

        public bool Network { get; set; } = true;

        public string Name => "Conformance device";

        public byte[] LastLog { get; set; } = Array.Empty<byte>();

        public string Home => "/home/conformance";

        public IHttp Http { get; }

        public Vault Vault { get; set; }

        /// <summary>The addresses it opened since the last command.</summary>
        public List<object?> Opened { get; } = new List<object?>();

        /// <summary>A fault that the SDK has caught, so that the game could go on.</summary>
        public Exception? Fault { get; set; }

        public void OpenUrl(string url) => Opened.Add(url);

        public void Report(Exception fault) => Fault ??= fault;

        public void Pass(double seconds)
        {
            Now += (long)(seconds * 1000);
            Uptime += seconds;
        }

        /// <summary>The game was uninstalled, and installed again.</summary>
        public void Wipe()
        {
            _wipe();
            LastLog = Array.Empty<byte>();
        }

        /// <summary>Without a network, every request fails at once.</summary>
        private sealed class Wire : IHttp
        {
            private readonly TestDevice _device;

            public Wire(TestDevice device)
            {
                _device = device;
            }

            public Task<HttpAnswer?> Send(HttpRequest request) =>
                _device.Network ? _device._http.Send(request) : Task.FromResult<HttpAnswer?>(null);
        }
    }

    /// <summary>
    /// A game without a picture: it picks up its commands at the runner of the conformance suite and
    /// carries them out, until it is told that the run is over (<c>sdks/conformance/src/control.ts</c>).
    /// </summary>
    internal sealed class ControlPlayer
    {
        /// <summary>The runner says that the clock moves on in steps of 5 seconds or less.</summary>
        private const double Frame = 5;

        /// <summary>The runner answers when it has the next command.</summary>
        private const int PatienceSeconds = 600;

        private readonly string _runner;
        private readonly IHttp _http;
        private readonly TestDevice _device;
        private GameClient? _game;

        public ControlPlayer(string runner, IHttp http, TestDevice device)
        {
            _runner = runner.TrimEnd('/');
            _http = http;
            _device = device;
        }

        public async Task Run()
        {
            var answer = new JsonObject();
            for (;;)
            {
                var command = await Ask(answer);
                if (command.Text("do") == "finish") return;
                answer = new JsonObject { ["id"] = command.Number("id") };
                try
                {
                    await CarryOut(command);
                    if (_device.Fault != null) answer["error"] = _device.Fault.ToString();
                    else answer["screen"] = Screen();
                }
                catch (Exception fault)
                {
                    answer["error"] = fault.ToString();
                }

                _device.Fault = null;
                _device.Opened.Clear();
            }
        }

        private async Task<JsonObject> Ask(JsonObject answer)
        {
            var request = new HttpRequest("POST", _runner + "/control", PatienceSeconds, Json.Bytes(answer));
            request.Header("Content-Type", "application/json");
            var given = await _http.Send(request);
            if (given?.Ok == true && Json.TryRead(given.Body, out var command) && command is JsonObject read) return read;
            throw new InvalidOperationException($"The runner at {_runner} gives no command. Is it running?");
        }

        private async Task CarryOut(JsonObject command)
        {
            var what = command.Text("do");
            if (what == "launch")
            {
                await Launch(command);
                return;
            }

            var game = _game;
            if (game == null) return;
            switch (what)
            {
                case "crash":
                    _device.LastLog = System.Text.Encoding.UTF8.GetBytes(command.Text("log")!);
                    _game = null;
                    return;
                case "quit":
                    game.Quit();
                    await game.Idle();
                    _game = null;
                    return;
                case "network":
                    _device.Network = command.Flag("up") == true;
                    break;
                case "wait":
                    for (var left = command.Number("seconds")!.Value; left > 0; left -= Frame)
                    {
                        _device.Pass(Math.Min(Frame, left));
                        await Settle(game);
                    }

                    break;
                case "sleep":
                    _device.Pass(command.Number("seconds")!.Value);
                    break;
                case "set_clock":
                    _device.Now = Moment.Read(command.Text("now"))!.Value;
                    break;
                case "activate":
                    game.Licence.Activate();
                    break;
                case "accept_eula":
                    game.Licence.AcceptEula();
                    break;
                case "play":
                    game.Play();
                    break;
                case "chapter":
                    game.Chapters.Reach(command.Text("chapter_id")!);
                    break;
                case "download":
                    game.Updates.Fetch();
                    break;
                case "send_crash_log":
                    game.Crashes.Answer(command.Flag("yes") == true);
                    break;
                case "show_badge":
                    game.Badge.Visible = command.Flag("visible") == true;
                    break;
                case "reduce_flashing":
                    game.Badge.Calm = command.Flag("on") == true;
                    break;
                default:
                    throw new InvalidOperationException($"This sample does not know the command {what}.");
            }

            await Settle(game);
        }

        private async Task Launch(JsonObject command)
        {
            if (command.Flag("fresh") == true) _device.Wipe();
            _device.Now = Moment.Read(command.Text("now"))!.Value;
            _device.Network = command.Flag("network") == true;
            var config = command.Object("config")!;
            var game = new GameClient(
                new GameConfig(
                    config.Text("api")!,
                    config.Text("game")!,
                    config.Text("platform")!,
                    config.Text("channel")!,
                    config.Text("version")!,
                    config.Text("issuer")!,
                    Keys(config.List("licence_keys")!),
                    Keys(config.List("release_keys")!),
                    development: true),
                _device);
            _game = game;
            game.Update();
            if (command.Flag("at_once") != true) await Settle(game);
        }

        private static List<PublicKey> Keys(List<object?> given)
        {
            var keys = new List<PublicKey>();
            foreach (var one in given)
            {
                var key = (JsonObject)one!;
                keys.Add(new PublicKey(key.Text("kid")!, key.Text("n")!, key.Text("e")!));
            }

            return keys;
        }

        /// <summary>Runs frames until there is nothing left to do at this time.</summary>
        private static async Task Settle(GameClient game)
        {
            game.Update();
            while (game.Busy)
            {
                await game.Idle();
                game.Update();
            }
        }

        /// <summary>What the player sees, as the runner wants to know it (<c>Screen</c>).</summary>
        private JsonObject Screen()
        {
            var (licence, updates) = (_game?.Licence, _game?.Updates);
            var (claims, eula, codes) = (licence?.Claims, licence?.Eula, licence?.Codes);
            var (offer, badge) = (updates?.Offer, _game?.ShownBadge);
            return new JsonObject
            {
                ["may_play"] = _game?.MayPlay == true,
                ["licence"] = claims == null ? null : new JsonObject { ["id"] = claims.Id, ["kind"] = claims.Kind },
                ["eula"] = eula == null ? null : new JsonObject { ["version"] = eula.Version, ["url"] = eula.Url },
                ["activation"] = codes == null
                    ? null
                    : new JsonObject { ["user_code"] = codes.UserCode, ["verification_uri"] = codes.Page },
                ["go_online"] = licence?.GoOnline == true,
                ["licence_over"] = licence?.Over == true,
                ["update"] = offer == null
                    ? null
                    : new JsonObject
                    {
                        ["version"] = offer.Version,
                        ["required"] = offer.Required,
                        ["notes"] = offer.Notes,
                    },
                ["opened"] = new List<object?>(_device.Opened),
                ["asks_for_crash_log"] = _game?.Crashes.Asks == true,
                ["badge"] = badge == null
                    ? null
                    : new JsonObject
                    {
                        ["text"] = badge.Text,
                        ["tag"] = badge.Tag,
                        ["flashed"] = _game!.Badge.TakeFlash(),
                    },
            };
        }
    }
}
