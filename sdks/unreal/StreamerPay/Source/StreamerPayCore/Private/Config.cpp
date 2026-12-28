#include "StreamerPayCore/Config.h"

#include "Contract.h"
#include "Crypto.h"
#include "Text.h"

namespace StreamerPay
{

namespace
{

std::string FindKeyProblem(const std::vector<PublicKey>& Keys, const std::string& Kind, bool bForPlayers)
{
	if (Keys.empty())
	{
		return "There is no " + Kind + " key. The current and the next one are in signing-keys.json.";
	}
	for (size_t At = 0; At < Keys.size(); ++At)
	{
		const std::string Name = "The " + Kind + " key \"" + Keys[At].Kid + "\"";
		if (!IsShortName(Keys[At].Kid) || PublicKeyBytes(Keys[At]).empty())
		{
			return Name + " is not a readable RSA-3072 key.";
		}
		if (bForPlayers && StartsWith(Lower(Keys[At].Kid), "test-"))
		{
			return Name + " is a TEST key. Anybody can sign with it.";
		}
		for (size_t Other = 0; Other < At; ++Other)
		{
			if (Keys[Other].Kid == Keys[At].Kid)
			{
				return Name + " is listed twice.";
			}
		}
	}
	return {};
}

}

std::string FindProblem(const GameConfig& Config, bool bForPlayers)
{
	const std::string_view Scheme = WebScheme(Config.Api);
	if (Scheme.empty() || Config.Api.find_first_of("/?#", Scheme.size() + 3) != std::string::npos)
	{
		return "The API address is not an address without a path, such as https://api.example.com.";
	}
	if (bForPlayers && Scheme != "https")
	{
		return "The API address of a build for players has to begin with https.";
	}
	if (!IsGameId(Config.Game))
	{
		return "The game ID is none, such as horror.";
	}
	if (!IsPlatform(Config.Platform))
	{
		return "StreamerPay has no builds for this platform, only for Windows and macOS.";
	}
	if (!IsChannel(Config.Channel))
	{
		return "The channel has to be stable, playtest or early.";
	}
	if (!IsVersion(Config.Version))
	{
		return "The version is none, such as 1.3.0.";
	}
	if (!IsIssuer(Config.Issuer))
	{
		return "The issuer is none, such as streamerpay.";
	}
	const std::string Problem = FindKeyProblem(Config.LicenceKeys, "licence", bForPlayers);
	return Problem.empty() ? FindKeyProblem(Config.ReleaseKeys, "release", bForPlayers) : Problem;
}

}
