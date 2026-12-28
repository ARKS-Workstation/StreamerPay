#nullable enable
using System;

namespace StreamerPaySdk.Core
{
    /// <summary>
    /// Decides what the player sees of the SDK, and when: before the main menu everything that has to
    /// be settled first, and afterwards nothing unless a menu is open. An engine draws the
    /// <see cref="Page"/>, and hands on what the player does.
    /// </summary>
    internal sealed class Front
    {
        /// <summary>
        /// A page can come up while the player presses the button for something else. That must not
        /// accept a licence or send a log.
        /// </summary>
        private const double Pause = 0.5;

        private readonly GameClient _client;
        private readonly IDevice _device;
        private readonly string _badgeKey;

        /// <summary>What the page is about. It is only made again when that has changed.</summary>
        private Subject _subject;
        private double _shownAt;

        /// <summary>What the player has put aside until the next start.</summary>
        private string? _laterVersion;
        private bool _knowsItIsOver;
        private bool _knowsToGoOnline;
        private bool _badgeSettings;

        public Front(GameClient client, IDevice device, string badgeKey)
        {
            _client = client;
            _device = device;
            _badgeKey = badgeKey;
        }

        private enum Kind
        {
            None,
            Crash,
            Agreement,
            Code,
            GettingCode,
            TurnedDown,
            WrongDate,
            Failed,
            NoNetwork,
            NobodyAnswers,
            Checking,
            OnHold,
            OfflineTimeOver,
            OfflineTimeEnds,
            LicenceOver,
            Update,
            Badge,
        }

        /// <summary>
        /// The player may play, and everything before that is settled. From then on it stays that way:
        /// nobody is stopped in the middle of play.
        /// </summary>
        public bool Ready { get; private set; }

        /// <summary>Whether a menu is open, so that the SDK may say something.</summary>
        public bool InMenu { get; set; }

        /// <summary>What to show now. Null: nothing.</summary>
        public Page? Page { get; private set; }

        /// <summary>The button that has the focus. One always has it.</summary>
        public int Focus { get; private set; }

        /// <summary>The player has chosen to quit the game.</summary>
        public bool WantsToQuit { get; private set; }

        /// <summary>Opens the settings of the badge, if this copy has one.</summary>
        public void OpenBadgeSettings() => _badgeSettings = _client.Badge.Exists;

        public void Update()
        {
            _client.Update();
            var licence = _client.Licence;
            var needsActivation = !Ready && !licence.MayPlay && !licence.MayBeRenewed && !_client.Crashes.Asks;
            if (needsActivation && !licence.Activating && licence.Trouble == Trouble.None)
            {
                licence.Activate();
                licence.Update();
            }

            var subject = Decide();
            if (!subject.Is(_subject)) Show(subject);
            if (Ready || Page != null) return;
            Ready = true;
            // Menus count (Refund Policy 4.2), so the session begins with the main menu.
            _client.Play();
        }

        private Subject Decide()
        {
            var (licence, offer) = (_client.Licence, _client.Updates.Offer);
            var update = new Subject(Kind.Update, offer, (int)_client.Updates.Download);
            if (!Ready)
            {
                if (_client.Crashes.Asks) return new Subject(Kind.Crash);
                if (offer?.Required == true) return update;
                return licence.MayPlay ? default : Activation(licence);
            }

            if (_badgeSettings) return new Subject(Kind.Badge, null, _client.Badge.HiddenByPlayer ? 0 : 1);
            if (!InMenu) return default;
            if (offer?.Required == true) return update;
            if (licence.Over && !_knowsItIsOver) return new Subject(Kind.LicenceOver);
            if (offer != null && offer.Version != _laterVersion) return update;
            if (!licence.GoOnline || _knowsToGoOnline) return default;
            return new Subject(Kind.OfflineTimeEnds, null, (int)(Math.Max(licence.Left, 0) / (24 * 3600)));
        }

        /// <summary>The player cannot play yet, because no licence lets them.</summary>
        private Subject Activation(Licence licence)
        {
            if (licence.Eula is { } eula) return new Subject(Kind.Agreement, eula);
            if (licence.Codes is { } codes) return new Subject(Kind.Code, codes);
            if (licence.Trouble == Trouble.TurnedDown) return new Subject(Kind.TurnedDown);
            if (licence.Trouble == Trouble.WrongDate) return new Subject(Kind.WrongDate);
            if (licence.Trouble == Trouble.Failed) return new Subject(Kind.Failed);
            if (!_device.Network) return new Subject(licence.Claims == null ? Kind.NoNetwork : Kind.OfflineTimeOver);
            if (licence.OnHold) return new Subject(Kind.OnHold);
            if (licence.Unanswered || licence.RenewalUnanswered) return new Subject(Kind.NobodyAnswers);
            return new Subject(licence.MayBeRenewed ? Kind.Checking : Kind.GettingCode);
        }

        private void Show(Subject subject)
        {
            var another = subject.Kind != _subject.Kind;
            _subject = subject;
            Page = subject.Kind switch
            {
                Kind.Crash => Pages.Crash(),
                Kind.Agreement => Pages.Agreement((Eula)subject.About!),
                Kind.Code => Pages.Code((DeviceCodes)subject.About!),
                Kind.GettingCode => Pages.GettingCode(),
                Kind.TurnedDown => Pages.TurnedDown(),
                Kind.WrongDate => Pages.WrongDate(),
                Kind.Failed => Pages.Failed(),
                Kind.NoNetwork => Pages.NoNetwork(),
                Kind.NobodyAnswers => Pages.NobodyAnswers(),
                Kind.Checking => Pages.Checking(),
                Kind.OnHold => Pages.OnHold(),
                Kind.OfflineTimeOver => Pages.OfflineTimeOver(),
                Kind.OfflineTimeEnds => Pages.OfflineTimeEnds(subject.Detail),
                Kind.LicenceOver => Pages.LicenceOver(),
                Kind.Update => Pages.Update((Offer)subject.About!, (DownloadState)subject.Detail),
                Kind.Badge => Pages.Badge(subject.Detail == 1, _badgeKey),
                _ => null,
            };
            // The same page with other words keeps the focus where it is.
            Focus = another || Page == null ? 0 : Math.Min(Focus, Page.Buttons.Count - 1);
            if (another) _shownAt = _device.Uptime;
        }

