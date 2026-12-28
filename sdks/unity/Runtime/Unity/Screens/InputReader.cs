#nullable enable
using System;
using System.Collections.Generic;
using StreamerPaySdk.Core;
using UnityEngine;
#if STREAMERPAY_INPUT_SYSTEM && ENABLE_INPUT_SYSTEM
using UnityEngine.InputSystem;
#endif
#if STREAMERPAY_UGUI
using UnityEngine.EventSystems;
#endif

namespace StreamerPaySdk
{
    /// <summary>What the player did since the last frame.</summary>
    internal struct Did
    {
        /// <summary>1 for down, -1 for up.</summary>
        public int Move;
        public bool Confirmed;
        public bool WentBack;

        /// <summary>By how many pixels the long text goes on, at 1080p.</summary>
        public float Scrolled;

        /// <summary>The pointer has moved, and is now here, counted from the top left.</summary>
        public bool Pointed;
        public bool Clicked;
        public Vector2 Pointer;

        /// <summary>The key that hides the badge.</summary>
        public bool BadgeKey;
    }

    /// <summary>
    /// Keyboard, mouse and controller, from whichever input system the game has switched on. The SDK reads
    /// them itself: in Unity 2022.3, UI Toolkit hears nothing of the newer one in a scene without an
    /// <c>EventSystem</c>, and the SDK is there before the game's first scene has one.
    /// </summary>
    internal sealed class InputReader
    {
        /// <summary>Pixels in a second while the stick or the key is held down.</summary>
        private const float ScrollSpeed = 900;
        private const float ScrollStep = 60;

        private readonly KeyCode _badgeKey;
        private readonly Stick _stick = new Stick();
        private Vector2? _pointer;

        public InputReader(KeyCode badgeKey)
        {
            _badgeKey = badgeKey;
        }

        /// <summary>What the player used last.</summary>
        public Controls Controls { get; private set; }

        /// <param name="screenOpen">Whether a screen of the SDK is open, so that all of it counts.</param>
        public Did Read(bool screenOpen)
        {
            HoldGame(screenOpen);
            var did = default(Did);
            // Nobody accepts a licence with a controller while another program has the focus.
            if (!Application.isFocused) return did;
            var vertical = 0f;
            var steady = Time.unscaledDeltaTime * ScrollSpeed;
#if STREAMERPAY_INPUT_SYSTEM && ENABLE_INPUT_SYSTEM
            ReadInputSystem(ref did, ref vertical, steady);
#elif ENABLE_LEGACY_INPUT_MANAGER
            ReadInputManager(ref did, ref vertical, steady);
#endif
            did.Move = _stick.Step(vertical);
            // A pointer that only happens to lie there takes the focus from nothing.
            did.Pointed = _pointer != null && did.Pointer != _pointer;
            _pointer = did.Pointer;
            return did;
        }

#if STREAMERPAY_INPUT_SYSTEM && ENABLE_INPUT_SYSTEM
        private Gamepad? _gamepad;
        private Controls _gamepadControls;

        /// <summary>The newer system: the package <c>com.unity.inputsystem</c>.</summary>
        private void ReadInputSystem(ref Did did, ref float vertical, float steady)
        {
            var keyboard = Keyboard.current;
            if (keyboard != null)
            {
                if (keyboard.anyKey.wasPressedThisFrame) Controls = Controls.Keyboard;
                did.BadgeKey = BadgeKeyOf(keyboard);
                did.Confirmed = keyboard.enterKey.wasPressedThisFrame
                    || keyboard.numpadEnterKey.wasPressedThisFrame
                    || keyboard.spaceKey.wasPressedThisFrame;
                did.WentBack = keyboard.escapeKey.wasPressedThisFrame;
                if (keyboard.upArrowKey.isPressed) vertical += 1;
                if (keyboard.downArrowKey.isPressed) vertical -= 1;
                if (keyboard.pageDownKey.isPressed) did.Scrolled += steady;
                if (keyboard.pageUpKey.isPressed) did.Scrolled -= steady;
            }

            var gamepad = Gamepad.current;
            if (gamepad != null)
            {
                if (gamepad != _gamepad) _gamepadControls = Glyphs.Of(gamepad.displayName + " " + gamepad.description.manufacturer);
                _gamepad = gamepad;
                var (confirm, back) = (gamepad.buttonSouth.wasPressedThisFrame, gamepad.buttonEast.wasPressedThisFrame);
                var stick = gamepad.dpad.up.isPressed ? 1 : gamepad.dpad.down.isPressed ? -1 : gamepad.leftStick.ReadValue().y;
                if (confirm || back || Math.Abs(stick) > Stick.Pushed) Controls = _gamepadControls;
                if (vertical == 0) vertical = stick;
                did.Confirmed |= confirm;
                did.WentBack |= back;
                var scroll = gamepad.rightStick.ReadValue().y;
                if (Math.Abs(scroll) > Stick.Released) did.Scrolled -= scroll * steady;
            }

            var mouse = Mouse.current;
            if (mouse == null) return;
            var position = mouse.position.ReadValue();
            did.Pointer = new Vector2(position.x, Screen.height - position.y);
            did.Clicked = mouse.leftButton.wasPressedThisFrame;
            did.Scrolled -= Math.Sign(mouse.scroll.ReadValue().y) * ScrollStep;
            if (did.Clicked) Controls = Controls.Keyboard;
        }

