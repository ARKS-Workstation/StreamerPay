#include "Tokens.h"

#include <algorithm>

namespace StreamerPay
{

namespace
{

/** A part of a token as JSON, written the one right way. Null if it is none. */
Json ReadTokenPart(std::string_view Part)
{
	const std::optional<std::string> Bytes = FromBase64Url(Part);
	const std::optional<Json> Value = Bytes ? Json::Read(*Bytes) : std::nullopt;
	return Value && Value->IsObject() ? *Value : Json();
}

/** Whether an object has this text under this name. */
bool Says(const Json& From, std::string_view Name, std::string_view Expected)
{
	const Json* Found = From.Find(Name);
	const std::string* Value = Found ? Found->AsText() : nullptr;
	return Value && *Value == Expected;
}

/** Takes what is before the next one of these off the front. */
std::string_view TakeUntil(std::string_view& Source, char Separator)
{
	const size_t End = std::min(Source.find(Separator), Source.size());
	const std::string_view Part = Source.substr(0, End);
	Source.remove_prefix(std::min(End + 1, Source.size()));
	return Part;
}

int Order(std::string_view First, std::string_view Second)
{
	const int Found = First.compare(Second);
	return Found < 0 ? -1 : Found > 0 ? 1 : 0;
}

/** Numbers of any length. */
int CompareNumbers(std::string_view First, std::string_view Second)
{
	First.remove_prefix(std::min(First.find_first_not_of('0'), First.size()));
	Second.remove_prefix(std::min(Second.find_first_not_of('0'), Second.size()));
	if (First.size() != Second.size())
	{
		return First.size() < Second.size() ? -1 : 1;
	}
	return Order(First, Second);
}

bool IsNumber(std::string_view Source)
{
	return !Source.empty() && std::all_of(Source.begin(), Source.end(), IsDigit);
}

int CompareLabels(std::string_view First, std::string_view Second)
{
	// Numbers come before words.
	if (IsNumber(First) != IsNumber(Second))
	{
		return IsNumber(First) ? -1 : 1;
	}
	return IsNumber(First) ? CompareNumbers(First, Second) : Order(First, Second);
}

}

EVerdict CheckLicenceToken(std::string_view Token, const LicenceCheck& Check, LicenceClaims& Claims)
{
	std::string_view Rest = Token;
	const std::string_view First = TakeUntil(Rest, '.');
	const std::string_view Second = TakeUntil(Rest, '.');
	const Json Header = ReadTokenPart(First);
	if (Header.IsNull() || std::count(Token.begin(), Token.end(), '.') != 2)
	{
		return EVerdict::Malformed;
	}
	// Before anything else in it: whoever writes a token does not choose how it is checked.
	if (!Says(Header, "alg", "RS256"))
	{
		return EVerdict::WrongAlgorithm;
	}
	const Json* Named = Header.Find("kid");
	const std::string* Kid = Named ? Named->AsText() : nullptr;
	// `crit` names extensions that whoever checks the token must know (RFC 7515). There are none.
	if (!IsLicenceToken(Token) || !Says(Header, "typ", "licence+jwt") || !Kid || !IsShortName(*Kid) ||
		Header.Find("crit"))
	{
		return EVerdict::Malformed;
	}
	if (!Check.Trusted.Has(*Kid))
	{
		return EVerdict::UnknownKey;
	}
	const std::optional<std::string> Signature = FromBase64Url(Rest);
	if (!Signature ||
		!Check.Trusted.Verify(*Kid, Token.substr(0, First.size() + 1 + Second.size()), *Signature))
	{
		return EVerdict::BadSignature;
	}
	const Json Body = ReadTokenPart(Second);
	if (Body.IsNull())
	{
		return EVerdict::Malformed;
	}
	if (!Says(Body, "iss", Check.Issuer))
	{
		return EVerdict::WrongIssuer;
	}
	if (!Says(Body, "aud", "streamerpay-game"))
	{
		return EVerdict::WrongAudience;
	}
	const std::optional<LicenceClaims> Read = ReadLicenceClaims(Body);
	if (!Read)
	{
		return EVerdict::Malformed;
	}
	if (Read->Game != Check.Game)
	{
		return EVerdict::WrongGame;
	}
	if (Lower(Read->InstallId) != Lower(Check.InstallId))
	{
		return EVerdict::WrongInstall;
	}
	Claims = *Read;
	return Read->ExpiresAt * SecondMs <= Check.Now ? EVerdict::Expired : EVerdict::Good;
}

EVerdict CheckManifest(const Json& Signed, const ManifestCheck& Check, ReleaseManifest& Manifest)
{
	const std::optional<SignedManifest> Parts = ReadSignedManifest(Signed);
	if (!Parts)
	{
		return EVerdict::Malformed;
	}
	if (!Check.Trusted.Has(Parts->KeyId))
	{
		return EVerdict::UnknownKey;
	}
	if (!Check.Trusted.Verify(Parts->KeyId, Parts->Payload, Parts->Signature))
	{
		return EVerdict::BadSignature;
	}
	const std::optional<Json> Payload = Json::Read(Parts->Payload);
	const std::optional<ReleaseManifest> Read = Payload ? ReadReleaseManifest(*Payload) : std::nullopt;
	if (!Read)
	{
		return EVerdict::Malformed;
	}
	if (Read->Game != Check.Game || Read->Platform != Check.Platform || Read->Channel != Check.Channel)
	{
		return EVerdict::WrongTarget;
	}
	if (Read->ExpiresAt <= Check.Now)
	{
		return EVerdict::Expired;
	}
	if (Check.LastSeq && Read->ManifestSeq < *Check.LastSeq)
	{
		return EVerdict::OlderSequence;
	}
	Manifest = *Read;
	return EVerdict::Good;
}

int CompareVersions(std::string_view First, std::string_view Second)
{
	First = First.substr(0, First.find('+'));
	Second = Second.substr(0, Second.find('+'));
	std::string_view FirstNumbers = TakeUntil(First, '-');
	std::string_view SecondNumbers = TakeUntil(Second, '-');
	for (int Part = 0; Part < 3; ++Part)
	{
		const int Found = CompareNumbers(TakeUntil(FirstNumbers, '.'), TakeUntil(SecondNumbers, '.'));
		if (Found != 0)
		{
			return Found;
		}
	}
	if (First.empty() || Second.empty())
	{
		return First.empty() == Second.empty() ? 0 : First.empty() ? 1 : -1;
	}
	while (!First.empty() && !Second.empty())
	{
		const int Found = CompareLabels(TakeUntil(First, '.'), TakeUntil(Second, '.'));
		if (Found != 0)
		{
			return Found;
		}
	}
	return First.empty() == Second.empty() ? 0 : First.empty() ? -1 : 1;
}

}
