#nullable enable
using System;
using System.IO;
using System.Threading.Tasks;
using StreamerPaySdk.Core;
using UnityEngine;

namespace StreamerPaySdk.Conformance
{
    /// <summary>
    /// Runs the SDK through the conformance suite inside the engine, with its HTTP client, its files and
    /// the safe of the system. The clocks belong to the runner. Start <c>pnpm conformance run</c> in our
    /// repository first, then this scene, in the Editor or in a build.
    /// <para>
    /// The address of the runner is a field of the object "Conformance run". A build also takes it from
    /// the command line: <c>-runner http://192.168.0.5:4010</c>.
    /// </para>
    /// </summary>
    public sealed class ConformanceRun : MonoBehaviour
    {
        [SerializeField]
        private string runner = "http://127.0.0.1:4010";

        private readonly UnityHttp _http = new UnityHttp();
        private Task? _run;
        private string _says = "";

        private void Start()
        {
            // It goes on while the terminal with the runner has the focus.
            Application.runInBackground = true;
            var address = Argument("-runner") ?? runner;
            _says = $"Running the scenarios of {address}. The runner says how they go.";
            var path = Path.Combine(Application.persistentDataPath, "StreamerPay-conformance");
            var folder = new Folder(path);
            var safe = Safes.For(Application.platform, folder, "conformance");
            void Wipe()
            {
                if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
                // What the safe has left is no licence, so it counts as none.
                safe?.Put(new byte[] { 0 });
            }

            _run = new ControlPlayer(address, _http, new TestDevice(_http, new Vault(folder, safe), Wipe)).Run();
        }

        private void Update()
        {
            _http.Update();
            if (_run == null || !_run.IsCompleted) return;
            _says = _run.IsFaulted ? _run.Exception!.InnerException!.Message : "The run is over. The runner says how it went.";
            Debug.Log(_says);
            _run = null;
            Application.Quit();
        }

        private void OnGUI() => GUI.Label(new Rect(20, 20, Screen.width - 40, 200), _says);

        private static string? Argument(string name)
        {
            var arguments = Environment.GetCommandLineArgs();
            var at = Array.IndexOf(arguments, name);
            return at >= 0 && at + 1 < arguments.Length ? arguments[at + 1] : null;
        }
    }
}
