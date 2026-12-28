#include "Tests.h"

#include "Crypto.h"
#include "Tokens.h"

#include <map>

using namespace StreamerPay;

namespace
{

constexpr const char* Folder = "sdks/conformance/vectors/";

/** The current and the next key of a kind: what a build ships with. */
std::vector<PublicKey> ShippedKeys(const std::string& Purpose)
{
	std::vector<PublicKey> Keys;
	const Json File = Testing::ReadFile(std::string(Folder) + "TEST-keys.json");
	for (const Json& Key : Testing::At(File, "keys").Items())
	{
		if (Testing::Text(Key, "purpose") == Purpose && Testing::Text(Key, "slot") != "unknown")
		{
			const Json& Jwk = Testing::At(Key, "jwk");
			Keys.push_back({Testing::Text(Key, "kid"), Testing::Text(Jwk, "n"), Testing::Text(Jwk, "e")});
		}
	}
	return Keys;
}

const char* NameOf(EVerdict Verdict)
{
	constexpr const char* Names[] = {"", "malformed", "wrong_algorithm", "unknown_key", "bad_signature",
		"wrong_issuer", "wrong_audience", "wrong_game", "wrong_install", "wrong_target", "expired",
		"older_sequence"};
	return Names[static_cast<size_t>(Verdict)];
}

/** Whether the verdict is the one of the file: taken, or refused for the reason that it gives. */
void ExpectVerdict(const Json& Case, EVerdict Verdict)
{
	const bool bAccept = Testing::At(Case, "accept").AsFlag() == true;
	const std::string Expected = bAccept ? "" : Testing::Text(Case, "reason");
	Testing::Check(Expected == NameOf(Verdict), "the verdict", __FILE__, __LINE__, NameOf(Verdict));
}

ManifestCheck CheckFor(const TrustedKeys& Trusted, const Json& Target, const Json& File)
{
	return {Trusted, Testing::Text(Target, "game"), Testing::Text(Target, "platform"),
		Testing::Text(Target, "channel"), FromTimestamp(Testing::Text(File, "now")).value_or(0),
		std::nullopt};
}

}

void TestVectors()
{
	Testing::Begin("The TEST keys");
	const Json Keys = Testing::ReadFile(std::string(Folder) + "TEST-keys.json");
	for (const Json& Key : Testing::At(Keys, "keys").Items())
	{
		// The key that is made from the numbers is the one in the PEM file, byte for byte.
		std::string Pem;
		for (const char Letter : Testing::Text(Key, "public_pem").substr(26))
		{
			if (Letter == '-')
			{
				break;
			}
			Pem += Letter == '\n' ? "" : std::string(1, Letter);
		}
		const Json& Jwk = Testing::At(Key, "jwk");
		const PublicKey Numbers = {
			Testing::Text(Key, "kid"), Testing::Text(Jwk, "n"), Testing::Text(Jwk, "e")};
		EXPECT(!Pem.empty() && ToBase64(PublicKeyBytes(Numbers)) == Pem);
		EXPECT(TrustedKeys({Numbers}).Has(Numbers.Kid));
		EXPECT(!TrustedKeys({{Numbers.Kid, Numbers.N, "Aw"}}).Has(Numbers.Kid));
		EXPECT(!TrustedKeys({{Numbers.Kid, Numbers.N.substr(4), Numbers.E}}).Has(Numbers.Kid));
	}

	int Count = 0;
	const TrustedKeys Licences(ShippedKeys("licence"));
	const Json Tokens = Testing::ReadFile(std::string(Folder) + "TEST-licence-tokens.json");
	const Json& Expected = Testing::At(Tokens, "expected");
	const LicenceCheck Check = {Licences, Testing::Text(Expected, "iss"), Testing::Text(Expected, "game"),
		Testing::Text(Expected, "install_id"), Testing::At(Tokens, "now").AsWhole().value_or(0) * SecondMs};
	for (const Json& Case : Testing::At(Tokens, "cases").Items())
	{
		Testing::Begin("Licence token: " + Testing::Text(Case, "name"));
		std::string Token;
		for (const Json& Part : Testing::At(Case, "jwt_parts").Items())
		{
			Token += (Token.empty() ? "" : ".") + *Part.AsText();
		}
		LicenceClaims Claims;
		const EVerdict Verdict = CheckLicenceToken(Token, Check, Claims);
		ExpectVerdict(Case, Verdict);
		if (Verdict == EVerdict::Good)
		{
			const Json& Given = Testing::At(Case, "claims");
			EXPECT_SAME(Claims.Id, Testing::Text(Given, "jti"));
			EXPECT_SAME(Claims.Kind, Testing::Text(Given, "kind"));
			EXPECT(Claims.ExpiresAt == Testing::At(Given, "exp").AsWhole());
			EXPECT(Claims.IssuedAt == Testing::At(Given, "iat").AsWhole());
		}
		++Count;
	}
	Testing::Begin("Every licence token of the vectors was there");
	EXPECT(Count == 38);

	Count = 0;
	const TrustedKeys Releases(ShippedKeys("release"));
	const Json Manifests = Testing::ReadFile(std::string(Folder) + "TEST-manifests.json");
	for (const Json& Case : Testing::At(Manifests, "cases").Items())
	{
		Testing::Begin("Manifest: " + Testing::Text(Case, "name"));
		ReleaseManifest Manifest;
		const EVerdict Verdict = CheckManifest(Testing::At(Case, "signed"),
			CheckFor(Releases, Testing::At(Manifests, "asked_for"), Manifests), Manifest);
		ExpectVerdict(Case, Verdict);
		if (Verdict == EVerdict::Good)
		{
			const Json& Given = Testing::At(Case, "manifest");
			EXPECT_SAME(Manifest.Version, Testing::Text(Given, "version"));
			EXPECT_SAME(Manifest.Notes, Testing::Text(Given, "notes"));
			EXPECT(Manifest.ManifestSeq == Testing::At(Given, "manifest_seq").AsWhole());
			EXPECT(Manifest.bRequired == Testing::At(Given, "required").AsFlag());
		}
		++Count;
	}
	Testing::Begin("Every manifest of the vectors was there");
	EXPECT(Count == 27);

	Count = 0;
	const Json Sequences = Testing::ReadFile(std::string(Folder) + "TEST-manifest-sequences.json");
	for (const Json& Scenario : Testing::At(Sequences, "scenarios").Items())
	{
		Testing::Begin("Manifests in a row: " + Testing::Text(Scenario, "name"));
		std::map<std::string, int64_t> Last;
		for (const Json& Step : Testing::At(Scenario, "steps").Items())
		{
			ManifestCheck Next = CheckFor(Releases, Testing::At(Step, "asked_for"), Sequences);
			if (Last.count(Next.Channel) > 0)
			{
				Next.LastSeq = Last[Next.Channel];
			}
			ReleaseManifest Manifest;
			const EVerdict Verdict = CheckManifest(Testing::At(Step, "signed"), Next, Manifest);
			ExpectVerdict(Step, Verdict);
			if (Verdict == EVerdict::Good)
			{
				Last[Next.Channel] = Manifest.ManifestSeq;
			}
			const Json& Remembered = Testing::At(Step, "last_seq");
			EXPECT(Remembered.IsNull() ? Last.count(Next.Channel) == 0
									   : Last[Next.Channel] == Remembered.AsWhole());
		}
		++Count;
	}
	Testing::Begin("Every row of the vectors was there");
	EXPECT(Count == 6);
}
