using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using NUnit.Framework;
using StreamerPaySdk.Core;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.Networking;
using UnityEngine.UIElements;

namespace StreamerPaySdk.Tests
{
    /// <summary>
    /// The calls that a game makes, through the layer that stands between the engine and the core. The
    /// engine is a stand-in, so this shows that the parts fit together, and not that Unity does what its
    /// documentation says (M3a.35).
    /// </summary>
    internal sealed class HostTests
    {
        private string _path = "";
        private List<string> _asked = new List<string>();
        private string _kind = "purchase";
        private bool _approved;

        [SetUp]
        public void Install()
        {
            _path = Path.Combine(Path.GetTempPath(), "streamerpay-tests", Path.GetRandomFileName());
            Pretend.DataPath = _path;
            Pretend.LogPath = Path.Combine(_path, "Player.log");
            Pretend.Platform = RuntimePlatform.LinuxEditor;
            Pretend.DevelopmentBuild = true;
            Pretend.Server = Answer;
            _asked = new List<string>();
            _approved = false;
            _kind = "purchase";
            NewProcess();
        }

        [TearDown]
        public void Clear()
        {
            Pretend.Close();
            NewProcess();
            if (Directory.Exists(_path)) Directory.Delete(_path, recursive: true);
        }

        /// <summary>The SDK clears its own statics when a game starts, as in the Editor.</summary>
        private static void NewProcess()
        {
            Pretend.Restart();
            typeof(StreamerPay)
                .GetMethod("Reset", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)!
                .Invoke(null, null);
        }

        private static StreamerPaySettings Settings(string api = "http://127.0.0.1:4010")
        {
            StreamerPayKey Key(string id) => new StreamerPayKey(id, TestKeys.Public(id).Modulus);
            return new StreamerPaySettings
            {
                Api = api,
                Game = "horror",
                Issuer = "streamerpay-test",
                LicenceKeys = { Key("TEST-licence-current"), Key("TEST-licence-next") },
                ReleaseKeys = { Key("TEST-release-current"), Key("TEST-release-next") },
                BadgeCorner = BadgeCorner.TopRight,
            };
        }

        private (long, string)? Answer(UnityWebRequest web)
        {
            var path = new Uri(web.url).AbsolutePath.Replace("/v1/game/", "");
            _asked.Add(path);
            var body = web.uploadHandler?.data is { } sent && Json.TryRead(sent, out var value) ? (JsonObject)value! : new JsonObject();
            const string now = "2027-03-01T12:00:00Z";
            switch (path)
            {
                case "device-codes":
                    return (200, @"{""device_code"":""example.device.code"",""user_code"":""WDJBMJHT"",""verification_uri"":""http://127.0.0.1:4010/activate"",""expires_in"":900,""interval"":1,""eula"":{""version"":""1.2.0"",""url"":""http://127.0.0.1:4010/terms/game-licence""}}");
                case "token" when !_approved:
                    return (400, @"{""error"":{""code"":""authorization_pending""}}");
                case "token":
                case "token/refresh":
                    var from = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                    var licence = TestKeys.Licence(body.Text("install_id")!, _kind, from, from + 30 * 24 * 3600);
                    return (200, $@"{{""token_type"":""Bearer"",""licence_token"":""{licence}"",""expires_in"":2592000,""refresh_token"":""example.refresh.refresh""}}");
                case "sessions":
                    return (200, $@"{{""session_id"":""{body.Text("session_id")}"",""started_at"":""{now}"",""last_seq"":0,""ended_at"":null}}");
                case "creator-badge":
                    return (200, @"{""enabled"":true,""text"":""Code MAYA - streamerpay.example"",""label"":""Code"",""code"":""MAYA"",""site"":""streamerpay.example"",""tag"":""AFFILIATE"",""position"":null,""size"":""L"",""opacity"":85,""sale_flash"":false}");
                case string end when end.EndsWith("/end", StringComparison.Ordinal):
                    return (200, $@"{{""session_id"":""{end.Split('/')[1]}"",""started_at"":""{now}"",""last_seq"":0,""ended_at"":""{now}""}}");
                case string manifest when manifest.EndsWith("/manifest", StringComparison.Ordinal):
                    return (404, @"{""error"":{""code"":""release_not_found""}}");
                default:
                    return null;
            }
        }