        /// <summary>The stick or the arrow keys: down with 1, up with -1. It ends at both ends.</summary>
        public void Move(int step)
        {
            if (Page != null) Focus = Math.Min(Math.Max(Focus + step, 0), Page.Buttons.Count - 1);
        }

        /// <summary>The pointer is on this button.</summary>
        public void Point(int button)
        {
            if (Page != null && button >= 0 && button < Page.Buttons.Count) Focus = button;
        }

        /// <summary>The player presses the button that has the focus.</summary>
        public void Confirm() => Press(Focus);

        /// <summary>The player wants to leave the page.</summary>
        public void Back()
        {
            if (Page != null) Press(Page.Back);
        }

        private void Press(int button)
        {
            if (Page == null || button < 0 || _device.Uptime - _shownAt < Pause) return;
            switch (Page.Buttons[button].Choice)
            {
                case Choice.SendLog:
                    _client.Crashes.Answer(true);
                    break;
                case Choice.KeepLog:
                    _client.Crashes.Answer(false);
                    break;
                case Choice.AcceptEula:
                    _client.Licence.AcceptEula();
                    break;
                case Choice.ReadEula:
                    Open(_client.Licence.Eula?.Url);
                    break;
                case Choice.OpenActivation:
                    Open(_client.Licence.Codes?.Page);
                    break;
                case Choice.NewCode:
                    _client.Licence.Activate();
                    break;
                case Choice.TryAgain:
                    _client.Licence.Hurry();
                    break;
                case Choice.Download:
                    _client.Updates.Fetch();
                    break;
                case Choice.ToggleBadge:
                    _client.Badge.HiddenByPlayer = !_client.Badge.HiddenByPlayer;
                    break;
                case Choice.Close:
                    Close();
                    break;
                case Choice.Quit:
                    WantsToQuit = true;
                    break;
            }
        }

        private void Close()
        {
            switch (_subject.Kind)
            {
                case Kind.Badge:
                    _badgeSettings = false;
                    break;
                case Kind.LicenceOver:
                    _knowsItIsOver = true;
                    break;
                case Kind.OfflineTimeEnds:
                    _knowsToGoOnline = true;
                    break;
                case Kind.Update:
                    _laterVersion = _client.Updates.Offer?.Version;
                    break;
            }
        }

        /// <summary>What a page is about. Compared by hand, in every frame, so that it costs nothing.</summary>
        private readonly struct Subject
        {
            public Subject(Kind kind, object? about = null, int detail = 0)
            {
                Kind = kind;
                About = about;
                Detail = detail;
            }

            public Kind Kind { get; }

            public object? About { get; }

            public int Detail { get; }

            public bool Is(Subject other) =>
                Kind == other.Kind && ReferenceEquals(About, other.About) && Detail == other.Detail;
        }

        /// <summary>Only a web address of the kind that our API has.</summary>
        private void Open(string? url)
        {
            if (Shape.WebAddress(url)?.Scheme is { } scheme && (scheme == _client.Config.Scheme || scheme == Uri.UriSchemeHttps))
            {
                _device.OpenUrl(url!);
            }
        }
    }

    /// <summary>What the player has in their hands. The buttons on a page name its buttons.</summary>
    internal enum Controls
    {
        Keyboard,
        Xbox,
        PlayStation,
    }

    internal static class Glyphs
    {
        /// <summary>For "confirm", as it is written on the button.</summary>
        public static string Confirm(Controls controls) =>
            controls == Controls.Xbox ? "A" : controls == Controls.PlayStation ? "\u2715" : "Enter";

        /// <summary>For "back".</summary>
        public static string Back(Controls controls) =>
            controls == Controls.Xbox ? "B" : controls == Controls.PlayStation ? "\u25EF" : "Esc";

        /// <summary>
        /// Which one a controller is, by the name it gives itself. All that are not from Sony have the
        /// letters of an Xbox controller, or something in their places.
        /// </summary>
        public static Controls Of(string name)
        {
            foreach (var sign in new[] { "dualsense", "dualshock", "playstation", "wireless controller", "sony" })
            {
                var isXbox = name.IndexOf("xbox", StringComparison.OrdinalIgnoreCase) >= 0;
                if (!isXbox && name.IndexOf(sign, StringComparison.OrdinalIgnoreCase) >= 0) return Controls.PlayStation;
            }

            return Controls.Xbox;
        }
    }

    /// <summary>Makes single steps of a stick that is pushed, or of a key that is held down.</summary>
    internal sealed class Stick
    {
        /// <summary>From here on it counts as pushed.</summary>
        public const float Pushed = 0.5f;

        /// <summary>Below this it counts as let go, so that a trembling hand makes one step.</summary>
        public const float Released = 0.3f;

        private int _held;

        /// <summary>1 for a step down, -1 for one up, 0 for none. Up is where the stick is at 1.</summary>
        public int Step(float vertical)
        {
            if (Math.Abs(vertical) < Released) _held = 0;
            var pushed = vertical >= Pushed ? -1 : vertical <= -Pushed ? 1 : 0;
            if (pushed == 0 || pushed == _held) return 0;
            _held = pushed;
            return pushed;
        }
    }
}
