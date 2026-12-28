// Stand-ins for the two packages that a game may have: `com.unity.inputsystem` and `com.unity.ugui`.
// Only what the SDK uses of them, and nothing behind it.
#pragma warning disable CS1591, CS0649, CS8618, CA1822
using System.Collections.Generic;
using UnityEngine;

namespace UnityEngine.EventSystems
{
    /// <summary>As in uGUI: one that is switched off is not the current one, and forgets its selection.</summary>
    public class EventSystem : MonoBehaviour
    {
        private static readonly List<EventSystem> All = new List<EventSystem>();

        public static EventSystem? current => All.Count > 0 ? All[0] : null;

        public GameObject? currentSelectedGameObject { get; private set; }

        public void SetSelectedGameObject(GameObject? selected) => currentSelectedGameObject = selected;

        protected override void Switched(bool on)
        {
            if (on) All.Add(this);
            else All.Remove(this);
            if (!on) currentSelectedGameObject = null;
        }
    }
}

namespace UnityEngine.InputSystem
{
    using UnityEngine.InputSystem.Controls;
    using UnityEngine.InputSystem.Layouts;

    public enum Key
    {
        None = 0,
        A = 15,
        Z = 40,
        F1 = 94,
        F12 = 105,
    }

    public class InputDevice
    {
        public string displayName => "";

        public InputDeviceDescription description => default;
    }

    public class Keyboard : InputDevice
    {
        public static Keyboard? current => null;

        public ButtonControl altKey => new ButtonControl();

        public KeyControl wKey => new KeyControl();

        public KeyControl sKey => new KeyControl();

        public KeyControl enterKey => new KeyControl();

        public KeyControl numpadEnterKey => new KeyControl();

        public KeyControl spaceKey => new KeyControl();

        public KeyControl escapeKey => new KeyControl();

        public KeyControl upArrowKey => new KeyControl();

        public KeyControl downArrowKey => new KeyControl();

        public KeyControl pageUpKey => new KeyControl();

        public KeyControl pageDownKey => new KeyControl();

        public KeyControl this[Key key] => new KeyControl();
    }

    public class Gamepad : InputDevice
    {
        public static Gamepad? current => null;

        public ButtonControl buttonSouth => new ButtonControl();

        public ButtonControl buttonEast => new ButtonControl();

        public DpadControl dpad => new DpadControl();

        public StickControl leftStick => new StickControl();

        public StickControl rightStick => new StickControl();
    }

    public class Mouse : InputDevice
    {
        public static Mouse? current => null;

        public Vector2Control position => new Vector2Control();

        public DeltaControl scroll => new DeltaControl();

        public ButtonControl leftButton => new ButtonControl();
    }
}

namespace UnityEngine.InputSystem.Layouts
{
    public struct InputDeviceDescription
    {
        public string manufacturer => "";
    }
}

namespace UnityEngine.InputSystem.Controls
{
    public class ButtonControl
    {
        public bool isPressed => false;

        public bool wasPressedThisFrame => false;
    }

    public class KeyControl : ButtonControl
    {
    }

    public class Vector2Control
    {
        public Vector2 ReadValue() => default;
    }

    public class DeltaControl : Vector2Control
    {
    }

    public class StickControl : Vector2Control
    {
    }

    public class DpadControl : Vector2Control
    {
        public ButtonControl up => new ButtonControl();

        public ButtonControl down => new ButtonControl();
    }
}
