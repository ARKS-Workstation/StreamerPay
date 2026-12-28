#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;
using StreamerPaySdk.Core;
using UnityEngine;
using Debug = UnityEngine.Debug;

namespace StreamerPaySdk
{
    /// <summary>
    /// The one object of the SDK in the game. It lives until the game quits, through every change of
    /// scene, and hands on what goes between the engine and the core, once in each frame. While Unity
    /// pauses the game in the background there are no frames. The core takes more than a minute without
    /// one for sleep, in which nobody plays.
    /// </summary>
    internal sealed class Host : MonoBehaviour
    {
        /// <summary>
        /// For how long quitting may wait until the server has the end of the session. If it takes longer,
        /// the next start sends it.
        /// </summary>
        private const double PatienceAtTheEnd = 1.5;

        private UnityDevice _device = null!;
        private GameClient _client = null!;
        private Front _front = null!;
        private ScreenPanel _panel = null!;
        private InputReader _input = null!;
        private bool _toldReady;
        private bool _askedToQuit;
        private bool _hasQuit;
        private bool _reported;

        /// <summary>The frame in which a screen closed last.</summary>
        private int _closedIn = -1;

        /// <summary>
        /// Until the end of the frame in which a screen closes. Unity runs the scripts of a game in any
        /// order, and the press that has closed it must not reach those that come after this one.
        /// </summary>
        public bool ScreenOpen => HasPage || _closedIn == Time.frameCount;

        private bool HasPage => _front.Page != null;

        public bool HasBadge => _client.Badge.Exists;

        /// <summary>Checks the settings first, so that a mistake in them leaves nothing behind.</summary>
        public static Host Create(StreamerPaySettings settings)
        {
            var development = Debug.isDebugBuild || Application.isEditor;
            var config = new GameConfig(
                settings.Api,
                settings.Game,
                Platform(),
                settings.Channel,
                settings.Version,
                settings.Issuer,
                Keys(settings.LicenceKeys),
                Keys(settings.ReleaseKeys),
                development);
            var holder = new GameObject("StreamerPay");
            DontDestroyOnLoad(holder);
            var host = holder.AddComponent<Host>();
            host.Begin(config, settings);
            return host;
        }

        private static string Platform()
        {
            switch (Application.platform)
            {
                case RuntimePlatform.OSXPlayer:
                case RuntimePlatform.OSXEditor:
                    return "macos";
                case RuntimePlatform.WindowsPlayer:
                case RuntimePlatform.WindowsEditor:
                // There are no builds for Linux, but somebody may work on the game there.
                case RuntimePlatform.LinuxEditor:
                    return "windows";
                default:
                    return Application.platform.ToString();
            }
        }

        private static List<PublicKey> Keys(List<StreamerPayKey> given)
        {
            var keys = new List<PublicKey>();
            foreach (var key in given) keys.Add(new PublicKey(key.Kid, key.N, key.E));
            return keys;
        }

        private void Begin(GameConfig config, StreamerPaySettings settings)
        {
            _device = new UnityDevice(config.Game);
            _client = new GameClient(config, _device);
            _front = new Front(_client, _device, settings.BadgeKey.ToString());
            _panel = new ScreenPanel(gameObject, settings.BadgeCorner);
            _input = new InputReader(settings.BadgeKey);
            Application.quitting += Quit;
        }

        private void OnDestroy() => Application.quitting -= Quit;

        public void Chapter(string id)
        {
            if (!_client.Chapters.Reach(id)) Debug.LogError($"StreamerPay: \"{id}\" is no chapter ID. Take up to 64 letters, digits, '.', '_' or '-'.");
        }

        public void OpenBadgeSettings() => _front.OpenBadgeSettings();

        private void Update()
        {
            if (_hasQuit) return;
            try
            {
                Step();
            }
            catch (Exception fault)
            {
                // The game goes on without the SDK, and its log does not fill up with one fault.
                if (!_reported) _device.Report(fault);
                _reported = true;
            }

            // Outside, because what the game does in it is not our fault to report.
            if (_toldReady || !_front.Ready) return;
            _toldReady = true;
            StreamerPay.TellReady();
        }

        private void Step()
        {
            _device.Update();
            _client.Badge.Visible = StreamerPay.BadgeVisible;
            _client.Badge.Calm = StreamerPay.ReduceMotion || StreamerPay.ReduceFlashing;
            _front.InMenu = StreamerPay.InMenu;
            var open = HasPage;
            var did = _input.Read(open);
            if (did.BadgeKey) _client.Badge.HiddenByPlayer = !_client.Badge.HiddenByPlayer;
            if (open)
            {
                _front.Move(did.Move);
                var pointedAt = did.Pointed || did.Clicked ? _panel.ButtonAt(_input.Pointer) : -1;
                _front.Point(pointedAt);
                if (did.Confirmed || (did.Clicked && pointedAt >= 0)) _front.Confirm();
                else if (did.WentBack) _front.Back();
                _panel.Scroll(did.Scrolled);
            }

            _front.Update();
            if (open && !HasPage) _closedIn = Time.frameCount;
            _panel.Show(_front.Page, _front.Focus, _input.Controls, StreamerPay.ReduceMotion);
            _panel.ShowBadge(_client.ShownBadge, _client.Badge.TakeFlash());
            if (!_front.WantsToQuit || _askedToQuit) return;
            _askedToQuit = true;
            Application.Quit();
        }

        /// <summary>
        /// Every way out comes here: the game's own "Quit", the window's button, Alt+F4 and Cmd+Q. Only a
        /// game that is ended from outside does not, and that counts as a crash.
        /// </summary>
        private void Quit()
        {
            if (_hasQuit) return;
            _hasQuit = true;
            _client.Quit();
            var clock = Stopwatch.StartNew();
            while (_client.Busy && clock.Elapsed.TotalSeconds < PatienceAtTheEnd)
            {
                Thread.Sleep(5);
                _device.Update();
            }
        }
    }
}
