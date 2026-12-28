// Stand-ins for the types of UnityEngine that the SDK uses: the same names and signatures as in Unity
// 2021.3 and later. They let the engine layer compile on a machine without Unity, so that a typing
// mistake cannot hide. `Pretend` moves them for the tests: frames, keys and answers. They do what the
// documentation says, as far as the SDK needs it, and prove nothing about the engine itself.
#pragma warning disable CS0067, CS0649, CS0660, CS0661, CA1822
using System;
using System.Collections;
using System.Collections.Generic;
using System.Reflection;
using UnityEngine.Networking;

namespace UnityEngine
{
    /// <summary>What a test does in the place of the engine and the player.</summary>
    public static class Pretend
    {
        private static readonly List<Component> Components = new List<Component>();

        public static string DataPath { get; set; } = "";

        public static string LogPath { get; set; } = "";

        public static RuntimePlatform Platform { get; set; } = RuntimePlatform.LinuxEditor;

        public static bool DevelopmentBuild { get; set; } = true;

        public static NetworkReachability Reach { get; set; } = NetworkReachability.ReachableViaLocalAreaNetwork;

        /// <summary>The keys that went down in this frame.</summary>
        public static HashSet<KeyCode> Down { get; } = new HashSet<KeyCode>();

        public static float Stick { get; set; }

        public static string Joystick { get; set; } = "";

        public static List<string> Opened { get; } = new List<string>();

        public static List<string> Logged { get; } = new List<string>();

        public static int TimesQuit { get; set; }

        /// <summary>Gives a request its status and its body, or null for no answer yet.</summary>
        public static Func<UnityWebRequest, (long Status, string Body)?> Server { get; set; } = _ => null;

        internal static void Add(Component component) => Components.Add(component);

        public static void Frame()
        {
            foreach (var component in Components.ToArray())
            {
                component.GetType().GetMethod("Update", BindingFlags.Instance | BindingFlags.NonPublic)?.Invoke(component, null);
            }

            Down.Clear();
            Time.frameCount += 1;
        }

        /// <summary>A new process: nothing of the last one is left.</summary>
        public static void Restart()
        {
            Components.Clear();
            Application.Forget();
            Down.Clear();
            Opened.Clear();
            Logged.Clear();
            TimesQuit = 0;
            Stick = 0;
            Joystick = "";
        }

        public static void Close() => Application.Leave();
    }

    public enum RuntimePlatform
    {
        OSXEditor = 0,
        OSXPlayer = 1,
        WindowsPlayer = 2,
        WindowsEditor = 7,
        LinuxPlayer = 13,
        LinuxEditor = 16,
    }

    public enum NetworkReachability
    {
        NotReachable,
        ReachableViaCarrierDataNetwork,
        ReachableViaLocalAreaNetwork,
    }

    public enum RuntimeInitializeLoadType
    {
        AfterSceneLoad,
        BeforeSceneLoad,
        AfterAssembliesLoaded,
        BeforeSplashScreen,
        SubsystemRegistration,
    }

    public enum KeyCode
    {
        None = 0,
        Return = 13,
        Escape = 27,
        Space = 32,
        A = 97,
        S = 115,
        W = 119,
        Z = 122,
        KeypadEnter = 271,
        UpArrow = 273,
        DownArrow = 274,
        PageUp = 280,
        PageDown = 281,
        F1 = 282,
        F8 = 289,
        F12 = 293,
        RightAlt = 307,
        LeftAlt = 308,
        JoystickButton0 = 330,
        JoystickButton1 = 331,
        JoystickButton2 = 332,
        JoystickButton16 = 346,
        JoystickButton17 = 347,
    }

    [AttributeUsage(AttributeTargets.Method)]
    public class RuntimeInitializeOnLoadMethodAttribute : Attribute
    {
        public RuntimeInitializeOnLoadMethodAttribute(RuntimeInitializeLoadType loadType)
        {
        }
    }

    [AttributeUsage(AttributeTargets.Field)]
    public sealed class SerializeField : Attribute
    {
    }

    public class Object
    {
        public string name { get; set; } = "";

        public static bool operator ==(Object? first, Object? second) => ReferenceEquals(first, second);

        public static bool operator !=(Object? first, Object? second) => !ReferenceEquals(first, second);

        public static T Instantiate<T>(T original)
            where T : Object => original;

        public static void Destroy(Object thing)
        {
        }

        public static void DontDestroyOnLoad(Object target)
        {
        }
    }

    public class ScriptableObject : Object
    {
        public static T CreateInstance<T>()
            where T : ScriptableObject => Activator.CreateInstance<T>();
    }

    public class Component : Object
    {
        internal GameObject Holder { get; set; } = null!;

        public GameObject gameObject => Holder;
    }

    public class Behaviour : Component
    {
        private bool _enabled;

        public bool enabled
        {
            get => _enabled;
            set
            {
                if (_enabled == value) return;
                _enabled = value;
                Switched(value);
            }
        }

        /// <summary>What Unity calls <c>OnEnable</c> and <c>OnDisable</c>.</summary>
        protected virtual void Switched(bool on)
        {
        }
    }

