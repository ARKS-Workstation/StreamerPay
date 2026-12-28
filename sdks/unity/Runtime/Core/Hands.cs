#nullable enable
using System;

namespace StreamerPaySdk.Core
{
    /// <summary>What the player has in their hands. The buttons on a page name its buttons.</summary>
    internal enum Controls
    {
        Keyboard,
        Xbox,
        PlayStation,
    }

    /// <summary>
    /// What the keyboard, the mouse and the controller say in one frame, as an engine reads them.
    /// </summary>
    internal struct Raw
    {
        /// <summary>Held down: an arrow key, or W and S.</summary>
        public bool Up;
        public bool Down;
        public bool PageUp;
        public bool PageDown;

        /// <summary>Held down, on either side.</summary>
        public bool Alt;

        /// <summary>Pressed in this frame: Enter or the space bar, and Escape.</summary>
        public bool Enter;
        public bool Escape;

        /// <summary>The key that hides the badge, pressed in this frame.</summary>
        public bool BadgeKey;

        /// <summary>
        /// What the controller calls itself. Only needed while one of its buttons or its stick is used.
        /// </summary>
        public string? Pad;

        /// <summary>The lower one of its four buttons and the right one, pressed in this frame.</summary>
        public bool PadSouth;
        public bool PadEast;

        /// <summary>The left stick or the directional buttons, and the right stick. Up is 1.</summary>
        public float PadStick;
        public float PadScroll;

        /// <summary>Where the pointer is, in pixels of the screen from its top left.</summary>
        public float PointerX;
        public float PointerY;
        public bool Click;

        /// <summary>Above 0 for up. How much it is differs from system to system.</summary>
        public float Wheel;

        /// <summary>Since the last frame.</summary>
        public float Seconds;
    }

    /// <summary>What the player wants with that.</summary>
    internal struct Did
    {
        /// <summary>1 for one button down, -1 for one up.</summary>
        public int Move;
        public bool Confirmed;
        public bool WentBack;

        /// <summary>By how many pixels the long text goes on, at 1080p.</summary>
        public float Scrolled;

        /// <summary>The pointer has moved.</summary>
        public bool Pointed;
        public bool Clicked;
        public bool BadgeKey;
    }

    /// <summary>
    /// Reads the player's hands, the same way whatever the engine calls their keys. Outside of the SDK's
    /// screens nothing but the key of the badge counts.
    /// </summary>
    internal sealed class Hands
    {
        /// <summary>From here on a stick counts as pushed.</summary>
        public const float Pushed = 0.5f;

        /// <summary>Below this it counts as let go, so that a trembling hand makes one step.</summary>
        private const float Released = 0.3f;

        /// <summary>Pixels in a second, while the right stick or a key is held down.</summary>
        private const float ScrollSpeed = 900;

        /// <summary>Pixels for one notch of the wheel.</summary>
        private const float ScrollStep = 60;

        private bool _open;
        private int _held;
        private float _pointerX;
        private float _pointerY;

        /// <summary>What the player used last.</summary>
        public Controls Controls { get; private set; }

        /// <param name="raw">What the engine says. With no screen open, only the key of the badge.</param>
        /// <param name="open">Whether a screen of the SDK is open.</param>
        public Did Read(Raw raw, bool open)
        {
            var did = new Did { BadgeKey = raw.BadgeKey };
            // What was held down or lay there when the screen came up was meant for the game.
            var first = open && !_open;
            _open = open;
            if (!open) return did;
            var move = Step(raw.Up ? 1 : raw.Down ? -1 : raw.PadStick);
            var pointed = raw.PointerX != _pointerX || raw.PointerY != _pointerY;
            (_pointerX, _pointerY) = (raw.PointerX, raw.PointerY);
            did.Move = first ? 0 : move;
            did.Pointed = pointed && !first;
            did.Clicked = raw.Click;
            // Alt and Enter switch a game on Windows between a window and the full screen.
            did.Confirmed = (raw.Enter && !raw.Alt) || raw.PadSouth;
            did.WentBack = raw.Escape || raw.PadEast;

            var scroll = (raw.PageDown ? 1 : 0) - (raw.PageUp ? 1 : 0) - (Math.Abs(raw.PadScroll) < Released ? 0 : raw.PadScroll);
            did.Scrolled = (scroll * ScrollSpeed * raw.Seconds) - (Math.Sign(raw.Wheel) * ScrollStep);

            var keys = raw.Up || raw.Down || raw.Enter || raw.Escape || raw.PageUp || raw.PageDown || raw.Click;
            if (keys) Controls = Controls.Keyboard;
            else if (raw.PadSouth || raw.PadEast || Math.Abs(raw.PadStick) >= Pushed) Controls = Glyphs.Of(raw.Pad);
            return did;
        }

        /// <summary>One step for each push. Up is where the stick is at 1.</summary>
        private int Step(float vertical)
        {
            if (Math.Abs(vertical) < Released) _held = 0;
            var pushed = vertical >= Pushed ? -1 : vertical <= -Pushed ? 1 : 0;
            if (pushed == 0 || pushed == _held) return 0;
            _held = pushed;
            return pushed;
        }

        /// <summary>
        /// Which buttons of a controller were pressed, where an engine only numbers them. The first one is
        /// A on an Xbox controller, and Square on one from Sony. Macs number those of an Xbox controller
        /// from 16 on.
        /// </summary>
        public static (bool South, bool East) ByNumber(string? pad, bool first, bool second, bool third) =>
            Glyphs.Of(pad) == Controls.PlayStation ? (second, third) : (first, second);
    }

    /// <summary>The names of the buttons, as they are written on them.</summary>
    internal static class Glyphs
    {
        private static readonly string[] SonyNames =
        {
            "dualsense", "dualshock", "playstation", "wireless controller", "sony",
        };

        /// <summary>For "confirm".</summary>
        public static string Confirm(Controls controls) =>
            controls == Controls.Xbox ? "A" : controls == Controls.PlayStation ? "\u2715" : "Enter";

        /// <summary>For "back".</summary>
        public static string Back(Controls controls) =>
            controls == Controls.Xbox ? "B" : controls == Controls.PlayStation ? "\u25EF" : "Esc";

        /// <summary>
        /// Which one a controller is, by the name it gives itself. All that are not from Sony have the
        /// letters of an Xbox controller, or something in their places.
        /// </summary>
        public static Controls Of(string? name)
        {
            if (name == null || Has(name, "xbox")) return Controls.Xbox;
            foreach (var sony in SonyNames)
            {
                if (Has(name, sony)) return Controls.PlayStation;
            }

            return Controls.Xbox;
        }

        private static bool Has(string name, string part) => name.IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0;
    }
}
