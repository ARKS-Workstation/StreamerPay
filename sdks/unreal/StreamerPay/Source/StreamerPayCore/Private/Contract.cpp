#include "Contract.h"

namespace StreamerPay
{

namespace
{

using TextRule = bool (*)(std::string_view);

/** Reads the fields of an object. If one is missing or not as it has to be, none of it is good. */
class FieldReader
{
public:
	explicit FieldReader(const Json* InFrom)
		: From(InFrom)
		, bGood(InFrom && InFrom->IsObject())
	{
	}

	std::string Text(std::string_view Name, TextRule Rule)
	{
		const Json* Found = Find(Name);
		const std::string* Value = Found ? Found->AsText() : nullptr;
		bGood = bGood && Value && Rule(*Value);
		return bGood ? *Value : std::string();
	}

	/** Empty for null. */
	std::string TextOrNull(std::string_view Name, TextRule Rule)
	{
		const Json* Found = Find(Name);
		return Found && Found->IsNull() ? std::string() : Text(Name, Rule);
	}

	/** So many characters. */
	std::string Words(std::string_view Name, size_t Least, size_t Most)
	{
		const std::string Value = Text(Name, [](std::string_view) { return true; });
		const size_t Count = CountCharacters(Value);
		bGood = bGood && Count >= Least && Count <= Most;
		return Value;
	}

	int64_t Whole(std::string_view Name, int64_t Least, int64_t Most = MostWhole)
	{
		const Json* Found = Find(Name);
		const std::optional<int64_t> Value = Found ? Found->AsWhole() : std::nullopt;
		bGood = bGood && Value && *Value >= Least && *Value <= Most;
		return bGood ? *Value : 0;
	}

	bool Flag(std::string_view Name)
	{
		const Json* Found = Find(Name);
		const std::optional<bool> Value = Found ? Found->AsFlag() : std::nullopt;
		bGood = bGood && Value;
		return bGood && *Value;
	}

	Millis Time(std::string_view Name)
	{
		return FromTimestamp(Text(Name, IsTimestamp)).value_or(0);
	}

	FieldReader Object(std::string_view Name)
	{
		return FieldReader(Find(Name));
	}

	const Json* Find(std::string_view Name) const
	{
		return From ? From->Find(Name) : nullptr;
	}

	void Demand(bool bAlso)
	{
		bGood = bGood && bAlso;
	}

	template <typename Type>
	std::optional<Type> Give(Type&& Value) const
	{
		return bGood ? std::optional<Type>(std::forward<Type>(Value)) : std::nullopt;
	}

	bool IsGood() const
	{
		return bGood;
	}

private:
	static bool IsTimestamp(std::string_view Source)
	{
		return FromTimestamp(Source).has_value();
	}

