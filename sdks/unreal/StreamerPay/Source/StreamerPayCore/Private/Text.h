#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

namespace StreamerPay
{

/** Milliseconds since 1970, in UTC. */
using Millis = int64_t;

constexpr int64_t SecondMs = 1000;
constexpr int64_t MinuteMs = 60 * SecondMs;
constexpr int64_t DaySeconds = 24 * 3600;
constexpr int64_t DayMs = DaySeconds * SecondMs;
/** The largest whole number that every JSON library holds exactly. */
constexpr int64_t MostWhole = 9007199254740991;

bool IsDigit(char Letter);
bool IsLetterOrDigit(char Letter);
/** Small letters, for ASCII only. */
std::string Lower(std::string_view Source);
bool StartsWith(std::string_view Source, std::string_view Start);

/** Whether this is well-formed UTF-8, without halves of surrogate pairs. */
bool IsUtf8(std::string_view Source);
/** How many characters it has. */
size_t CountCharacters(std::string_view Utf8);
/** Adds a character as UTF-8. */
void AppendUtf8(std::string& Out, uint32_t Character);
/** The same as UTF-8 that is well formed, cut to so many UTF-16 units. A broken byte becomes `?`. */
std::string CleanUtf8(std::string_view Source, size_t MostUnits);

std::string ToHex(std::string_view Bytes);
std::string ToBase64(std::string_view Bytes);
std::string ToBase64Url(std::string_view Bytes);
/** Written the one right way, or nothing: so no two texts give the same bytes. */
std::optional<std::string> FromBase64(std::string_view Source);
std::optional<std::string> FromBase64Url(std::string_view Source);

/** `2027-03-01T18:30:00.000Z` */
std::string ToTimestamp(Millis Time);
/** A `Timestamp` of the contract. */
std::optional<Millis> FromTimestamp(std::string_view Source);
/** The `Date` header of an answer: `Mon, 01 Mar 2027 18:30:00 GMT`. */
std::optional<Millis> FromHttpDate(std::string_view Source);

/** The patterns of the contract (`packages/api-contract/src/schema.ts`). */
bool IsUuid(std::string_view Source);
bool IsGameId(std::string_view Source);
bool IsVersion(std::string_view Source);
/** `KeyId` and `EulaVersion`, and the ID of a chapter. */
bool IsShortName(std::string_view Source);
bool IsSha256(std::string_view Source);

/** For a path or a query, as `encodeURIComponent` does it. */
std::string EncodeForUrl(std::string_view Source);
/**
 * The scheme of a web address that a browser can be given: `http` or `https`, and nothing for any
 * other text. An address of another kind could start a program on the device.
 */
std::string_view WebScheme(std::string_view Url);

}