    public class MonoBehaviour : Behaviour
    {
        public Coroutine StartCoroutine(IEnumerator routine) => new Coroutine();
    }

    public sealed class Coroutine
    {
    }

    public sealed class WaitForSeconds
    {
        public WaitForSeconds(float seconds)
        {
        }
    }

    public enum CameraClearFlags
    {
        Skybox = 1,
        SolidColor = 2,
    }

    public sealed class Camera : Behaviour
    {
        public CameraClearFlags clearFlags { get; set; }

        public Color backgroundColor { get; set; }
    }

    public struct Color
    {
        public Color(float r, float g, float b)
        {
        }
    }

    public static class GUI
    {
        public static void Label(Rect position, string text)
        {
        }
    }

    public sealed class GameObject : Object
    {
        public GameObject(string name)
        {
        }

        public T AddComponent<T>()
            where T : Component
        {
            var component = Activator.CreateInstance<T>();
            component.Holder = this;
            if (component is Behaviour behaviour) behaviour.enabled = true;
            Pretend.Add(component);
            return component;
        }
    }

    public static class Application
    {
        public static event Action? quitting;

        public static string version => "1.2.0";

        public static string persistentDataPath => Pretend.DataPath;

        public static string consoleLogPath => Pretend.LogPath;

        public static bool isEditor => false;

        public static bool runInBackground { get; set; }

        public static bool isFocused => true;

        public static RuntimePlatform platform => Pretend.Platform;

        public static NetworkReachability internetReachability => Pretend.Reach;

        public static void OpenURL(string url) => Pretend.Opened.Add(url);

        public static void Quit() => Pretend.TimesQuit += 1;

        public static void Quit(int exitCode) => Quit();

        internal static void Leave() => quitting?.Invoke();

        internal static void Forget() => quitting = null;
    }

    public static class Debug
    {
        public static bool isDebugBuild => Pretend.DevelopmentBuild;

        public static void Log(object message) => Pretend.Logged.Add($"{message}");

        public static void LogWarning(object message) => Log(message);

        public static void LogError(object message) => Log(message);
    }

    public static class SystemInfo
    {
        public const string unsupportedIdentifier = "n/a";

        public static string deviceName => "Gaming PC";
    }

    public static class Time
    {
        public static float unscaledDeltaTime => 0;

        public static int frameCount { get; internal set; }

        public static float realtimeSinceStartup => (float)DateTime.UtcNow.TimeOfDay.TotalSeconds;
    }

    public static class Screen
    {
        public static int width => 0;

        public static int height => 0;
    }

    public static class Input
    {
        public static Vector3 mousePosition => default;

        public static Vector2 mouseScrollDelta => default;

        public static bool GetKey(KeyCode key) => false;

        public static bool GetKeyDown(KeyCode key) => Pretend.Down.Contains(key);

        public static bool GetMouseButtonDown(int button) => false;

        public static float GetAxisRaw(string axisName) => Pretend.Stick;

        public static string[] GetJoystickNames() => new[] { Pretend.Joystick };
    }

    public static class Resources
    {
        public static T Load<T>(string path)
            where T : Object => Activator.CreateInstance<T>();
    }

    public static class Mathf
    {
        public static float Max(float a, float b) => Math.Max(a, b);

        public static float Clamp(float value, float min, float max) => Math.Min(Math.Max(value, min), max);
    }

    public struct Vector2
    {
        public float x;
        public float y;

        public Vector2(float x, float y)
        {
            this.x = x;
            this.y = y;
        }

        public static bool operator ==(Vector2 first, Vector2 second) => first.x == second.x && first.y == second.y;

        public static bool operator !=(Vector2 first, Vector2 second) => !(first == second);
    }

    public struct Vector3
    {
        public float x;
        public float y;
        public float z;
    }

    public struct Vector2Int
    {
        public Vector2Int(int x, int y)
        {
        }
    }

    public struct Rect
    {
        public Rect(float x, float y, float width, float height)
        {
        }

        public bool Contains(Vector2 point) => false;
    }
}

namespace UnityEngine.SceneManagement
{
    public static class SceneManager
    {
        public static void LoadScene(string sceneName)
        {
        }
    }
}

namespace UnityEngine.Networking
{
    public class DownloadHandler : IDisposable
    {
        public byte[]? data { get; internal set; }

        public void Dispose()
        {
        }
    }

    public sealed class DownloadHandlerBuffer : DownloadHandler
    {
    }

    public class UploadHandler : IDisposable
    {
        public byte[]? data { get; protected set; }

        public void Dispose()
        {
        }
    }

    public sealed class UploadHandlerRaw : UploadHandler
    {
        public UploadHandlerRaw(byte[] data)
        {
            this.data = data;
        }
    }

    public class UnityWebRequestAsyncOperation
    {
    }

    public class UnityWebRequest : IDisposable
    {
        private readonly Dictionary<string, string> _headers = new Dictionary<string, string>();
        private bool _sent;

        public enum Result
        {
            InProgress,
            Success,
            ConnectionError,
            ProtocolError,
            DataProcessingError,
        }