        /// <summary>The two systems count their keys differently, but both have these in a row.</summary>
        private bool BadgeKeyOf(Keyboard keyboard)
        {
            if (_badgeKey >= KeyCode.F1 && _badgeKey <= KeyCode.F12)
            {
                return keyboard[Key.F1 + (_badgeKey - KeyCode.F1)].wasPressedThisFrame;
            }

            return _badgeKey >= KeyCode.A
                && _badgeKey <= KeyCode.Z
                && keyboard[Key.A + (_badgeKey - KeyCode.A)].wasPressedThisFrame;
        }
#elif ENABLE_LEGACY_INPUT_MANAGER
        private bool _hasAxis = true;

        /// <summary>
        /// The older system. It knows a controller's stick by the axis <c>Vertical</c>, which every project
        /// has at the start, and has no name for the directional buttons.
        /// </summary>
        private void ReadInputManager(ref Did did, ref float vertical, float steady)
        {
            var up = Input.GetKey(KeyCode.UpArrow);
            var down = Input.GetKey(KeyCode.DownArrow);
            var enter = Input.GetKeyDown(KeyCode.Return) || Input.GetKeyDown(KeyCode.KeypadEnter) || Input.GetKeyDown(KeyCode.Space);
            var escape = Input.GetKeyDown(KeyCode.Escape);
            if (up || down || enter || escape) Controls = Controls.Keyboard;
            did.BadgeKey = Input.GetKeyDown(_badgeKey);
            vertical = up ? 1 : down ? -1 : Axis("Vertical");
            if (Input.GetKey(KeyCode.PageDown)) did.Scrolled += steady;
            if (Input.GetKey(KeyCode.PageUp)) did.Scrolled -= steady;

            // On Windows the first button of a controller is A or Square, and the last two of these are a
            // Mac's A and B.
            var first = Input.GetKeyDown(KeyCode.JoystickButton0) || Input.GetKeyDown(KeyCode.JoystickButton16);
            var second = Input.GetKeyDown(KeyCode.JoystickButton1) || Input.GetKeyDown(KeyCode.JoystickButton17);
            var third = Input.GetKeyDown(KeyCode.JoystickButton2);
            if (first || second || third)
            {
                Controls = Glyphs.Of(string.Join(" ", Input.GetJoystickNames()));
                var sony = Controls == Controls.PlayStation;
                enter |= sony ? second : first;
                escape |= sony ? third : second;
            }

            did.Confirmed = enter;
            did.WentBack = escape;
            var pointer = Input.mousePosition;
            did.Pointer = new Vector2(pointer.x, Screen.height - pointer.y);
            did.Clicked = Input.GetMouseButtonDown(0);
            did.Scrolled -= Math.Sign(Input.mouseScrollDelta.y) * ScrollStep;
            if (did.Clicked) Controls = Controls.Keyboard;
        }

        private float Axis(string name)
        {
            if (!_hasAxis) return 0;
            try
            {
                return Input.GetAxisRaw(name);
            }
            catch (ArgumentException)
            {
                // The project has taken it out.
                _hasAxis = false;
                return 0;
            }
        }
#endif

#if STREAMERPAY_UGUI
        private readonly List<EventSystem> _held = new List<EventSystem>();

        /// <summary>
        /// While a screen of the SDK is open, the game's own menus do not react, as far as an
        /// <c>EventSystem</c> drives them. A game with input of its own asks <c>StreamerPay.ScreenOpen</c>.
        /// </summary>
        private void HoldGame(bool hold)
        {
            if (hold)
            {
                var current = EventSystem.current;
                if (current == null || !current.enabled) return;
                current.enabled = false;
                _held.Add(current);
                return;
            }

            foreach (var one in _held)
            {
                // Unity's own comparison: the object may have gone with its scene.
                if (one != null) one.enabled = true;
            }

            _held.Clear();
        }
#else
        private static void HoldGame(bool hold)
        {
        }
#endif
    }
}
