using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using NUnit.Framework;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>
    /// What the screens look like (design 8.4), as far as their text files say it: the colours, the sizes
    /// and the fonts, and whether the files find each other.
    /// </summary>
    internal sealed class LookTests
    {
        private static readonly string Files = Path.Combine(Repository.Package, "Runtime", "Unity", "Resources", "StreamerPay");
        private static readonly string Styles = Regex.Replace(File.ReadAllText(Path.Combine(Files, "Screens.uss")), @"/\*.*?\*/", "", RegexOptions.Singleline);
        private static readonly string[] Parts = File.ReadAllText(Path.Combine(Files, "Screens.uss")).Split("/* --- Badge --- */");

        private static string IdOf(string file) => Regex.Match(File.ReadAllText(file + ".meta"), "guid: ([0-9a-f]{32})").Groups[1].Value;

        /// <summary>What a rule says about a property, or null.</summary>
        private static string? Value(string selector, string property)
        {
            var rule = Regex.Match(Styles, $@"(?:^|\n){Regex.Escape(selector)} \{{(.*?)\}}", RegexOptions.Singleline);
            Assert.That(rule.Success, Is.True, selector);
            var value = Regex.Match(rule.Groups[1].Value, $@"[\s;]{property}: ([^;]+);");
            return value.Success ? value.Groups[1].Value : null;
        }

        [Test]
        public void TheColoursAreThoseOfTheDesign()
        {
            var file = File.ReadAllBytes(Path.Combine(Repository.Root, "packages", "ui", "tokens.engine.json"));
            Assert.That(Json.TryRead(file, out var value), Is.True);
            var tokens = (JsonObject)value!;
            var dark = tokens.Object("color")!.Object("dark")!;
            var named = Regex.Matches(Styles, "--sp-([a-z0-9-]+): (#[0-9A-F]{6});");
            Assert.That(named, Has.Count.EqualTo(9));
            foreach (Match one in named)
            {
                Assert.That(one.Groups[2].Value, Is.EqualTo(dark.Object(one.Groups[1].Value)?.Text("hex")), one.Value);
            }

            string Rgba(string name)
            {
                var parts = tokens.Object("overlay")!.Object(name)!.List("rgba")!.Cast<double>().ToList();
                var bytes = parts.Take(3).Select(part => Math.Round(part * 255).ToString(CultureInfo.InvariantCulture));
                return $"rgba({string.Join(", ", bytes)}, {parts[3].ToString(CultureInfo.InvariantCulture)})";
            }

            Assert.That(Value(".sp-screen", "background-color"), Is.EqualTo(Rgba("panel")));
            Assert.That(Value(".sp-badge-border", "border-color"), Is.EqualTo(Rgba("border")));
            // Nothing else has a colour of its own but the ring that is not there.
            var others = Regex.Matches(Styles, "(#[0-9A-Fa-f]{3,8}|rgba?\\([^)]*\\))").Select(one => one.Value).Distinct();
            Assert.That(others.Count(), Is.EqualTo(9 + 3));
        }

        [Test]
        public void TheSizesAreThoseOfTheDesign()
        {
            var sizes = Regex.Matches(Parts[0], @"font-size: ([\d.]+)px").Select(one => double.Parse(one.Groups[1].Value, CultureInfo.InvariantCulture)).ToList();
            Assert.That(sizes, Has.Count.GreaterThanOrEqualTo(4));
            Assert.That(sizes.Min(), Is.EqualTo(28), "for couch distance");
            Assert.That(Value(".sp-title", "font-size"), Is.EqualTo("40px"));
            Assert.That(Value(".sp-code", "font-size"), Is.EqualTo("64px"));
            Assert.That(Value(".sp-code", "-unity-font-definition"), Does.Contain("JetBrainsMono"));
            Assert.That(Value(".sp-face", "min-height"), Is.EqualTo("64px"));
            Assert.That(Value(".sp-button", "border-width"), Is.EqualTo("4px"));
            Assert.That(Value(".sp-button", "padding"), Is.EqualTo("4px"));
            Assert.That(Value(".sp-button", "transition-property"), Is.EqualTo("scale"), "the ring is there at once");
            Assert.That(Value(".sp-button", "transition-duration"), Is.EqualTo("120ms"));
            Assert.That(Value(".sp-focused", "scale"), Is.EqualTo("1.04"));
            Assert.That(Value(".sp-still .sp-focused", "scale"), Is.EqualTo("1"));
            foreach (var (size, height, code, tag) in new[] { ("S", 32, 16, 12), ("M", 40, 20, 12), ("L", 52, 26, 14) })
            {
                string Of(string part, string property) =>
                    (size == "M" ? null : Regex.IsMatch(Styles, $@"\.sp-size-{size}{(part.Length > 0 ? " > \\." + part : "")} \{{") ? Value($".sp-size-{size}{(part.Length > 0 ? " > ." + part : "")}", property) : null)
                    ?? Value("." + (part.Length > 0 ? part : "sp-badge"), property)!;
                Assert.That(Of("", "height"), Is.EqualTo($"{height}px"), size);
                Assert.That(Of("sp-badge-code", "font-size"), Is.EqualTo($"{code}px"), size);
                Assert.That(Of("sp-badge-tag", "font-size"), Is.EqualTo($"{tag}px"), size);
            }

            foreach (var corner in new[] { "top_left", "top_right", "bottom_left", "bottom_right" })
            {
                foreach (var side in corner.Split('_')) Assert.That(Value(".sp-" + corner, side), Is.EqualTo("48px"));
            }
        }

        [Test]
        public void TheCodeAndTheStylesNameTheSameClasses()
        {
            var code = string.Concat(Directory.GetFiles(Path.Combine(Repository.Package, "Runtime", "Unity", "Screens"), "*.cs").Select(File.ReadAllText));
            var used = Regex.Matches(code, "\"(sp-[a-z-]+)\"").Select(one => one.Groups[1].Value)
                .Concat(new[] { "sp-size-S", "sp-size-L", "sp-top_left", "sp-top_right", "sp-bottom_left", "sp-bottom_right" })
                .Where(name => name != "sp-size-" && name != "sp-")
                .ToHashSet();
            var styled = Regex.Matches(Styles, @"\.(sp-[A-Za-z_-]+)").Select(one => one.Groups[1].Value).ToHashSet();
            Assert.That(styled.Except(used), Is.Empty, "styled, but never used");
            Assert.That(used.Except(styled), Is.Empty, "used, but never styled");
        }

        /// <summary>Our own fonts, unchanged, with the licences that have to go with them.</summary>
        [Test]
        public void TheFontsAreOursAndComeWithTheirLicences()
        {
            var ours = Path.Combine(Repository.Root, "packages", "ui", "fonts");
            var fonts = Path.Combine(Files, "Fonts");
            var there = Directory.GetFiles(fonts).Where(file => !file.EndsWith(".meta", StringComparison.Ordinal)).ToList();
            foreach (var file in there)
            {
                Assert.That(File.ReadAllBytes(file), Is.EqualTo(File.ReadAllBytes(Path.Combine(ours, Path.GetFileName(file)))), file);
            }

            var named = Regex.Matches(Styles, "url\\(\"Fonts/([^\"]+)\"\\)").Select(one => one.Groups[1].Value).Distinct();
            Assert.That(there.Select(Path.GetFileName).Where(name => name!.EndsWith(".ttf", StringComparison.Ordinal)), Is.EquivalentTo(named));
            Assert.That(there.Select(Path.GetFileName), Does.Contain("OFL-FamiljenGrotesk.txt").And.Contain("OFL-JetBrainsMono.txt"));
        }

        [Test]
        public void TheFilesFindEachOther()
        {
            var panel = File.ReadAllText(Path.Combine(Files, "Panel.asset"));
            Assert.That(panel, Does.Contain($"themeUss: {{fileID: -4733365628477956816, guid: {IdOf(Path.Combine(Files, "Theme.tss"))}, type: 3}}"));
            Assert.That(Regex.Matches(panel, @"Shader: \{fileID: 91\d\d, guid: 0000000000000000f000000000000000, type: 0\}"), Has.Count.EqualTo(3));
            var editor = Path.Combine(Repository.Package, "Editor");
            Assert.That(File.ReadAllText(Path.Combine(editor, "LinkFile.cs")), Does.Contain($"\"{IdOf(Path.Combine(editor, "link.xml"))}\""));
            var code = File.ReadAllText(Path.Combine(Repository.Package, "Runtime", "Unity", "Screens", "ScreenPanel.cs"));
            foreach (Match one in Regex.Matches(code, @"Load<(\w+)>\(""StreamerPay/(\w+)""\)"))
            {
                Assert.That(Directory.GetFiles(Files, one.Groups[2].Value + ".*").Length, Is.EqualTo(2), one.Value);
            }
        }

        /// <summary>What the SDK makes by hand, and what .NET looks up behind it, stays in a build.</summary>
        [Test]
        public void TheLinkFileKeepsEveryClassThatTheCoreMakes()
        {
            var link = File.ReadAllText(Path.Combine(Repository.Package, "Editor", "link.xml"));
            var core = string.Concat(Directory.GetFiles(Path.Combine(Repository.Package, "Runtime", "Core"), "*.cs").Select(File.ReadAllText));
            var made = Regex.Matches(core, @"new (\w*(?:SHA256|SHA256Managed|CryptoServiceProvider|AesManaged))\b").Select(one => one.Groups[1].Value).Distinct().ToList();
            Assert.That(made, Has.Count.GreaterThanOrEqualTo(4));
            Assert.That(made.Where(name => !link.Contains($"System.Security.Cryptography.{name}\"")), Is.Empty);
            Assert.That(core, Does.Not.Match(@"(SHA256|Aes|RSA|HMAC)\.Create\("), "looked up by name, so the linker does not see it");
        }
    }
}
