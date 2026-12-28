#include "Fake.h"
#include "Tests.h"

#include "StreamerPayCore/BuildSettings.h"
#include "StreamerPayCore/Net.h"
#include "Text.h"

#include <functional>

using namespace StreamerPay;

namespace
{

/** What is said about the settings of a good build in which this was changed. */
std::string After(const std::function<void(GameConfig&)>& Change, bool bForPlayers)
{
	GameConfig Config = FakeServer::Config();
	for (std::vector<PublicKey>* Keys : {&Config.LicenceKeys, &Config.ReleaseKeys})
	{
		for (PublicKey& Key : *Keys)
		{
			Key.Kid = Key.Kid.substr(5);
		}
	}
	Config.Api = "https://api.streamerpay.example";
	Config.Issuer = "streamerpay";
	Change(Config);
	return FindProblem(Config, bForPlayers);
}

}

void TestConfig()
{
	Testing::Begin("Settings: a good build");
	EXPECT_SAME(After([](GameConfig&) {}, true), "");
	EXPECT_SAME(FindProblem(FakeServer::Config(), false), "");

	Testing::Begin("Settings: a build for players takes no plain HTTP and no TEST key");
	EXPECT(FindProblem(FakeServer::Config(), true).find("https") != std::string::npos);
	EXPECT(After([](GameConfig& Config) { Config.LicenceKeys[1].Kid = "TEST-licence-next"; }, true)
			   .find("TEST key") != std::string::npos);
	EXPECT(After([](GameConfig& Config) { Config.ReleaseKeys[0].Kid = "Test-release"; }, true)
			   .find("TEST key") != std::string::npos);

	Testing::Begin("Settings: what is missing or wrong is named");
	const std::pair<std::function<void(GameConfig&)>, const char*> Mistakes[] = {
		{[](GameConfig& Config) { Config.Api = ""; }, "API address"},
		{[](GameConfig& Config) { Config.Api = "api.streamerpay.example"; }, "API address"},
		{[](GameConfig& Config) { Config.Api = "https://api.streamerpay.example/v1"; }, "API address"},
		{[](GameConfig& Config) { Config.Game = "Horror"; }, "game ID"},
		{[](GameConfig& Config) { Config.Platform = "linux"; }, "platform"},
		{[](GameConfig& Config) { Config.Channel = "beta"; }, "channel"},
		{[](GameConfig& Config) { Config.Version = "1.3"; }, "version"},
		{[](GameConfig& Config) { Config.Issuer = "somebody"; }, "issuer"},
		{[](GameConfig& Config) { Config.LicenceKeys.clear(); }, "no licence key"},
		{[](GameConfig& Config) { Config.ReleaseKeys.clear(); }, "no release key"},
		{[](GameConfig& Config) { Config.LicenceKeys[0].N += "A"; }, "not a readable"},
		{[](GameConfig& Config) { Config.LicenceKeys[0].N = "PASTE-THE-KEY"; }, "not a readable"},
		{[](GameConfig& Config) { Config.ReleaseKeys[1].Kid = Config.ReleaseKeys[0].Kid; }, "twice"},
	};
	for (const auto& [Change, Expected] : Mistakes)
	{
		const std::string Said = After(Change, false);
		Testing::Check(Said.find(Expected) != std::string::npos, Expected, __FILE__, __LINE__, Said);
	}

	Testing::Begin(
		"Settings: a build for players reads them from the packaged file, as the editor writes it");
	const GameConfig Test = FakeServer::Config();
	const auto Keys = [](const std::vector<PublicKey>& From)
	{
		std::string Out;
		for (const PublicKey& Key : From)
		{
			Out += std::string(Out.empty() ? "((" : ",(") + "Id=\"" + Key.Kid + "\",Modulus=\"" + Key.N +
				   "\",Exponent=\"AQAB\")";
		}
		return Out + ")";
	};
	const std::string Own =
		"\xEF\xBB\xBF; a "
		"comment\r\n[/Script/EngineSettings.GeneralProjectSettings]\r\nProjectVersion=1.4.0\r\n\r\n"
		"[/Script/Other.Settings]\r\nbEnabled=False\r\n[/Script/"
		"StreamerPay.StreamerPaySettings]\r\nbEnabled=True\r\n"
		"Channel=Playtest\r\nRelease=(ApiAddress=\"https://"
		"api.streamerpay.example\",GameId=\"horror\",Issuer="
		"\"streamerpay-staging\",LicenceKeys=" +
		Keys(Test.LicenceKeys) + ",ReleaseKeys=" + Keys(Test.ReleaseKeys) +
		")\r\nLibraryAddress=\"https://x.example\"\r\n";
	BuildSettings Read = ReadBuildSettings(Own);
	EXPECT(Read.bEnabled && Read.Config.LicenceKeys.size() == 2 && Read.Config.ReleaseKeys.size() == 2);
	EXPECT_SAME(Read.Config.Api, "https://api.streamerpay.example");
	EXPECT_SAME(Read.Config.Game, "horror");
	EXPECT_SAME(Read.Config.Issuer, "streamerpay-staging");
	EXPECT_SAME(Read.Config.Channel, "playtest");
	EXPECT_SAME(Read.Config.Version, "1.4.0");
	EXPECT_SAME(Read.Config.ReleaseKeys[1].N, Test.ReleaseKeys[1].N);
	Read.Config.Platform = "windows";
	EXPECT_SAME(FindProblem(Read.Config, false), "");
	EXPECT_SAME(ReadBuildSettings(Own + "Version=\"1.3.0\"").Config.Version, "1.3.0");
	EXPECT(!ReadBuildSettings(Own + "bEnabled=False\n").bEnabled);
	// Without its section, or with one that is cut short, the SDK stays on, and says what is missing.
	for (const std::string& Broken :
		{std::string(), Own.substr(0, 60), Own.substr(0, Own.size() / 2), Own + "Release=((((((((((\"\\"})
	{
		const BuildSettings Little = ReadBuildSettings(Broken);
		EXPECT(Little.bEnabled && !FindProblem(Little.Config, true).empty());
	}

	Testing::Begin("Network: an address that somebody gave it, and not one of its own");
	for (const char* Address : {"192.168.1.20", "10.0.0.7", "100.64.3.2", "2001:db8::1", "fd00::17"})
	{
		Testing::Check(IsNetworkAddress(Address), "a network", __FILE__, __LINE__, Address);
	}
	for (const char* Address :
		{"", "127.0.0.1", "169.254.10.20", "::1", "[::1]", "fe80::1", "FEBF::1", "0.0.0.0", "::"})
	{
		Testing::Check(!IsNetworkAddress(Address), "no network", __FILE__, __LINE__, Address);
	}
}
