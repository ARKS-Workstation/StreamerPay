using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using StreamerPaySdk.Core;

namespace StreamerPaySdk.Tests
{
    /// <summary>The published TEST keys, private halves included.</summary>
    internal static class TestKeys
    {
        private static readonly List<JsonObject> All =
            Repository.Vectors("TEST-keys").List("keys")!.Cast<JsonObject>().ToList();

        private static JsonObject Jwk(string id) => All.Single(one => one.Text("kid") == id).Object("jwk")!;

        public static PublicKey Public(string id) => new PublicKey(id, Jwk(id).Text("n")!, Jwk(id).Text("e")!);

        /// <summary>The keys that a file of vectors says a game trusts.</summary>
        public static TrustedKeys Trusted(JsonObject file) =>
            new TrustedKeys(file.List("trusted_kids")!.Cast<string>().Select(Public));

        public static byte[] Sign(string id, byte[] bytes)
        {
            byte[] Part(string name) => Shape.FromBase64Url(Jwk(id).Text(name))!;
            using var rsa = RSA.Create(new RSAParameters
            {
                Modulus = Part("n"),
                Exponent = Part("e"),
                D = Part("d"),
                P = Part("p"),
                Q = Part("q"),
                DP = Part("dp"),
                DQ = Part("dq"),
                InverseQ = Part("qi"),
            });
            return rsa.SignData(bytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        }

        /// <summary>A licence token as our server signs it. Times in seconds.</summary>
        public static string Licence(string installId, string kind, long issuedAt, long expiresAt)
        {
            const string id = "TEST-licence-current";
            var header = new JsonObject { ["alg"] = "RS256", ["typ"] = "licence+jwt", ["kid"] = id };
            var claims = new JsonObject
            {
                ["iss"] = "streamerpay-test",
                ["aud"] = "streamerpay-game",
                ["jti"] = Request.NewId(),
                ["iat"] = issuedAt,
                ["exp"] = expiresAt,
                ["entitlement_id"] = Request.NewId(),
                ["game"] = "horror",
                ["kind"] = kind,
                ["install_id"] = installId,
            };
            var signed = Url(Json.Bytes(header)) + "." + Url(Json.Bytes(claims));
            return signed + "." + Url(Sign(id, Encoding.ASCII.GetBytes(signed)));
        }

        public static JsonObject Manifest(JsonObject manifest)
        {
            const string id = "TEST-release-current";
            var bytes = Json.Bytes(manifest);
            return new JsonObject
            {
                ["payload_b64"] = Convert.ToBase64String(bytes),
                ["sig_b64"] = Convert.ToBase64String(Sign(id, bytes)),
                ["key_id"] = id,
            };
        }

        private static string Url(byte[] bytes) =>
            Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }
}
