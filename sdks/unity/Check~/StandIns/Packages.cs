// Stand-ins for the two packages that a game may have: `com.unity.inputsystem` and `com.unity.ugui`.
// Only what the SDK uses of them, and nothing behind it.
#pragma warning disable CS1591, CS0649, CS8618, CA1822
using UnityEngine;

namespace UnityEngine.EventSystems
{
    public class EventSystem : MonoBehaviour
    {
        public static EventSystem? current { get; set; }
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

        public AnyKeyControl anyKey => new AnyKeyControl();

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

    public class AnyKeyControl : ButtonControl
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