        private static VisualElement Root => Everything.OfType<UIDocument>().Single().rootVisualElement;

        private static IEnumerable<Component> Everything =>
            (List<Component>)typeof(Pretend)
                .GetField("Components", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static)!
                .GetValue(null)!;

        private static VisualElement Find(string style)
        {
            IEnumerable<VisualElement> All(VisualElement one) => one.Children.SelectMany(All).Prepend(one);
            return All(Root).First(one => one.Has(style));
        }

        private static string Words(string style) => ((Label)Find(style)).text;

        private static bool IsShown(string style) => Find(style).style.display.value == DisplayStyle.Flex;

        /// <summary>Frames until this is so, by the real clock of the SDK.</summary>
        private static void Until(Func<bool> so, string what)
        {
            var clock = System.Diagnostics.Stopwatch.StartNew();
            while (!so())
            {
                if (clock.Elapsed.TotalSeconds > 10) Assert.Fail($"{what} does not happen. {string.Join("\n", Pretend.Logged)}");
                Pretend.Frame();
                Thread.Sleep(5);
            }
        }

        private static void Press(KeyCode key)
        {
            Thread.Sleep(550);
            Pretend.Down.Add(key);
            Pretend.Frame();
        }

        private void Activate()
        {
            Until(() => StreamerPay.ScreenOpen && Words("sp-title") == "Game Licence", "the agreement");
            Press(KeyCode.Return);
            _approved = true;
            Until(() => StreamerPay.IsReady, "the activation");
        }

        [Test]
        public void ANewInstallIsActivatedAndTheNextStartIsReadyAtOnce()
        {
            var ready = 0;
            StreamerPay.Ready += () => ready += 1;
            StreamerPay.Start(Settings());
            Until(() => StreamerPay.ScreenOpen && Words("sp-title") == "Game Licence", "the agreement");
            Assert.That(IsShown("sp-screen"), Is.True);
            Assert.That(IsShown("sp-code"), Is.False);
            Press(KeyCode.Return);
            Until(() => Words("sp-code") == "WDJB-MJHT", "the code");
            Assert.That(Words("sp-address"), Is.EqualTo("127.0.0.1:4010/activate"));
            Assert.That(Words("sp-glyph"), Is.EqualTo("Enter"));
            Pretend.Joystick = "DualSense Wireless Controller";
            Press(KeyCode.JoystickButton1);
            Assert.That(Pretend.Opened, Is.EqualTo(new[] { "http://127.0.0.1:4010/activate" }));
            Assert.That(Words("sp-glyph"), Is.EqualTo("\u2715"));
            Assert.That(ready, Is.Zero);
            _approved = true;
            Until(() => ready == 1, "the activation");
            Assert.That(StreamerPay.IsReady, Is.True);
            Assert.That(IsShown("sp-screen"), Is.False);
            Until(() => _asked.Contains("sessions"), "the session");
            Until(() => _asked.Contains("horror/manifest"), "the update check");

            // The window's close button. What there is to send goes out before the game is gone.
            Pretend.Close();
            Assert.That(_asked.Last(), Does.EndWith("/end"));

            NewProcess();
            _asked.Clear();
            StreamerPay.Start(Settings());
            Assert.That(StreamerPay.IsReady, Is.False, "not before the game could listen");
            Pretend.Frame();
            Assert.That(StreamerPay.IsReady, Is.True);
            Pretend.Frame();
            Assert.That(StreamerPay.ScreenOpen, Is.False, "it was no crash");
            Assert.That(_asked, Does.Not.Contain("device-codes"));
            Assert.That(Pretend.Logged, Is.Empty);
        }

