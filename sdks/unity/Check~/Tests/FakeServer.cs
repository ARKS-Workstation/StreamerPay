using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using StreamerPaySdk.Conformance;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>
    /// A server that says what a test tells it to, at once. Nobody answers what it was told nothing
    /// about. The conformance suite has the one that keeps the rules.
    /// </summary>
    internal sealed class FakeServer : IHttp
    {
        private readonly Dictionary<string, Func<JsonObject, HttpAnswer?>> _answers =
            new Dictionary<string, Func<JsonObject, HttpAnswer?>>();

        /// <summary>The requests that have to wait for their answer.</summary>
        private readonly List<Action> _held = new List<Action>();
        private string? _holds;

        /// <summary>The requests that came, such as <c>token</c> or <c>horror/manifest</c>.</summary>
        public List<string> Asked { get; } = new List<string>();

        public FakeServer Says(string path, Func<JsonObject, JsonObject> answer)
        {
            _answers[path] = body => new HttpAnswer(200, Json.Bytes(answer(body)), null, null);
            return this;
        }

        public FakeServer Refuses(string path, string code, int status = 400)
        {
            var body = new JsonObject { ["error"] = new JsonObject { ["code"] = code, ["message"] = "", ["requestId"] = "" } };
            _answers[path] = _ => new HttpAnswer(status, Json.Bytes(body), null, null);
            return this;
        }

        public FakeServer Silent(string path)
        {
            _answers.Remove(path);
            return this;
        }

        /// <summary>From now on, an answer to this comes only with <see cref="LetGo"/>.</summary>
        public void Holds(string path) => _holds = path;

        /// <summary>Gives the answers that are due by now.</summary>
        public void LetGo()
        {
            _holds = null;
            foreach (var answer in _held) answer();
            _held.Clear();
        }

        public int Times(string path) => Asked.Count(one => one == path);

        public Task<HttpAnswer?> Send(HttpRequest request)
        {
            var path = new Uri(request.Url).AbsolutePath.Replace("/v1/game/", "");
            Asked.Add(path);
            var body = request.Body != null && Json.TryRead(request.Body, out var value) ? (JsonObject)value! : new JsonObject();
            HttpAnswer? Answer() => _answers.TryGetValue(path, out var say) ? say(body) : null;
            if (path != _holds) return Task.FromResult(Answer());
            var settled = new TaskCompletionSource<HttpAnswer?>();
            _held.Add(() => settled.SetResult(Answer()));
            return settled.Task;
        }
    }

    /// <summary>A computer with the game on it, and somebody who plays it.</summary>
    internal sealed class Computer : IDisposable
    {
        public const string Token = "token";
        public const string Codes = "device-codes";
        public const string Refresh = "token/refresh";
        public const string Manifest = "horror/manifest";
        public const string Downloads = "horror/downloads";
        public const string Badge = "creator-badge";
        private const long Start = 1_803_902_400_000;
        private const long Day = 24 * 3600;

        private readonly string _path = Path.Combine(Path.GetTempPath(), "streamerpay-tests", Path.GetRandomFileName());

        private readonly ISafe? _safe;

        public Computer(string version = "1.2.0", ISafe? safe = null)
        {
            Version = version;
            _safe = safe;
            Device = new TestDevice(Server, new Vault(new Folder(_path), safe), () => { }) { Now = Start };
            Client = null!;
            Front = null!;
            Launch();
        }

        public string Version { get; }

        public FakeServer Server { get; } = new FakeServer();

        public TestDevice Device { get; }

        public GameClient Client { get; private set; }

        public Front Front { get; private set; }

        public string? Title => Front.Page?.Title;

        public string Buttons => string.Join(" | ", Front.Page?.Buttons.Select(one => one.Label) ?? Array.Empty<string>());

        /// <summary>The player quits and starts the game again.</summary>
        public Computer Restart()
        {
            Client.Quit();
            Launch();
            return this;
        }

        /// <summary>
        /// Starts the game, and leaves the first frame to the test. If it was running, it has crashed.
        /// </summary>
        public void Launch()
        {
            PublicKey[] Keys(string purpose) => new[] { TestKeys.Public($"TEST-{purpose}-current"), TestKeys.Public($"TEST-{purpose}-next") };
            var config = new GameConfig(
                "http://127.0.0.1:4010",
                "horror",
                "windows",
                "stable",
                Version,
                "streamerpay-test",
                Keys("licence"),
                Keys("release"),
                development: true);
            Device.Vault = new Vault(new Folder(_path), _safe);
            Client = new GameClient(config, Device);
            Front = new Front(Client, Device, "F8");
        }

        /// <summary>Time goes by, a frame each second.</summary>
        public void Wait(double seconds = 1)
        {
            Front.Update();
            for (var left = seconds; left > 0; left -= 1)
            {
                Device.Pass(Math.Min(left, 1));
                Front.Update();
            }

            if (Device.Fault != null) throw new InvalidOperationException("The SDK has a fault", Device.Fault);
        }

        /// <summary>The player goes to the button with this label and presses it.</summary>
        public void Press(string label)
        {
            Wait();
            var labels = Front.Page!.Buttons.Select(one => one.Label).ToList();
            var button = labels.IndexOf(label);
            if (button < 0) throw new InvalidOperationException($"There is no \"{label}\" on \"{Title}\", only {Buttons}");
            while (Front.Focus > button) Front.Move(-1);
            while (Front.Focus < button) Front.Move(1);
            Front.Confirm();
            Front.Update();
        }

        public Computer ServerGivesCodes()
        {
            Server.Says(Codes, _ => new JsonObject
            {
                ["device_code"] = "example.device.code",
                ["user_code"] = "WDJBMJHT",
                ["verification_uri"] = "http://127.0.0.1:4010/activate",
                ["expires_in"] = 900,
                ["interval"] = 5,
                ["eula"] = new JsonObject { ["version"] = "1.2.0", ["url"] = "http://127.0.0.1:4010/terms/game-licence" },
            }).Refuses(Token, "authorization_pending");
            return this;
        }

        public JsonObject Tokens(JsonObject body, string kind = "purchase", double days = 30)
        {
            var now = Start / 1000;
            return new JsonObject
            {
                ["token_type"] = "Bearer",
                ["licence_token"] = TestKeys.Licence(body.Text("install_id")!, kind, now, now + (long)(days * Day)),
                ["expires_in"] = 30 * Day,
                ["refresh_token"] = "example.refresh." + Server.Asked.Count,
            };
        }

        /// <summary>The game has been activated some time ago.</summary>
        public Computer HasLicence(string kind = "purchase", double days = 30)
        {
            var file = Device.Vault.ReadLicence();
            var tokens = Tokens(new JsonObject { ["install_id"] = file.InstallId }, kind, days);
            file.LicenceToken = tokens.Text("licence_token");
            file.RefreshToken = tokens.Text("refresh_token");
            Device.Vault.WriteLicence(file);
            return Restart();
        }

        public Computer ServerPublishes(string version, bool required = false, string notes = "The door opens again.")
        {
            Server.Says(Manifest, _ => TestKeys.Manifest(new JsonObject
            {
                ["game"] = "horror",
                ["platform"] = "windows",
                ["channel"] = "stable",
                ["version"] = version,
                ["required"] = required,
                ["min_supported"] = "1.0.0",
                ["size"] = 5368709120,
                ["notes"] = notes,
                ["sha256"] = new string('a', 64),
                ["issued_at"] = "2027-02-28T09:00:00Z",
                ["expires_at"] = "2027-12-28T09:00:00Z",
                ["manifest_seq"] = 2,
            }));
            return this;
        }

        public Computer ServerHasDownload(string url = "http://127.0.0.1:4010/file")
        {
            Server.Says(Downloads, _ => new JsonObject
            {
                ["url"] = url,
                ["expires_at"] = "2027-03-01T12:15:00Z",
                ["file_name"] = "game.zip",
                ["size"] = 5368709120,
                ["sha256"] = new string('a', 64),
            });
            return this;
        }

        public Computer ServerHasBadge(bool enabled = true)
        {
            Server.Says(Badge, _ => new JsonObject
            {
                ["enabled"] = enabled,
                ["text"] = "Code MAYA - streamerpay.example",
                ["label"] = "Code",
                ["code"] = "MAYA",
                ["site"] = "streamerpay.example",
                ["tag"] = "AFFILIATE",
                ["position"] = null,
                ["size"] = "M",
                ["opacity"] = 90,
                ["sale_flash"] = false,
            });
            return this;
        }

        public void Dispose()
        {
            if (Directory.Exists(_path)) Directory.Delete(_path, recursive: true);
        }
    }
}
