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
    /// <summary>
    /// Keyboard, mouse and controller, from whichever input system the game has switched on. The SDK reads
    /// them itself: in Unity 2022.3, UI Toolkit hears nothing of the newer one in a scene without an
    /// <c>EventSystem</c>, and the SDK is there before the game's first scene has one. What it means is
    /// for the core to say (<see cref="Hands"/>).
    /// </summary>
    internal sealed class InputReader
    {
        private readonly KeyCode _badgeKey;
        private readonly Hands _hands = new Hands();

        public InputReader(KeyCode badgeKey)
        {
            _badgeKey = badgeKey;
        }

        /// <summary>What the player used last.</summary>
        public Controls Controls => _hands.Controls;

        /// <summary>Where the pointer is, from the top left of the screen.</summary>
        public Vector2 Pointer { get; private set; }

        /// <param name="screenOpen">Whether a screen of the SDK is open.</param>
        public Did Read(bool screenOpen)
        {
            HoldGame(screenOpen);
            var raw = default(Raw);
            // Nobody accepts a licence with a controller while another program has the focus.
            if (Application.isFocused)
            {
                ReadBadgeKey(ref raw);
                if (screenOpen) ReadAll(ref raw);
            }

            raw.Seconds = Time.unscaledDeltaTime;
            Pointer = new Vector2(raw.PointerX, raw.PointerY);
            return _hands.Read(raw, screenOpen);
        }

#if STREAMERPAY_INPUT_SYSTEM && ENABLE_INPUT_SYSTEM
        /// <summary>The two systems count their keys differently, but both have these in a row.</summary>
        private void ReadBadgeKey(ref Raw raw)
        {
            var keyboard = Keyboard.current;
            if (keyboard == null) return;
            if (_badgeKey >= KeyCode.F1 && _badgeKey <= KeyCode.F12)
            {
                raw.BadgeKey = keyboard[Key.F1 + (_badgeKey - KeyCode.F1)].wasPressedThisFrame;
            }
            else if (_badgeKey >= KeyCode.A && _badgeKey <= KeyCode.Z)
            {
                raw.BadgeKey = keyboard[Key.A + (_badgeKey - KeyCode.A)].wasPressedThisFrame;
            }
        }

        /// <summary>The newer system: the package <c>com.unity.inputsystem</c>.</summary>
        private static void ReadAll(ref Raw raw)
        {
            var keyboard = Keyboard.current;
            if (keyboard != null)
            {
                raw.Up = keyboard.upArrowKey.isPressed || keyboard.wKey.isPressed;
                raw.Down = keyboard.downArrowKey.isPressed || keyboard.sKey.isPressed;
                raw.PageUp = keyboard.pageUpKey.isPressed;
                raw.PageDown = keyboard.pageDownKey.isPressed;
                raw.Alt = keyboard.altKey.isPressed;
                raw.Enter = keyboard.enterKey.wasPressedThisFrame
                    || keyboard.numpadEnterKey.wasPressedThisFrame
                    || keyboard.spaceKey.wasPressedThisFrame;
                raw.Escape = keyboard.escapeKey.wasPressedThisFrame;
            }

            var gamepad = Gamepad.current;
            if (gamepad != null)
            {
                raw.Pad = gamepad.displayName + " " + gamepad.description.manufacturer;
                raw.PadSouth = gamepad.buttonSouth.wasPressedThisFrame;
                raw.PadEast = gamepad.buttonEast.wasPressedThisFrame;
                raw.PadStick = gamepad.dpad.up.isPressed ? 1 : gamepad.dpad.down.isPressed ? -1 : gamepad.leftStick.ReadValue().y;
                raw.PadScroll = gamepad.rightStick.ReadValue().y;
            }

            var mouse = Mouse.current;
            if (mouse == null) return;
            var pointer = mouse.position.ReadValue();
            raw.PointerX = pointer.x;
            raw.PointerY = Screen.height - pointer.y;
            raw.Click = mouse.leftButton.wasPressedThisFrame;
            raw.Wheel = mouse.scroll.ReadValue().y;
        }
#elif ENABLE_LEGACY_INPUT_MANAGER
        private bool _hasAxis = true;

        private void ReadBadgeKey(ref Raw raw) => raw.BadgeKey = Input.GetKeyDown(_badgeKey);

        /// <summary>
        /// The older system. It knows a controller's stick by the axis <c>Vertical</c>, which every project
        /// has at the start, and has no name for the directional buttons and the right stick.
        /// </summary>
        private void ReadAll(ref Raw raw)
        {
            raw.Up = Input.GetKey(KeyCode.UpArrow) || Input.GetKey(KeyCode.W);
            raw.Down = Input.GetKey(KeyCode.DownArrow) || Input.GetKey(KeyCode.S);
            raw.PageUp = Input.GetKey(KeyCode.PageUp);
            raw.PageDown = Input.GetKey(KeyCode.PageDown);
            raw.Alt = Input.GetKey(KeyCode.LeftAlt) || Input.GetKey(KeyCode.RightAlt);
            raw.Enter = Input.GetKeyDown(KeyCode.Return) || Input.GetKeyDown(KeyCode.KeypadEnter) || Input.GetKeyDown(KeyCode.Space);
            raw.Escape = Input.GetKeyDown(KeyCode.Escape);

            var first = Input.GetKeyDown(KeyCode.JoystickButton0) || Input.GetKeyDown(KeyCode.JoystickButton16);
            var second = Input.GetKeyDown(KeyCode.JoystickButton1) || Input.GetKeyDown(KeyCode.JoystickButton17);
            var third = Input.GetKeyDown(KeyCode.JoystickButton2);
            raw.PadStick = Axis("Vertical");
            if (first || second || third || Math.Abs(raw.PadStick) >= Hands.Pushed)
            {
                raw.Pad = string.Join(" ", Input.GetJoystickNames());
                (raw.PadSouth, raw.PadEast) = Hands.ByNumber(raw.Pad, first, second, third);
            }

            var pointer = Input.mousePosition;
            raw.PointerX = pointer.x;
            raw.PointerY = Screen.height - pointer.y;
            raw.Click = Input.GetMouseButtonDown(0);
            raw.Wheel = Input.mouseScrollDelta.y;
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
#else
        // The newer system is switched on, but its package is missing. No key of the game works either.
        private static void ReadBadgeKey(ref Raw raw)
        {
        }

        private static void ReadAll(ref Raw raw)
        {
        }
#endif

#if STREAMERPAY_UGUI
        private readonly List<KeyValuePair<EventSystem, GameObject?>> _held = new List<KeyValuePair<EventSystem, GameObject?>>();

        /// <summary>
        /// While a screen of the SDK is open, the game's own menus do not react, as far as an
        /// <c>EventSystem</c> drives them. A game with input of its own asks <c>StreamerPay.ScreenOpen</c>.
        /// <para>
        /// An <c>EventSystem</c> that is switched off forgets what was selected. A player with a controller
        /// could not go on then, so it is selected again, unless the game has chosen something else.
        /// </para>
        /// </summary>
        private void HoldGame(bool hold)
        {
            if (hold)
            {
                var current = EventSystem.current;
                if (current == null || !current.enabled) return;
                var selected = current.currentSelectedGameObject;
                current.enabled = false;
                _held.Add(new KeyValuePair<EventSystem, GameObject?>(current, selected));
                return;
            }

            foreach (var one in _held)
            {
                // Unity's own comparison: the objects may have gone with their scene.
                if (one.Key == null) continue;
                one.Key.enabled = true;
                if (one.Value != null && one.Key.currentSelectedGameObject == null) one.Key.SetSelectedGameObject(one.Value);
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