        [Test]
        public void AGameThatIsEndedFromOutsideAsksForItsLog()
        {
            StreamerPay.Start(Settings());
            Pretend.Frame();
            NewProcess();
            File.WriteAllText(Path.Combine(_path, "Player-prev.log"), "NullReferenceException");
            StreamerPay.Start(Settings());
            Until(() => StreamerPay.ScreenOpen, "the question");
            Assert.That(Words("sp-title"), Is.EqualTo("The game stopped without warning"));
            var kept = new Vault(new Folder(Path.Combine(_path, "StreamerPay")), null).ReadCrashLog();
            Assert.That(Encoding.UTF8.GetString(kept), Is.EqualTo("NullReferenceException"));
            // One step down, to "Don't send it".
            Pretend.Frame();
            Pretend.Stick = -1;
            Pretend.Frame();
            Pretend.Frame();
            Pretend.Stick = 0;
            Press(KeyCode.Return);
            Until(() => Words("sp-title") == "Game Licence", "the agreement");
            Assert.That(_asked, Does.Not.Contain("crashes"));
        }

        [Test]
        public void ACreatorCopyShowsItsBadgeButNotInACutscene()
        {
            _kind = "creator";
            StreamerPay.Start(Settings());
            Activate();
            Until(() => IsShown("sp-badge"), "the badge");
            Assert.That(Words("sp-badge-code"), Is.EqualTo("MAYA"));
            Assert.That(Words("sp-badge-tag"), Is.EqualTo("AFFILIATE"));
            var badge = Find("sp-badge");
            Assert.That(badge.Has("sp-size-L") && !badge.Has("sp-size-M"), Is.True);
            Assert.That(badge.Has("sp-top_right") && !badge.Has("sp-bottom_left"), Is.True, "the corner of the game");
            Assert.That(Find("sp-badge-panel").style.opacity.value, Is.EqualTo(0.85f));
            Assert.That(StreamerPay.HasBadge, Is.True);
            StreamerPay.SetBadgeVisible(false);
            Pretend.Frame();
            Assert.That(IsShown("sp-badge"), Is.False);
            StreamerPay.SetBadgeVisible(true);
            Pretend.Frame();
            Assert.That(IsShown("sp-badge"), Is.True);
            Press(KeyCode.F8);
            Assert.That(IsShown("sp-badge"), Is.False);
            StreamerPay.OpenBadgeSettings();
            Pretend.Frame();
            Assert.That(Words("sp-label"), Is.EqualTo("Show the badge"));
            Press(KeyCode.Return);
            Press(KeyCode.Escape);
            Assert.That(StreamerPay.ScreenOpen, Is.False);
            Assert.That(IsShown("sp-badge"), Is.True);

            StreamerPay.Chapter("ch3");
            Until(() => _asked.Contains("events"), "the chapter");
            Assert.That(Pretend.Logged, Is.Empty);
            StreamerPay.Chapter("Chapter 3!");
            Assert.That(Pretend.Logged.Single(), Does.Contain("no chapter ID"));
        }

        /// <summary>A script of the game that Unity runs after the SDK, as the README asks for it.</summary>
        private sealed class GameMenu : MonoBehaviour
        {
            public List<KeyCode> Heard { get; } = new List<KeyCode>();

            private void Update()
            {
                if (StreamerPay.ScreenOpen) return;
                foreach (var key in new[] { KeyCode.Return, KeyCode.Escape })
                {
                    if (Input.GetKeyDown(key)) Heard.Add(key);
                }
            }
        }

        [Test]
        public void ThePressThatClosesAScreenDoesNotReachTheGame()
        {
            _kind = "creator";
            StreamerPay.Start(Settings());
            Activate();
            Until(() => StreamerPay.HasBadge, "the badge");
            var menu = new GameObject("Menu").AddComponent<GameMenu>();
            foreach (var key in new[] { KeyCode.Escape, KeyCode.Return })
            {
                StreamerPay.OpenBadgeSettings();
                Pretend.Frame();
                Assert.That(StreamerPay.ScreenOpen, Is.True);
                // With Return, the second button: "Done".
                Pretend.Frame();
                Pretend.Stick = key == KeyCode.Return ? -1 : 0;
                Pretend.Frame();
                Pretend.Frame();
                Pretend.Stick = 0;
                Press(key);
                Assert.That(StreamerPay.ScreenOpen, Is.False, "in the next frame");
                Assert.That(menu.Heard, Is.Empty);
            }

            Press(KeyCode.Escape);
            Assert.That(menu.Heard, Is.EqualTo(new[] { KeyCode.Escape }));
        }

