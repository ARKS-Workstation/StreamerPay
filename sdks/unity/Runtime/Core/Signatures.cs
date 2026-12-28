#nullable enable
using System;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Text;

namespace StreamerPaySdk.Core
{
    /// <summary>A public key as <c>packages/config/signing-keys.json</c> has it.</summary>
    internal sealed class PublicKey
    {
        public PublicKey(string id, string modulus, string exponent)
        {
            Id = id;
            Modulus = modulus;
            Exponent = exponent;
        }

        /// <summary>Its <c>kid</c>.</summary>
        public string Id { get; }

        /// <summary>Its <c>n</c>, in base64url.</summary>
        public string Modulus { get; }

        /// <summary>Its <c>e</c>, in base64url.</summary>
        public string Exponent { get; }
    }

    /// <summary>
    /// The public keys that a build ships with. RSASSA-PKCS1-v1_5 with SHA-256 is all they check
    /// (plan 8.4): nobody who writes a signature gets to choose how it is checked.
    /// </summary>
    internal sealed class TrustedKeys
    {
        private const int LeastBytes = 2048 / 8;

        private readonly Dictionary<string, RSAParameters> _keys =
            new Dictionary<string, RSAParameters>(StringComparer.Ordinal);

        /// <summary>Refuses a key with a mistake in it.</summary>
        public TrustedKeys(IEnumerable<PublicKey> keys)
        {
            foreach (var key in keys)
            {
                var modulus = Shape.FromBase64Url(key.Modulus);
                var exponent = Shape.FromBase64Url(key.Exponent);
                if (!Shape.IsKeyId(key.Id)) throw new ArgumentException("A public key has no ID, or a wrong one.");
                if (_keys.ContainsKey(key.Id)) throw new ArgumentException($"The public key {key.Id} is there twice.");
                if (modulus == null || modulus.Length < LeastBytes || modulus[0] == 0 || exponent == null)
                {
                    throw new ArgumentException($"The n or e of the public key {key.Id} is not one.");
                }

                _keys.Add(key.Id, new RSAParameters { Modulus = modulus, Exponent = exponent });
            }
        }

        public int Count => _keys.Count;

        public bool Has(string id) => _keys.ContainsKey(id);

        public bool Verify(string id, byte[] signed, byte[] signature)
        {
            if (!_keys.TryGetValue(id, out var key) || signature.Length != key.Modulus!.Length) return false;
            // Made by hand instead of with `Create`, which looks its class up by name: Unity's linker
            // would not see that the class is needed.
            using (var hash = new SHA256Managed())
            using (var rsa = new RSACryptoServiceProvider())
            {
                rsa.ImportParameters(key);
                try
                {
                    return rsa.VerifyHash(
                        hash.ComputeHash(signed),
                        signature,
                        HashAlgorithmName.SHA256,
                        RSASignaturePadding.Pkcs1);
                }
                catch (CryptographicException)
                {
                    return false;
                }
            }
        }
    }

    /// <summary>What a licence token says (<c>LicenceClaims</c>).</summary>
    internal sealed class LicenceClaims
    {
        public LicenceClaims(string id, string kind, double issuedAt, double expiresAt)
        {
            Id = id;
            Kind = kind;
            IssuedAt = issuedAt;
            ExpiresAt = expiresAt;
        }

        /// <summary>Its <c>jti</c>.</summary>
        public string Id { get; }

        /// <summary><c>purchase</c>, <c>creator</c>, <c>playtest</c> or <c>review</c>.</summary>
        public string Kind { get; }

        public bool IsCreator => Kind == "creator";

        /// <summary>In seconds since 1970.</summary>
        public double IssuedAt { get; }

        /// <summary>In seconds since 1970.</summary>
        public double ExpiresAt { get; }
    }

    /// <summary>Licence tokens (plan 8.3): the signed JWTs that let a game play without a connection.</summary>
    internal static class LicenceTokens
    {
        public const int MaxLength = 4096;

