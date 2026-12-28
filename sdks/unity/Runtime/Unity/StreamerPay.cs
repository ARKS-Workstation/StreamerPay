#nullable enable
using System;
using StreamerPaySdk.Core;
using UnityEngine;

namespace StreamerPaySdk
{
    /// <summary>
    /// The StreamerPay SDK, as a game sees it. Call all of it from the main thread. Before
    /// <see cref="Start"/>, and in a build that never calls it, everything else does nothing.
    /// </summary>
    public static class StreamerPay
    {
        private static Host? _host;
        private static bool _badgeVisible = true;

        /// <summary>
        /// The player may play: load your main menu now. It comes once, at the earliest in the frame after
        /// <see cref="Start"/>. Until then the SDK shows what has to be settled first, such as the
        /// activation of a new install.
        /// </summary>
        public static event Action? Ready;

        /// <summary>Whether <see cref="Ready"/> has come.</summary>
        public static bool IsReady { get; private set; }

        /// <summary>
        /// Whether a screen of the SDK is open. While it is, your own menus must not react to any input.
        /// </summary>
        public static bool ScreenOpen => _host != null && _host.ScreenOpen;

        /// <summary>
        /// Set this to true while one of your menus is open, and to false when play goes on. Only in a menu
        /// does the SDK say that there is an update, or that the player should go online once.
        /// </summary>
        public static bool InMenu { get; set; }

        /// <summary>
        /// Connect your own option for less motion, at the start and whenever it changes. The buttons of the
        /// SDK do not grow then, and the badge does not flash.
        /// </summary>
        public static bool ReduceMotion { get; set; }

        /// <summary>
        /// Connect your own option for less flashing, at the start and whenever it changes. The badge does
        /// not flash then.
        /// </summary>
        public static bool ReduceFlashing { get; set; }

        /// <summary>
        /// Whether this copy has a badge, so that a menu of yours can offer its settings
        /// (<see cref="OpenBadgeSettings"/>).
        /// </summary>
        public static bool HasBadge => _host != null && _host.HasBadge;

        internal static bool BadgeVisible => _badgeVisible;

        /// <summary>
        /// Starts the SDK. Call it first of all when the game starts, before anything large is loaded, and
        /// only once. It never waits for a server.
        /// </summary>
        /// <exception cref="ArgumentException">A setting has a mistake in it. The message says which.</exception>
        public static void Start(StreamerPaySettings settings)
        {
            if (_host != null) throw new InvalidOperationException("The StreamerPay SDK has been started already.");
            _host = Host.Create(settings);
        }

        /// <summary>
        /// The player has reached a chapter. Call it in every copy: the SDK sends it from a creator copy
        /// only.
        /// </summary>
        /// <param name="id">
        /// The chapter's own ID, which never changes: up to 64 letters, digits, <c>.</c>, <c>_</c> or
        /// <c>-</c>, such as <c>ch3</c>.
        /// </param>
        public static void Chapter(string id)
        {
            if (_host != null) _host.Chapter(id);
        }

        /// <summary>Hides the badge for a cutscene, and shows it again after that.</summary>
        public static void SetBadgeVisible(bool visible) => _badgeVisible = visible;

        /// <summary>
        /// Opens the screen that switches the badge on and off, for players without a keyboard. It does
        /// nothing in a copy without a badge.
        /// </summary>
        public static void OpenBadgeSettings()
        {
            if (_host != null) _host.OpenBadgeSettings();
        }

        internal static void TellReady()
        {
            IsReady = true;
            Ready?.Invoke();
        }

        /// <summary>
        /// The Editor can start a game without loading its code anew. Then what the last one has left here
        /// would still be there.
        /// </summary>
        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.SubsystemRegistration)]
        private static void Reset()
        {
            _host = null;
            _badgeVisible = true;
            Ready = null;
            IsReady = false;
            InMenu = false;
            ReduceMotion = false;
            ReduceFlashing = false;
        }
    }
}
