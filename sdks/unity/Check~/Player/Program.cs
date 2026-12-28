using System;
using System.Globalization;
using System.IO;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Conformance
{
    /// <summary>
    /// The core of the SDK against the conformance suite, from the command line. It is never part of
    /// the package. Its arguments: the address of the runner, and the culture of the player's system.
    /// </summary>
    internal static class Program
    {
        private static int Main(string[] arguments)
        {
            var runner = arguments.Length > 0 ? arguments[0] : "http://127.0.0.1:4010";
            if (arguments.Length > 1) CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo(arguments[1]);
            var folder = Path.Combine(Path.GetTempPath(), "streamerpay-" + Path.GetRandomFileName());
            void Wipe()
            {
                if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true);
            }

            var http = new ClientHttp();
            var device = new TestDevice(http, new Vault(new Folder(folder), safe: null), Wipe);
            try
            {
                var run = new ControlPlayer(runner, http, device).Run();
                while (!run.IsCompleted) http.Next();
                run.GetAwaiter().GetResult();
                return 0;
            }
            catch (InvalidOperationException fault)
            {
                Console.Error.WriteLine(fault.Message);
                return 1;
            }
            finally
            {
                Wipe();
            }
        }
    }
}