        public string url { get; set; } = "";

        public string method { get; set; } = "";

        public int timeout { get; set; }

        public int redirectLimit { get; set; } = 32;

        public DownloadHandler downloadHandler { get; set; } = new DownloadHandler();

        public UploadHandler? uploadHandler { get; set; }

        public bool isDone
        {
            get
            {
                if (!_sent) return false;
                if (responseCode > 0 || !(Pretend.Server(this) is { } answer)) return responseCode > 0;
                responseCode = answer.Status;
                downloadHandler.data = System.Text.Encoding.UTF8.GetBytes(answer.Body);
                return true;
            }
        }

        public Result result =>
            responseCode == 0 ? Result.InProgress : responseCode < 400 ? Result.Success : Result.ProtocolError;

        public long responseCode { get; private set; }

        public UnityWebRequestAsyncOperation SendWebRequest()
        {
            _sent = true;
            return new UnityWebRequestAsyncOperation();
        }

        public void SetRequestHeader(string name, string value) => _headers.Add(name, value);

        public string? GetRequestHeader(string name) => _headers.TryGetValue(name, out var value) ? value : null;

        public string? GetResponseHeader(string name) => null;

        public void Dispose()
        {
        }
    }
}

namespace UnityEngine.UIElements
{
    public enum DisplayStyle
    {
        Flex,
        None,
    }

    public enum PickingMode
    {
        Position,
        Ignore,
    }

    public enum PanelScaleMode
    {
        ConstantPixelSize,
        ConstantPhysicalSize,
        ScaleWithScreenSize,
    }

    public enum PanelScreenMatchMode
    {
        MatchWidthOrHeight,
        Shrink,
        Expand,
    }

    public struct StyleEnum<T>
        where T : struct, IConvertible
    {
        public T value { get; set; }

        public static implicit operator StyleEnum<T>(T value) => new StyleEnum<T> { value = value };
    }

    public struct StyleFloat
    {
        public float value { get; set; }

        public static implicit operator StyleFloat(float value) => new StyleFloat { value = value };
    }

    public struct StyleLength
    {
        public static implicit operator StyleLength(float value) => default;
    }

    public interface IStyle
    {
        StyleEnum<DisplayStyle> display { get; set; }

        StyleFloat opacity { get; set; }

        StyleLength fontSize { get; set; }

        StyleLength top { get; set; }

        StyleLength height { get; set; }
    }

    public interface IResolvedStyle
    {
        float height { get; }
    }

    public interface IPanel
    {
    }

    public class StyleSheet : ScriptableObject
    {
    }

    public class ThemeStyleSheet : StyleSheet
    {
    }

    public struct VisualElementStyleSheetSet
    {
        public void Add(StyleSheet styleSheet)
        {
        }
    }

    public class VisualElement
    {
        private readonly HashSet<string> _classes = new HashSet<string>();

        public List<VisualElement> Children { get; } = new List<VisualElement>();

        public IStyle style { get; } = new Styles();

        public IResolvedStyle resolvedStyle => (Styles)style;

        public IPanel panel => null!;

        public PickingMode pickingMode { get; set; }

        public Rect worldBound => default;

        public VisualElementStyleSheetSet styleSheets => default;

        public bool Has(string className) => _classes.Contains(className);

        public void Add(VisualElement child) => Children.Add(child);

        public void Clear() => Children.Clear();

        public void SetEnabled(bool value)
        {
        }

        public void AddToClassList(string className) => _classes.Add(className);

        public void EnableInClassList(string className, bool enable)
        {
            if (enable) _classes.Add(className);
            else _classes.Remove(className);
        }

        private sealed class Styles : IStyle, IResolvedStyle
        {
            public StyleEnum<DisplayStyle> display { get; set; }

            public StyleFloat opacity { get; set; }

            public StyleLength fontSize { get; set; }

            public StyleLength top { get; set; }

            public StyleLength height { get; set; }

            float IResolvedStyle.height => 0;
        }
    }

    public class TextElement : VisualElement
    {
        public string text { get; set; } = "";

        public bool enableRichText { get; set; } = true;
    }

    public class Label : TextElement
    {
        public Label()
        {
        }

        public Label(string text)
        {
            this.text = text;
        }
    }

    public class Button : TextElement
    {
        public Button(Action clickEvent)
        {
        }
    }

    public class PanelSettings : ScriptableObject
    {
        public ThemeStyleSheet themeStyleSheet { get; set; } = null!;

        public PanelScaleMode scaleMode { get; set; }

        public Vector2Int referenceResolution { get; set; }

        public PanelScreenMatchMode screenMatchMode { get; set; }

        public float match { get; set; }

        public float sortingOrder { get; set; }
    }

    public sealed class UIDocument : MonoBehaviour
    {
        public PanelSettings panelSettings { get; set; } = null!;

        public VisualElement rootVisualElement { get; } = new VisualElement();
    }

    public static class RuntimePanelUtils
    {
        public static Vector2 ScreenToPanel(IPanel panel, Vector2 screenPosition) => default;
    }
}