	const Json* From;
	bool bGood;
};

bool IsMadeOf(std::string_view Source, std::string_view Others, size_t Least, size_t Most)
{
	for (const char Letter : Source)
	{
		if (!IsLetterOrDigit(Letter) && Others.find(Letter) == std::string_view::npos)
		{
			return false;
		}
	}
	return Source.size() >= Least && Source.size() <= Most;
}

/** A secret of the server's: opaque, and sent back as it is. */
bool IsOpaque(std::string_view Source)
{
	return IsMadeOf(Source, "._~-", 16, 512);
}

bool IsUserCode(std::string_view Source)
{
	return Source.size() == 8 && Source.find_first_not_of("BCDFGHJKLMNPQRSTVWXZ") == std::string_view::npos;
}

bool IsWebAddress(std::string_view Source)
{
	return !WebScheme(Source).empty();
}

bool IsCursor(std::string_view Source)
{
	return IsMadeOf(Source, "_-", 1, 64);
}

bool IsStreamerCode(std::string_view Source)
{
	return Source.size() >= 3 && Source.size() <= 20 &&
		   Source.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_") == std::string_view::npos;
}

bool IsCorner(std::string_view Source)
{
	return Source == "top_left" || Source == "top_right" || Source == "bottom_left" ||
		   Source == "bottom_right";
}

bool IsBadgeSize(std::string_view Source)
{
	return Source == "S" || Source == "M" || Source == "L";
}

bool IsBase64(std::string_view Source, size_t Most)
{
	return Source.size() >= 4 && Source.size() <= Most && Source.size() % 4 == 0;
}

/** A name or a value that ends its line here would begin another header. */
bool IsHeader(std::string_view Name, std::string_view Value)
{
	for (const char Letter : Value)
	{
		if (Letter < ' ' || Letter > '~')
		{
			return false;
		}
	}
	return IsMadeOf(Name, "-", 1, 64);
}

template <typename Type, std::optional<Type> (*Reader)(const Json&)>
bool HasShape(const Json& Said)
{
	return Reader(Said).has_value();
}

}

bool IsPlatform(std::string_view Source)
{
	return Source == "windows" || Source == "macos";
}

bool IsChannel(std::string_view Source)
{
	return Source == "stable" || Source == "playtest" || Source == "early";
}

bool IsIssuer(std::string_view Source)
{
	constexpr std::string_view Name = "streamerpay";
	if (!StartsWith(Source, Name))
	{
		return false;
	}
	const std::string_view Rest = Source.substr(Name.size());
	return Rest.empty() ||
		   (Rest.size() > 1 && Rest[0] == '-' &&
			   Rest.substr(1).find_first_not_of("abcdefghijklmnopqrstuvwxyz") == std::string_view::npos);
}

bool IsLicenceKind(std::string_view Source)
{
	return Source == "purchase" || Source == "creator" || Source == "playtest" || Source == "review";
}

bool IsLicenceToken(std::string_view Source)
{
	if (!IsMadeOf(Source, "_-.", 5, 4096))
	{
		return false;
	}
	const size_t First = Source.find('.');
	const size_t Second = First == std::string_view::npos ? First : Source.find('.', First + 1);
	return Second != std::string_view::npos && Source.find('.', Second + 1) == std::string_view::npos &&
		   First > 0 && Second > First + 1 && Second + 1 < Source.size();
}

std::optional<DeviceCodes> ReadDeviceCodes(const Json& Said)
{
	FieldReader Fields(&Said);
	FieldReader Eula = Fields.Object("eula");
	DeviceCodes Codes;
	Codes.DeviceCode = Fields.Text("device_code", IsOpaque);
	Codes.UserCode = Fields.Text("user_code", IsUserCode);
	Codes.VerificationUri = Fields.Text("verification_uri", IsWebAddress);
	Codes.ExpiresIn = Fields.Whole("expires_in", 1);
	Codes.Interval = Fields.Whole("interval", 1);
	Codes.EulaVersion = Eula.Text("version", IsShortName);
	Codes.EulaUrl = Eula.Text("url", IsWebAddress);
	Fields.Demand(Eula.IsGood());
	return Fields.Give(std::move(Codes));
}

std::optional<LicenceTokens> ReadLicenceTokens(const Json& Said)
{
	FieldReader Fields(&Said);
	LicenceTokens Tokens;
	Fields.Text("token_type", [](std::string_view Type) { return Type == "Bearer"; });
	Fields.Whole("expires_in", 1);
	Tokens.LicenceToken = Fields.Text("licence_token", IsLicenceToken);
	Tokens.RefreshToken = Fields.Text("refresh_token", IsOpaque);
	return Fields.Give(std::move(Tokens));
}

std::optional<SignedManifest> ReadSignedManifest(const Json& Said)
{
	FieldReader Fields(&Said);
	SignedManifest Signed;
	const std::string Payload =
		Fields.Text("payload_b64", [](std::string_view Source) { return IsBase64(Source, 65536); });
	const std::string Signature =
		Fields.Text("sig_b64", [](std::string_view Source) { return IsBase64(Source, 2048); });
	Signed.KeyId = Fields.Text("key_id", IsShortName);
	std::optional<std::string> PayloadBytes = FromBase64(Payload);
	std::optional<std::string> SignatureBytes = FromBase64(Signature);
	if (!PayloadBytes || !SignatureBytes)
	{
		return std::nullopt;
	}
	Signed.Payload = std::move(*PayloadBytes);
	Signed.Signature = std::move(*SignatureBytes);
	return Fields.Give(std::move(Signed));
}

std::optional<ReleaseManifest> ReadReleaseManifest(const Json& Said)
{
	FieldReader Fields(&Said);
	ReleaseManifest Manifest;
	Manifest.Game = Fields.Text("game", IsGameId);
	Manifest.Platform = Fields.Text("platform", IsPlatform);
	Manifest.Channel = Fields.Text("channel", IsChannel);
	Manifest.Version = Fields.Text("version", IsVersion);
	Manifest.bRequired = Fields.Flag("required");
	Manifest.MinSupported = Fields.Text("min_supported", IsVersion);
	Fields.Whole("size", 1);
	Manifest.Notes = Fields.Words("notes", 0, 10000);
	Fields.Text("sha256", IsSha256);
	Fields.Time("issued_at");
	Manifest.ExpiresAt = Fields.Time("expires_at");
	Manifest.ManifestSeq = Fields.Whole("manifest_seq", 1);
	return Fields.Give(std::move(Manifest));
}

std::optional<std::string> ReadDownload(const Json& Said)
{
	FieldReader Fields(&Said);
	std::string Url = Fields.Text("url", IsWebAddress);
	Fields.Time("expires_at");
	Fields.Words("file_name", 1, 255);
	Fields.Whole("size", 1);
	Fields.Text("sha256", IsSha256);
	return Fields.Give(std::move(Url));
}

bool IsPlaySession(const Json& Said)
{
	FieldReader Fields(&Said);
	Fields.Text("session_id", IsUuid);
	Fields.Time("started_at");
	Fields.Whole("last_seq", 0);
	Fields.TextOrNull("ended_at", [](std::string_view Source) { return FromTimestamp(Source).has_value(); });
	return Fields.IsGood();
}

bool HasResults(const Json& Said)
{
	const Json* Results = Said.Find("results");
	return Results && Results->IsList();
}

std::optional<CrashUpload> ReadCrashUpload(const Json& Said)
{
	FieldReader Fields(&Said);
	CrashUpload Upload;
	Fields.Text("crash_id", IsUuid);
	const Json* Where = Said.Find("upload");
	if (Where && Where->IsNull())
	{
		return Fields.Give(std::move(Upload));
	}
	FieldReader Address(Where);
	Upload.bWanted = true;
	Address.Text("method", [](std::string_view Method) { return Method == "PUT"; });
	Upload.Url = Address.Text("url", IsWebAddress);
	Address.Time("expires_at");
	const Json* Headers = Address.Find("headers");
	Address.Demand(Headers && Headers->IsObject());
	for (size_t At = 0; Address.IsGood() && At < Headers->Items().size(); ++At)
	{
		const std::string& Name = Headers->Names()[At];
		const std::string* Value = Headers->Items()[At].AsText();
		Address.Demand(Value && IsHeader(Name, *Value));
		if (Address.IsGood())
		{
			Upload.Headers.emplace_back(Name, *Value);
		}
	}
	Fields.Demand(Address.IsGood());
	return Fields.Give(std::move(Upload));
}

std::optional<BadgeSettings> ReadBadgeSettings(const Json& Said)
{
	FieldReader Fields(&Said);
	BadgeSettings Settings;
	Settings.bEnabled = Fields.Flag("enabled");
	Settings.Text = Fields.Words("text", 1, 200);
	Settings.Label = Fields.Words("label", 1, 40);
	Settings.Code = Fields.TextOrNull("code", IsStreamerCode);
	Settings.Site = Fields.Words("site", 1, 100);
	Settings.Tag = Fields.Words("tag", 1, 20);
	Settings.Position = Fields.TextOrNull("position", IsCorner);
	Settings.Size = Fields.Text("size", IsBadgeSize);
	Settings.Opacity = Fields.Whole("opacity", 80, 100);
	Settings.bSaleFlash = Fields.Flag("sale_flash");
	return Fields.Give(std::move(Settings));
}

Json WriteBadgeSettings(const BadgeSettings& Settings)
{
	const auto OrNull = [](const std::string& Value) { return Value.empty() ? Json() : Json::Text(Value); };
	Json Out = Json::Object();
	Out.Set("enabled", Json::Flag(Settings.bEnabled));
	Out.Set("text", Settings.Text);
	Out.Set("label", Settings.Label);
	Out.Set("code", OrNull(Settings.Code));
	Out.Set("site", Settings.Site);
	Out.Set("tag", Settings.Tag);
	Out.Set("position", OrNull(Settings.Position));
	Out.Set("size", Settings.Size);
	Out.Set("opacity", Json::Number(Settings.Opacity));
	Out.Set("sale_flash", Json::Flag(Settings.bSaleFlash));
	return Out;
}

std::optional<BadgeEvents> ReadBadgeEvents(const Json& Said)
{
	FieldReader Fields(&Said);
	BadgeEvents Out;
	Out.Cursor = Fields.Text("cursor", IsCursor);
	Out.Interval = Fields.Whole("interval", 1);
	const Json* Events = Said.Find("events");
	Fields.Demand(Events && Events->IsList() && Events->Items().size() <= 50);
	if (!Fields.IsGood())
	{
		return std::nullopt;
	}
	for (const Json& Event : Events->Items())
	{
		FieldReader One(&Event);
		One.Text("id", IsCursor);
		One.Text("game", IsGameId);
		One.Time("occurred_at");
		One.Flag("test");
		Fields.Demand(One.IsGood());
	}
	Out.Count = Events->Items().size();
	return Fields.Give(std::move(Out));
}

std::optional<LicenceClaims> ReadLicenceClaims(const Json& Said)
{
	FieldReader Fields(&Said);
	LicenceClaims Claims;
	Claims.Issuer = Fields.Text("iss", IsIssuer);
	Claims.Audience = Fields.Words("aud", 1, 64);
	Claims.Id = Fields.Text("jti", IsUuid);
	Claims.IssuedAt = Fields.Whole("iat", 0);
	Claims.ExpiresAt = Fields.Whole("exp", 0);
	Fields.Text("entitlement_id", IsUuid);
	Claims.Game = Fields.Text("game", IsGameId);
	Claims.Kind = Fields.Text("kind", IsLicenceKind);
	Claims.InstallId = Fields.Text("install_id", IsUuid);
	return Fields.Give(std::move(Claims));
}

namespace Operations
{
const Operation CreateDeviceCode = {"POST", "/device-codes", HasShape<DeviceCodes, ReadDeviceCodes>};
const Operation ExchangeDeviceCode = {"POST", "/token", HasShape<LicenceTokens, ReadLicenceTokens>};
const Operation RefreshLicence = {"POST", "/token/refresh", HasShape<LicenceTokens, ReadLicenceTokens>};
const Operation GetManifest = {"GET", "/{}/manifest", HasShape<SignedManifest, ReadSignedManifest>};
const Operation CreateDownload = {"POST", "/{}/downloads", HasShape<std::string, ReadDownload>};
const Operation StartSession = {"POST", "/sessions", IsPlaySession};
const Operation SendHeartbeat = {"POST", "/sessions/{}/heartbeat", IsPlaySession};
const Operation EndSession = {"POST", "/sessions/{}/end", IsPlaySession};
const Operation UploadOfflineSessions = {"POST", "/sessions/batch", HasResults};
const Operation SendEvents = {"POST", "/events", HasResults};
const Operation ReportCrash = {"POST", "/crashes", HasShape<CrashUpload, ReadCrashUpload>};
const Operation GetCreatorBadge = {"GET", "/creator-badge", HasShape<BadgeSettings, ReadBadgeSettings>};
const Operation GetCreatorBadgeEvents = {
	"GET", "/creator-badge/events", HasShape<BadgeEvents, ReadBadgeEvents>};
}

}
