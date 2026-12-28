#pragma once

#include "StreamerPayCore/Json.h"
#include "Text.h"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

/**
 * What the game API answers (`packages/api-contract`). Whoever stands between us and the server may
 * answer too, so an answer counts as ours only if it has the shape of the contract. Fields that are
 * not known here are from a later version of it, and are left out.
 */
namespace StreamerPay
{

/** The largest log that the server takes. */
constexpr size_t MostCrashLogBytes = 5 * 1024 * 1024;

bool IsPlatform(std::string_view Source);
bool IsChannel(std::string_view Source);
bool IsIssuer(std::string_view Source);
bool IsLicenceKind(std::string_view Source);
bool IsLicenceToken(std::string_view Source);

/** `DeviceCodeResponse` */
struct DeviceCodes
{
	std::string DeviceCode;
	std::string UserCode;
	std::string VerificationUri;
	int64_t ExpiresIn = 0;
	int64_t Interval = 0;
	std::string EulaVersion;
	std::string EulaUrl;
};
std::optional<DeviceCodes> ReadDeviceCodes(const Json& Said);

/** `TokenResponse` */
struct LicenceTokens
{
	std::string LicenceToken;
	std::string RefreshToken;
};
std::optional<LicenceTokens> ReadLicenceTokens(const Json& Said);

/** `SignedManifest` */
struct SignedManifest
{
	std::string Payload;
	std::string Signature;
	std::string KeyId;
};
std::optional<SignedManifest> ReadSignedManifest(const Json& Said);

/** `ReleaseManifest`, without what the browser and the system check: the size and the hash. */
struct ReleaseManifest
{
	std::string Game;
	std::string Platform;
	std::string Channel;
	std::string Version;
	bool bRequired = false;
	std::string MinSupported;
	std::string Notes;
	Millis ExpiresAt = 0;
	int64_t ManifestSeq = 0;
};
std::optional<ReleaseManifest> ReadReleaseManifest(const Json& Said);

/** The address in a `DownloadResponse`. */
std::optional<std::string> ReadDownload(const Json& Said);

/** Whether this is a `PlaySession`. */
bool IsPlaySession(const Json& Said);

/** Whether it has results. What they say is no use to the game, and may become more. */
bool HasResults(const Json& Said);

/** `CrashReportResponse`: where the log goes, if it is wanted. */
struct CrashUpload
{
	bool bWanted = false;
	std::string Url;
	std::vector<std::pair<std::string, std::string>> Headers;
};
std::optional<CrashUpload> ReadCrashUpload(const Json& Said);

/** `BadgeSettings` */
struct BadgeSettings
{
	bool bEnabled = false;
	std::string Text;
	std::string Label;
	/** Empty while there is none. */
	std::string Code;
	std::string Site;
	std::string Tag;
	/** Empty until the streamer picks a corner. */
	std::string Position;
	std::string Size;
	int64_t Opacity = 0;
	bool bSaleFlash = false;
};
std::optional<BadgeSettings> ReadBadgeSettings(const Json& Said);
Json WriteBadgeSettings(const BadgeSettings& Settings);

/** `BadgeEventsResponse` */
struct BadgeEvents
{
	std::string Cursor;
	int64_t Interval = 0;
	size_t Count = 0;
};
std::optional<BadgeEvents> ReadBadgeEvents(const Json& Said);

/** `LicenceClaims` */
struct LicenceClaims
{
	std::string Issuer;
	std::string Audience;
	std::string Id;
	/** Both in seconds since 1970. */
	int64_t IssuedAt = 0;
	int64_t ExpiresAt = 0;
	std::string Game;
	std::string Kind;
	std::string InstallId;
};
std::optional<LicenceClaims> ReadLicenceClaims(const Json& Said);

/** An operation of the contract, and whether an answer to it has its shape. */
struct Operation
{
	const char* Method;
	/** After `/v1/game`. A `{}` stands for the one parameter that it has. */
	const char* Path;
	bool (*IsOurs)(const Json& Said);
};

namespace Operations
{
extern const Operation CreateDeviceCode;
extern const Operation ExchangeDeviceCode;
extern const Operation RefreshLicence;
extern const Operation GetManifest;
extern const Operation CreateDownload;
extern const Operation StartSession;
extern const Operation SendHeartbeat;
extern const Operation EndSession;
extern const Operation UploadOfflineSessions;
extern const Operation SendEvents;
extern const Operation ReportCrash;
extern const Operation GetCreatorBadge;
extern const Operation GetCreatorBadgeEvents;
}

}
