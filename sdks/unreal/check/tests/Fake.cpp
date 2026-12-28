#include "Fake.h"

#include "Crypto.h"
#include "Tests.h"
#include "Text.h"

#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/param_build.h>

#include <memory>

using namespace StreamerPay;

bool FakeEngine::Waits(const std::string& Path) const
{
	for (const Pending& One : Waiting)
	{
		if (One.Request.Url.find(Path) != std::string::npos)
		{
			return true;
		}
	}
	return false;
}

bool FakeEngine::Answer(const std::string& Path, int Status, const std::string& Body)
{
	constexpr const char* Days[] = {"Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"};
	constexpr const char* Months[] = {
		"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
	const Millis Theirs = Clock + Ahead * SecondMs;
	const std::string Time = ToTimestamp(Theirs);
	for (size_t At = 0; At < Waiting.size(); ++At)
	{
		if (Waiting[At].Request.Url.find(Path) != std::string::npos)
		{
			const Pending One = std::move(Waiting[At]);
			Waiting.erase(Waiting.begin() + static_cast<std::ptrdiff_t>(At));
			HttpAnswer Said;
			Said.Status = Status;
			Said.Body = Body;
			Said.Date = std::string(Days[Theirs / DayMs % 7]) + ", " + Time.substr(8, 2) + " " +
						Months[(Time[5] - '0') * 10 + Time[6] - '0' - 1] + " " + Time.substr(0, 4) + " " +
						Time.substr(11, 8) + " GMT";
			One.Done(Said);
			return true;
		}
	}
	return false;
}

void FakeEngine::Drop()
{
	for (const Pending& One : std::exchange(Waiting, {}))
	{
		One.Done({});
	}
}

Json FakeEngine::Body(const std::string& Path) const
{
	for (auto One = Sent.rbegin(); One != Sent.rend(); ++One)
	{
		if (One->Url.find(Path) != std::string::npos)
		{
			return Json::Read(One->Body).value_or(Json());
		}
	}
	return {};
}

size_t FakeEngine::Count(const std::string& Path) const
{
	size_t Found = 0;
	for (const HttpRequest& One : Sent)
	{
		Found += One.Url.find(Path) != std::string::npos ? 1 : 0;
	}
	return Found;
}

namespace
{

/** The published private half of a TEST key signs this (RS256). */
std::string Sign(const std::string& Kid, const std::string& Bytes)
{
	static const Json File = Testing::ReadFile("sdks/conformance/vectors/TEST-keys.json");
	for (const Json& Key : Testing::At(File, "keys").Items())
	{
		if (Testing::Text(Key, "kid") != Kid)
		{
			continue;
		}
		const Json& Jwk = Testing::At(Key, "jwk");
		OSSL_PARAM_BLD* Build = OSSL_PARAM_BLD_new();
		std::vector<BIGNUM*> Numbers;
		for (const auto& [Name, Param] : {std::pair{"n", OSSL_PKEY_PARAM_RSA_N},
				 std::pair{"e", OSSL_PKEY_PARAM_RSA_E}, std::pair{"d", OSSL_PKEY_PARAM_RSA_D}})
		{
			const std::string Part = *FromBase64Url(Testing::Text(Jwk, Name));
			Numbers.push_back(BN_bin2bn(
				reinterpret_cast<const unsigned char*>(Part.data()), static_cast<int>(Part.size()), nullptr));
			OSSL_PARAM_BLD_push_BN(Build, Param, Numbers.back());
		}
		OSSL_PARAM* Params = OSSL_PARAM_BLD_to_param(Build);
		EVP_PKEY_CTX* Context = EVP_PKEY_CTX_new_from_name(nullptr, "RSA", nullptr);
		EVP_PKEY* Private = nullptr;
		EVP_PKEY_fromdata_init(Context);
		EVP_PKEY_fromdata(Context, &Private, EVP_PKEY_KEYPAIR, Params);
		EVP_MD_CTX* Signing = EVP_MD_CTX_new();
		EVP_DigestSignInit(Signing, nullptr, EVP_sha256(), nullptr, Private);
		std::string Signature(384, '\0');
		size_t Length = Signature.size();
		EVP_DigestSign(Signing, reinterpret_cast<unsigned char*>(Signature.data()), &Length,
			reinterpret_cast<const unsigned char*>(Bytes.data()), Bytes.size());
		EVP_MD_CTX_free(Signing);
		EVP_PKEY_free(Private);
		EVP_PKEY_CTX_free(Context);
		OSSL_PARAM_free(Params);
		OSSL_PARAM_BLD_free(Build);
		for (BIGNUM* Number : Numbers)
		{
			BN_free(Number);
		}
		return Signature;
	}
	return {};
}

std::string& TokenId()
{
	static std::string Id;
	return Id;
}

}

namespace FakeServer
{

GameConfig Config()
{
	GameConfig Out;
	Out.Api = "http://127.0.0.1:4010";
	Out.Game = "horror";
	Out.Platform = "windows";
	Out.Channel = "stable";
	Out.Version = "1.2.0";
	Out.Issuer = "streamerpay-test";
	const Json File = Testing::ReadFile("sdks/conformance/vectors/TEST-keys.json");
	for (const Json& Key : Testing::At(File, "keys").Items())
	{
		if (Testing::Text(Key, "slot") != "unknown")
		{
			const Json& Jwk = Testing::At(Key, "jwk");
			(Testing::Text(Key, "purpose") == "licence" ? Out.LicenceKeys : Out.ReleaseKeys)
				.push_back({Testing::Text(Key, "kid"), Testing::Text(Jwk, "n"), Testing::Text(Jwk, "e")});
		}
	}
	return Out;
}

std::string Tokens(int64_t Now, const std::string& InstallId, const std::string& Kind)
{
	TokenId() = RandomUuid();
	Json Claims = Json::Object();
	Claims.Set("iss", "streamerpay-test").Set("aud", "streamerpay-game").Set("jti", TokenId());
	Claims.Set("iat", Json::Number(Now / SecondMs))
		.Set("exp", Json::Number(Now / SecondMs + 30 * DaySeconds));
	Claims.Set("entitlement_id", RandomUuid())
		.Set("game", "horror")
		.Set("kind", Kind)
		.Set("install_id", InstallId);
	const std::string Signed =
		ToBase64Url("{\"alg\":\"RS256\",\"typ\":\"licence+jwt\",\"kid\":\"TEST-licence-current\"}") + "." +
		ToBase64Url(Claims.Write());
	Json Out = Json::Object();
	Out.Set("token_type", "Bearer").Set("expires_in", Json::Number(30 * DaySeconds));
	Out.Set("licence_token", Signed + "." + ToBase64Url(Sign("TEST-licence-current", Signed)));
	Out.Set("refresh_token", "refresh." + RandomUuid());
	return Out.Write();
}

std::string LastTokenId()
{
	return TokenId();
}

std::string Codes(const std::string& EulaVersion)
{
	return "{\"device_code\":\"device." + RandomUuid() +
		   "\",\"user_code\":\"WDJBMJHT\",\"verification_uri\":\"https://streamerpay.example/"
		   "activate\",\"expires_in\":900,"
		   "\"interval\":5,\"eula\":{\"version\":\"" +
		   EulaVersion + "\",\"url\":\"https://streamerpay.example/terms/game-licence\"}}";
}

std::string Manifest(int64_t Sequence, const std::string& Version, bool bRequired, const std::string& Notes)
{
	Json Payload = Json::Object();
	Payload.Set("game", "horror").Set("platform", "windows").Set("channel", "stable").Set("version", Version);
	Payload.Set("required", Json::Flag(bRequired))
		.Set("min_supported", "1.0.0")
		.Set("size", Json::Number(5368709120));
	Payload.Set("notes", Notes).Set("sha256", std::string(64, 'a')).Set("issued_at", "2027-03-01T08:00:00Z");
	Payload.Set("expires_at", "2028-03-01T08:00:00Z").Set("manifest_seq", Json::Number(Sequence));
	const std::string Bytes = Payload.Write();
	Json Out = Json::Object();
	Out.Set("payload_b64", ToBase64(Bytes)).Set("sig_b64", ToBase64(Sign("TEST-release-current", Bytes)));
	return Out.Set("key_id", "TEST-release-current").Write();
}

std::string Error(const std::string& Code)
{
	return "{\"error\":{\"code\":\"" + Code + "\",\"message\":\"\",\"requestId\":\"test\"}}";
}

std::string Badge(bool bSaleFlash)
{
	return std::string(
			   "{\"enabled\":true,\"text\":\"Code MAYA - streamerpay.example\",\"label\":\"Code\",\"code\":"
			   "\"MAYA\",\"site\":\"streamerpay.example\",\"tag\":\"AFFILIATE\",\"position\":null,\"size\":"
			   "\"M\","
			   "\"opacity\":90,\"sale_flash\":") +
		   (bSaleFlash ? "true}" : "false}");
}

void Activate(FakeEngine& Device, GameClient& Client, const std::string& Kind)
{
	Client.Activate();
	Client.Update();
	const std::string InstallId = Testing::Text(Device.Body("/device-codes"), "install_id");
	Device.Answer("/device-codes", 200, Codes());
	Client.Update();
	Client.AcceptEula();
	Device.Pass(5);
	Client.Update();
	Device.Answer("/token", 200, Tokens(Device.Clock, InstallId, Kind));
	Client.Update();
	Testing::Check(Client.MayPlay(), "the activation of this test goes well", __FILE__, __LINE__);
}

}
