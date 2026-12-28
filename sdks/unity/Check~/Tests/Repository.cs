using System;
using System.IO;
using System.Runtime.CompilerServices;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>Where the files are that the tests read.</summary>
    internal static class Repository
    {
        /// <summary>The folder of the package: <c>sdks/unity</c>.</summary>
        public static readonly string Package = Path.GetFullPath(Path.Combine(Here(), "..", ".."));

        public static readonly string Root = Path.GetFullPath(Path.Combine(Package, "..", ".."));

        public static JsonObject Vectors(string name)
        {
            var bytes = File.ReadAllBytes(Path.Combine(Root, "sdks", "conformance", "vectors", name + ".json"));
            return Json.TryRead(bytes, out var value) ? (JsonObject)value! : throw new InvalidDataException(name);
        }

        private static string Here([CallerFilePath] string file = "") => Path.GetDirectoryName(file)!;
    }
}
