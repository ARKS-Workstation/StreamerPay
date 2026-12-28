using System.Collections.Generic;
using System.Linq;
using NUnit.Framework;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>Every signed vector of <c>sdks/conformance/vectors</c> (plan 8.3, 8.4).</summary>
    internal sealed class SignatureTests
    {
        private static readonly JsonObject Licences = Repository.Vectors("TEST-licence-tokens");
        private static readonly JsonObject Manifests = Repository.Vectors("TEST-manifests");
        private static readonly JsonObject Sequences = Repository.Vectors("TEST-manifest-sequences");

        private static IEnumerable<TestCaseData> LicenceCases() => Named(Licences, "cases");

        private static IEnumerable<TestCaseData> ManifestCases() => Named(Manifests, "cases");

        private static IEnumerable<TestCaseData> SequenceCases() => Named(Sequences, "scenarios");

        private static IEnumerable<TestCaseData> Named(JsonObject file, string list) =>
            file.List(list)!.Cast<JsonObject>().Select(one => new TestCaseData(one).SetArgDisplayNames(one.Text("name")!));

        [TestCaseSource(nameof(LicenceCases))]
        public void ALicenceToken(JsonObject one)
        {
            var expected = Licences.Object("expected")!;
            var claims = LicenceTokens.Verify(
                string.Join(".", one.List("jwt_parts")!),
                TestKeys.Trusted(Licences),
                expected.Text("iss")!,
                expected.Text("game")!,
                expected.Text("install_id")!,
                (long)Licences.Number("now")!.Value * 1000);
            Assert.That(claims != null, Is.EqualTo(one.Flag("accept")));
            if (claims == null) return;
            var said = one.Object("claims")!;
            Assert.That(claims.Id, Is.EqualTo(said.Text("jti")));
            Assert.That(claims.Kind, Is.EqualTo(said.Text("kind")));
            Assert.That(claims.IssuedAt, Is.EqualTo(said.Number("iat")));
            Assert.That(claims.ExpiresAt, Is.EqualTo(said.Number("exp")));
        }

        [TestCaseSource(nameof(ManifestCases))]
        public void AManifest(JsonObject one)
        {
            var manifest = Accept(one, Manifests.Object("asked_for")!, Manifests, null);
            Assert.That(manifest != null, Is.EqualTo(one.Flag("accept")));
            if (manifest == null) return;
            var said = one.Object("manifest")!;
            Assert.That(manifest.Version, Is.EqualTo(said.Text("version")));
            Assert.That(manifest.Required, Is.EqualTo(said.Flag("required")));
            Assert.That(manifest.MinSupported, Is.EqualTo(said.Text("min_supported")));
            Assert.That(manifest.Notes, Is.EqualTo(said.Text("notes")));
            Assert.That(manifest.Sequence, Is.EqualTo(said.Number("manifest_seq")));
        }

        [TestCaseSource(nameof(SequenceCases))]
        public void ASequenceOfManifests(JsonObject scenario)
        {
            var remembered = new Dictionary<string, double>();
            foreach (var step in scenario.List("steps")!.Cast<JsonObject>())
            {
                var askedFor = step.Object("asked_for")!;
                var target = $"{askedFor.Text("game")} {askedFor.Text("platform")} {askedFor.Text("channel")}";
                var last = remembered.TryGetValue(target, out var sequence) ? sequence : (double?)null;
                var manifest = Accept(step, askedFor, Sequences, last);
                Assert.That(manifest != null, Is.EqualTo(step.Flag("accept")));
                if (manifest != null) remembered[target] = manifest.Sequence;
                Assert.That(remembered[target], Is.EqualTo(step.Number("last_seq")));
            }
        }

        [Test]
        public void EveryVectorIsRead()
        {
            Assert.That(LicenceCases().Count(), Is.GreaterThanOrEqualTo(38));
            Assert.That(ManifestCases().Count(), Is.GreaterThanOrEqualTo(27));
            Assert.That(SequenceCases().Count(), Is.GreaterThanOrEqualTo(6));
        }

        [Test]
        public void AKeyWithAMistakeInItIsRefused()
        {
            var good = TestKeys.Public("TEST-release-current");
            Assert.That(new TrustedKeys(new[] { good }).Has(good.Id), Is.True);
            foreach (var bad in new[]
            {
                new PublicKey("", good.Modulus, good.Exponent),
                new PublicKey(good.Id, good.Modulus + "=", good.Exponent),
                new PublicKey(good.Id, good.Modulus.Substring(0, 200), good.Exponent),
                new PublicKey(good.Id, "<n>", good.Exponent),
                new PublicKey(good.Id, good.Modulus, ""),
            })
            {
                Assert.That(() => new TrustedKeys(new[] { bad }), Throws.ArgumentException);
            }

            Assert.That(() => new TrustedKeys(new[] { good, good }), Throws.ArgumentException);
        }

        private static ReleaseManifest? Accept(JsonObject one, JsonObject askedFor, JsonObject file, double? last)
        {
            var signed = SignedManifest.Read(one.Object("signed")!);
            return signed == null
                ? null
                : ReleaseManifest.Accept(
                    signed,
                    TestKeys.Trusted(file),
                    askedFor.Text("game")!,
                    askedFor.Text("platform")!,
                    askedFor.Text("channel")!,
                    Moment.Read(file.Text("now"))!.Value,
                    last);
        }
    }
}
