using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using NUnit.Framework;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>
    /// The files of the package. One that is installed from git cannot be written to, and Unity then
    /// ignores everything without a <c>.meta</c> file. So each file and folder has one, with an ID that
    /// stays the same: scenes, styles and other packages find a file by it.
    /// </summary>
    internal sealed class PackageTests
    {
        private static readonly string Samples = Path.Combine(Repository.Package, "Samples~");

        /// <summary>
        /// What Unity imports of the package, and of a sample once somebody has copied it into their
        /// project. It leaves out names that begin with a dot or end with a tilde.
        /// </summary>
        private static List<string> Imported()
        {
            var found = new List<string>();
            void Visit(string folder)
            {
                foreach (var path in Directory.GetFileSystemEntries(folder))
                {
                    var name = Path.GetFileName(path);
                    if (name.StartsWith('.') || (name.EndsWith('~') && path != Samples)) continue;
                    if (path != Samples) found.Add(path);
                    if (Directory.Exists(path)) Visit(path);
                }
            }

            Visit(Repository.Package);
            return found;
        }

        private static string Relative(string path) => Path.GetRelativePath(Repository.Package, path);

        [Test]
        public void EveryFileAndFolderHasItsMetaFile()
        {
            var all = Imported();
            var metas = all.Where(path => path.EndsWith(".meta", StringComparison.Ordinal)).ToHashSet();
            var others = all.Where(path => !metas.Contains(path)).ToList();
            Assert.That(others, Has.Count.GreaterThan(20));
            Assert.That(others.Where(path => !metas.Contains(path + ".meta")).Select(Relative), Is.Empty, "without a .meta file");
            Assert.That(metas.Where(meta => !others.Contains(meta[..^5])).Select(Relative), Is.Empty, "with nothing they belong to");
        }

        [Test]
        public void EveryIdIsThereOnce()
        {
            var ids = new Dictionary<string, string>();
            foreach (var meta in Imported().Where(path => path.EndsWith(".meta", StringComparison.Ordinal)))
            {
                var text = File.ReadAllText(meta);
                var id = Regex.Match(text, @"\AfileFormatVersion: 2\nguid: ([0-9a-f]{32})\n");
                Assert.That(id.Success, Is.True, Relative(meta));
                Assert.That(ids.TryAdd(id.Groups[1].Value, meta), Is.True, $"{Relative(meta)} has the ID of another file");
                var isFolder = Directory.Exists(meta[..^5]);
                Assert.That(text.Contains("folderAsset: yes"), Is.EqualTo(isFolder), Relative(meta));
            }
        }

        [Test]
        public void TheManifestNamesWhatIsThere()
        {
            Assert.That(Json.TryRead(File.ReadAllBytes(Path.Combine(Repository.Package, "package.json")), out var value), Is.True);
            var manifest = (JsonObject)value!;
            Assert.That(manifest.Text("name"), Is.EqualTo("com.streamerpay.sdk"));
            Assert.That(Shape.IsVersion(manifest.Text("version")), Is.True);
            Assert.That(manifest.Text("unity"), Is.EqualTo("2022.3"));
            var samples = manifest.List("samples")!.Cast<JsonObject>().Select(one => one.Text("path")!).ToList();
            Assert.That(
                samples.Select(path => Path.Combine(Repository.Package, path)),
                Is.EquivalentTo(Directory.GetDirectories(Samples)));
        }

        /// <summary>The core has to compile without the engine, or nothing of it could be tested here.</summary>
        [Test]
        public void TheCoreKnowsNoEngine()
        {
            var core = Path.Combine(Repository.Package, "Runtime", "Core");
            Assert.That(File.ReadAllText(Path.Combine(core, "StreamerPay.Core.asmdef")), Does.Contain("\"noEngineReferences\": true"));
            var files = Directory.GetFiles(core, "*.cs", SearchOption.AllDirectories);
            Assert.That(files.Where(file => File.ReadAllText(file).Contains("UnityEngine")).Select(Relative), Is.Empty);
        }

        /// <summary>No key of ours, and none of the test keys, whose private halves are published.</summary>
        [Test]
        public void ThePackageHoldsNoKey()
        {
            foreach (var file in Imported().Where(File.Exists))
            {
                var text = File.ReadAllText(file);
                Assert.That(text, Does.Not.Contain("PRIVATE KEY"), Relative(file));
                Assert.That(Regex.IsMatch(text, "[A-Za-z0-9_-]{300,}") && !file.EndsWith(".ttf", StringComparison.Ordinal), Is.False, Relative(file));
            }
        }
    }
}
