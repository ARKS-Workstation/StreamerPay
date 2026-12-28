#pragma once

#include "StreamerPayCore/Api.h"

#include <string>
#include <vector>

namespace StreamerPay
{

/** A public RSA key as `packages/config/signing-keys.json` lists it. */
struct PublicKey
{
	std::string Kid;
	/** The modulus and the exponent, base64url as in a JWK. */
	std::string N;
	std::string E;
};

/** What is built into a game (`docs/sdk-integration-checklist.md`, "The settings of a build"). */
struct GameConfig
{
	/** Where the API is, without a path: `https://api.example.com`. */
	std::string Api;
	std::string Game;
	/** `windows` or `macos`. */
	std::string Platform;
	/** `stable`, `playtest` or `early`. */
	std::string Channel;
	/** The version this build says it is, such as `1.3.0`. */
	std::string Version;
	/** The `iss` that a licence token must have. */
	std::string Issuer;
	/** The current and the next one of each kind. */
	std::vector<PublicKey> LicenceKeys;
	std::vector<PublicKey> ReleaseKeys;
};

/**
 * What is wrong with these settings, in words for whoever builds the game. Empty if nothing is.
 * A build for players takes no API address without `https`, and no TEST key.
 */
STREAMERPAYCORE_API std::string FindProblem(const GameConfig& Config, bool bForPlayers);

}