        /// <summary>
        /// What the token says, if it is one of ours for this game and this install and holds at this
        /// moment. Otherwise null.
        /// </summary>
        public static LicenceClaims? Verify(
            string token,
            TrustedKeys trusted,
            string issuer,
            string game,
            string installId,
            long now)
        {
            var parts = token.Split('.');
            if (token.Length > MaxLength || parts.Length != 3 || !(Part(parts[0]) is { } header)) return null;
            // Before anything else in it: whoever writes a token does not choose how it is checked. And
            // `crit` names extensions that whoever checks it must know (RFC 7515). There are none.
            if (header.Text("alg") != "RS256" || header.Text("typ") != "licence+jwt") return null;
            var key = header.Text("kid");
            if (key == null || !trusted.Has(key) || header.ContainsKey("crit")) return null;
            var signed = Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]);
            var signature = Shape.FromBase64Url(parts[2]);
            if (signature == null || !trusted.Verify(key, signed, signature)) return null;

            if (!(Part(parts[1]) is { } claims)) return null;
            if (claims.Text("iss") != issuer || claims.Text("aud") != "streamerpay-game") return null;
            var (id, kind) = (claims.Text("jti"), claims.Text("kind"));
            var (issuedAt, expiresAt) = (claims.Whole("iat", 0), claims.Whole("exp", 0));
            var shaped = Shape.IsUuid(id)
                && Shape.IsUuid(claims.Text("entitlement_id"))
                && (kind == "purchase" || kind == "creator" || kind == "playtest" || kind == "review")
                && issuedAt != null
                && expiresAt != null;
            if (!shaped || claims.Text("game") != game) return null;
            if (!string.Equals(claims.Text("install_id"), installId, StringComparison.OrdinalIgnoreCase)) return null;
            if (expiresAt!.Value * 1000 <= now) return null;
            return new LicenceClaims(id!, kind!, issuedAt!.Value, expiresAt.Value);
        }

        private static JsonObject? Part(string part) =>
            Shape.FromBase64Url(part) is { } bytes && Json.TryRead(bytes, out var value) ? value as JsonObject : null;
    }

    /// <summary>What a signed manifest says about a release (<c>ReleaseManifest</c>).</summary>
    internal sealed class ReleaseManifest
    {
        private ReleaseManifest(
            string channel,
            string version,
            bool required,
            string minSupported,
            string notes,
            double sequence)
        {
            Channel = channel;
            Version = version;
            Required = required;
            MinSupported = minSupported;
            Notes = notes;
            Sequence = sequence;
        }

        public string Channel { get; }

        public string Version { get; }

        public bool Required { get; }

        /// <summary>The oldest version that is still supported.</summary>
        public string MinSupported { get; }

        public string Notes { get; }

        /// <summary>Its <c>manifest_seq</c>, which only goes up.</summary>
        public double Sequence { get; }

        /// <summary>
        /// What the manifest says, if a game takes it (the five steps the contract gives with
        /// <c>SignedManifest</c>): a trusted key signed exactly these bytes, it is for this game,
        /// platform and channel, it has not expired, and it is no older than the last one the game
        /// took. Otherwise null, and the game keeps the version it runs.
        /// </summary>
        public static ReleaseManifest? Accept(
            SignedManifest signed,
            TrustedKeys trusted,
            string game,
            string platform,
            string channel,
            long now,
            double? lastSequence)
        {
            var payload = Shape.FromBase64(signed.Payload);
            var signature = Shape.FromBase64(signed.Signature);
            if (payload == null || signature == null || !trusted.Verify(signed.KeyId, payload, signature)) return null;
            if (!Json.TryRead(payload, out var value) || !(value is JsonObject said)) return null;
            var (version, least) = (said.Text("version"), said.Text("min_supported"));
            var (required, notes) = (said.Flag("required"), said.Text("notes"));
            var (sequence, expiresAt) = (said.Whole("manifest_seq", 1), Moment.Read(said.Text("expires_at")));
            var shaped = Shape.IsVersion(version)
                && Shape.IsVersion(least)
                && required != null
                && Shape.IsText(notes, 0, 10_000)
                && said.Whole("size", 1) != null
                && Shape.IsSha256(said.Text("sha256"))
                && Moment.Read(said.Text("issued_at")) != null
                && expiresAt != null
                && sequence != null;
            if (!shaped) return null;
            if (said.Text("game") != game || said.Text("platform") != platform) return null;
            if (said.Text("channel") != channel || expiresAt!.Value <= now) return null;
            if (lastSequence != null && sequence!.Value < lastSequence.Value) return null;
            return new ReleaseManifest(channel, version!, required!.Value, least!, notes!, sequence!.Value);
        }
    }
}
