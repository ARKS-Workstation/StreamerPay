#pragma once

#include "Contract.h"
#include "Crypto.h"

#include <optional>
#include <string>
#include <string_view>

/** Checking licence tokens and release manifests (plan 8.3, 8.4; AT-32, AT-33). */
namespace StreamerPay
{

/** What is wrong with a token or a manifest, as the TEST vectors name it. */
enum class EVerdict : uint8_t
{
	Good,
	Malformed,
	WrongAlgorithm,
	UnknownKey,
	BadSignature,
	WrongIssuer,
	WrongAudience,
	WrongGame,
	WrongInstall,
	WrongTarget,
	Expired,
	OlderSequence
};

struct LicenceCheck
{
	const TrustedKeys& Trusted;
	std::string Issuer;
	std::string Game;
	std::string InstallId;
	Millis Now = 0;
};

/**
 * Whether this is a licence token of ours for this install, and what it says. What a token says about
 * itself is never believed before its signature is checked, on the text as it came. The algorithm is
 * RS256 and nothing else. The claims are given for one that has expired too.
 */
EVerdict CheckLicenceToken(std::string_view Token, const LicenceCheck& Check, LicenceClaims& Claims);

struct ManifestCheck
{
	const TrustedKeys& Trusted;
	std::string Game;
	std::string Platform;
	std::string Channel;
	Millis Now = 0;
	/** The highest `manifest_seq` accepted so far for this target. */
	std::optional<int64_t> LastSeq;
};

/**
 * Whether the game takes this manifest. The signature is checked on the bytes as they came, before
 * anything reads them. Refused, whatever the reason, the game keeps the version it runs and the
 * sequence it remembers.
 */
EVerdict CheckManifest(const Json& Signed, const ManifestCheck& Check, ReleaseManifest& Manifest);

/**
 * Orders two versions as SemVer 2.0 does: by their numbers, a pre-release (`1.3.0-early.2`) before the
 * release it leads to, and a build label (`1.3.0+7`) as no difference. Below 0 if the first is older.
 */
int CompareVersions(std::string_view First, std::string_view Second);

}