        [Test]
        public void TheGamesMenuHasTheSameButtonSelectedAfterAScreen()
        {
            _kind = "creator";
            StreamerPay.Start(Settings());
            Activate();
            Until(() => StreamerPay.HasBadge, "the badge");
            var events = new GameObject("EventSystem").AddComponent<EventSystem>();
            var (play, options) = (new GameObject("Play"), new GameObject("Options"));
            void OpenAndClose(Action meanwhile)
            {
                StreamerPay.OpenBadgeSettings();
                Pretend.Frame();
                Pretend.Frame();
                Assert.That(events.enabled, Is.False, "the menu does not react");
                Assert.That(EventSystem.current, Is.Null);
                meanwhile();
                Press(KeyCode.Escape);
                Pretend.Frame();
                Assert.That(events.enabled, Is.True);
            }

            events.SetSelectedGameObject(play);
            OpenAndClose(() => { });
            Assert.That(events.currentSelectedGameObject, Is.SameAs(play));
            OpenAndClose(() => events.SetSelectedGameObject(options));
            Assert.That(events.currentSelectedGameObject, Is.SameAs(options), "the game knows better");
            events.enabled = false;
        }

        [Test]
        public void QuitOnAScreenQuitsTheGameOnceForEachPress()
        {
            Pretend.Reach = NetworkReachability.NotReachable;
            try
            {
                StreamerPay.Start(Settings());
                Until(() => StreamerPay.ScreenOpen, "the screen");
                Assert.That(Words("sp-title"), Is.EqualTo("Connect to the internet"));
                Press(KeyCode.Return);
                Pretend.Frame();
                Pretend.Frame();
                Assert.That(Pretend.TimesQuit, Is.EqualTo(1));
                // The game has cancelled it, to ask if the player is sure.
                Press(KeyCode.Return);
                Pretend.Frame();
                Assert.That(Pretend.TimesQuit, Is.EqualTo(2));
            }
            finally
            {
                Pretend.Reach = NetworkReachability.ReachableViaLocalAreaNetwork;
            }
        }

        [Test]
        public void QuittingDoesNotWaitForAServerThatIsSilent()
        {
            _kind = "purchase";
            StreamerPay.Start(Settings());
            Activate();
            Pretend.Server = _ => null;
            var clock = System.Diagnostics.Stopwatch.StartNew();
            Pretend.Close();
            Assert.That(clock.Elapsed.TotalSeconds, Is.LessThan(3));
            NewProcess();
            Pretend.Server = Answer;
            StreamerPay.Start(Settings());
            Pretend.Frame();
            Assert.That(StreamerPay.ScreenOpen, Is.False, "it was no crash");
            Until(() => _asked.Any(one => one.EndsWith("/end", StringComparison.Ordinal)) || _asked.Contains("horror/manifest"), "the next start");
        }

        [Test]
        public void BeforeItIsStartedNothingHappens()
        {
            StreamerPay.Chapter("ch3");
            StreamerPay.SetBadgeVisible(false);
            StreamerPay.OpenBadgeSettings();
            StreamerPay.InMenu = true;
            Pretend.Frame();
            Assert.That(StreamerPay.HasBadge || StreamerPay.ScreenOpen || StreamerPay.IsReady, Is.False);
            Assert.That(Directory.Exists(_path), Is.False);
        }

        [Test]
        public void AMistakeInTheSettingsLeavesNothingBehind()
        {
            Assert.That(() => StreamerPay.Start(Settings("127.0.0.1")), Throws.ArgumentException);
            Pretend.DevelopmentBuild = false;
            Assert.That(() => StreamerPay.Start(Settings()), Throws.ArgumentException.With.Message.Contains("https"));
            Pretend.DevelopmentBuild = true;
            Pretend.Platform = RuntimePlatform.LinuxPlayer;
            Assert.That(() => StreamerPay.Start(Settings()), Throws.ArgumentException.With.Message.Contains("LinuxPlayer"));
            Assert.That(Everything, Is.Empty);
            Pretend.Platform = RuntimePlatform.LinuxEditor;
            StreamerPay.Start(Settings());
            Assert.That(() => StreamerPay.Start(Settings()), Throws.InvalidOperationException);
        }
    }
}
