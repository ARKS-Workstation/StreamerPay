#include "Text.h"

namespace StreamerPay
{

namespace
{

constexpr std::string_view Base64Letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
constexpr std::string_view Base64UrlLetters =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
constexpr std::string_view HexDigits = "0123456789abcdef";
constexpr std::string_view MonthNames = "JanFebMarAprMayJunJulAugSepOctNovDec";
constexpr std::string_view DayNames = "MonTueWedThuFriSatSun";

uint8_t ByteAt(std::string_view Source, size_t At)
{
	return static_cast<uint8_t>(Source[At]);
}

std::string EncodeBase64(std::string_view Bytes, std::string_view Letters, bool bPadded)
{
	std::string Out;
	Out.reserve((Bytes.size() + 2) / 3 * 4);
	for (size_t At = 0; At < Bytes.size(); At += 3)
	{
		const size_t Left = Bytes.size() - At;
		uint32_t Bits = static_cast<uint32_t>(ByteAt(Bytes, At)) << 16;
		Bits |= Left > 1 ? static_cast<uint32_t>(ByteAt(Bytes, At + 1)) << 8 : 0U;
		Bits |= Left > 2 ? static_cast<uint32_t>(ByteAt(Bytes, At + 2)) : 0U;
		Out += Letters[(Bits >> 18) & 63];
		Out += Letters[(Bits >> 12) & 63];
		if (Left > 1)
		{
			Out += Letters[(Bits >> 6) & 63];
		}
		if (Left > 2)
		{
			Out += Letters[Bits & 63];
		}
		if (bPadded && Left < 3)
		{
			Out.append(3 - Left, '=');
		}
	}
	return Out;
}

/** Without padding. The bits that are left over at the end have to be zero. */
std::optional<std::string> DecodeBase64(std::string_view Source, std::string_view Letters)
{
	if (Source.size() % 4 == 1)
	{
		return std::nullopt;
	}
	std::string Out;
	Out.reserve(Source.size() / 4 * 3 + 2);
	uint32_t Bits = 0;
	int Count = 0;
	for (const char Letter : Source)
	{
		const size_t Value = Letters.find(Letter);
		if (Value == std::string_view::npos)
		{
			return std::nullopt;
		}
		Bits = (Bits << 6) | static_cast<uint32_t>(Value);
		Count += 6;
		if (Count >= 8)
		{
			Count -= 8;
			Out += static_cast<char>((Bits >> Count) & 0xFF);
			Bits &= (1U << Count) - 1;
		}
	}
	if (Bits != 0)
	{
		return std::nullopt;
	}
	return Out;
}

/** Reads one character. Gives how many bytes it has, or 0 if they are no UTF-8. */
size_t DecodeUtf8(std::string_view Source, size_t At, uint32_t& Character)
{
	const uint8_t First = ByteAt(Source, At);
	if (First < 0x80)
	{
		Character = First;
		return 1;
	}
	size_t Length = 0;
	uint32_t Least = 0;
	if ((First & 0xE0) == 0xC0)
	{
		Length = 2;
		Least = 0x80;
		Character = First & 0x1FU;
	}
	else if ((First & 0xF0) == 0xE0)
	{
		Length = 3;
		Least = 0x800;
		Character = First & 0x0FU;
	}
	else if ((First & 0xF8) == 0xF0)
	{
		Length = 4;
		Least = 0x10000;
		Character = First & 0x07U;
	}
	if (Length == 0 || At + Length > Source.size())
	{
		return 0;
	}
	for (size_t Next = 1; Next < Length; ++Next)
	{
		const uint8_t Byte = ByteAt(Source, At + Next);
		if ((Byte & 0xC0) != 0x80)
		{
			return 0;
		}
		Character = (Character << 6) | (Byte & 0x3FU);
	}
	const bool bHalf = Character >= 0xD800 && Character <= 0xDFFF;
	return Character < Least || Character > 0x10FFFF || bHalf ? 0 : Length;
}

/** Days since 1970, by the calendar that computers use for all times. */
int64_t DaysFromDate(int64_t Year, int64_t Month, int64_t Day)
{
	const int64_t Shifted = Month <= 2 ? Year - 1 : Year;
	const int64_t Era = (Shifted >= 0 ? Shifted : Shifted - 399) / 400;
	const int64_t YearOfEra = Shifted - Era * 400;
	const int64_t DayOfYear = (153 * (Month > 2 ? Month - 3 : Month + 9) + 2) / 5 + Day - 1;
	const int64_t DayOfEra = YearOfEra * 365 + YearOfEra / 4 - YearOfEra / 100 + DayOfYear;
	return Era * 146097 + DayOfEra - 719468;
}

void DateFromDays(int64_t Days, int64_t& Year, int64_t& Month, int64_t& Day)
{
	const int64_t Shifted = Days + 719468;
	const int64_t Era = (Shifted >= 0 ? Shifted : Shifted - 146096) / 146097;
	const int64_t DayOfEra = Shifted - Era * 146097;
	const int64_t YearOfEra = (DayOfEra - DayOfEra / 1460 + DayOfEra / 36524 - DayOfEra / 146096) / 365;
	const int64_t DayOfYear = DayOfEra - (365 * YearOfEra + YearOfEra / 4 - YearOfEra / 100);
	const int64_t Shift = (5 * DayOfYear + 2) / 153;
	Day = DayOfYear - (153 * Shift + 2) / 5 + 1;
	Month = Shift < 10 ? Shift + 3 : Shift - 9;
	Year = YearOfEra + Era * 400 + (Month <= 2 ? 1 : 0);
}

/** The number that so many digits are. Minus one if they are none. */
int64_t DigitsAt(std::string_view Source, size_t At, size_t Count)
{
	if (At + Count > Source.size())
	{
		return -1;
	}
	int64_t Value = 0;
	for (size_t Next = At; Next < At + Count; ++Next)
	{
		if (!IsDigit(Source[Next]))
		{
			return -1;
		}
		Value = Value * 10 + (Source[Next] - '0');
	}
	return Value;
}

std::optional<Millis> MomentOf(
	int64_t Year, int64_t Month, int64_t Day, int64_t Hour, int64_t Minute, int64_t Second)
{
	if (Year < 0 || Month < 1 || Month > 12 || Day < 1 || Hour < 0 || Hour > 23 || Minute < 0 ||
		Minute > 59 || Second < 0 || Second > 59)
	{
		return std::nullopt;
	}
	const int64_t Days = DaysFromDate(Year, Month, Day);
	const int64_t NextMonth = Month == 12 ? DaysFromDate(Year + 1, 1, 1) : DaysFromDate(Year, Month + 1, 1);
	if (Days >= NextMonth)
	{
		return std::nullopt;
	}
	return (((Days * 24 + Hour) * 60 + Minute) * 60 + Second) * SecondMs;
}

void AppendPadded(std::string& Out, int64_t Value, size_t Width)
{
	const std::string Digits = std::to_string(Value);
	Out.append(Digits.size() < Width ? Width - Digits.size() : 0, '0');
	Out += Digits;
}

bool IsSmallHex(char Letter)
{
	return IsDigit(Letter) || (Letter >= 'a' && Letter <= 'f');
}

}

bool IsDigit(char Letter)
{
	return Letter >= '0' && Letter <= '9';
}

bool IsLetterOrDigit(char Letter)
{
	return IsDigit(Letter) || (Letter >= 'a' && Letter <= 'z') || (Letter >= 'A' && Letter <= 'Z');
}

std::string Lower(std::string_view Source)
{
	std::string Out(Source);
	for (char& Letter : Out)
	{
		if (Letter >= 'A' && Letter <= 'Z')
		{
			Letter = static_cast<char>(Letter - 'A' + 'a');
		}
	}
	return Out;
}

bool StartsWith(std::string_view Source, std::string_view Start)
{
	return Source.substr(0, Start.size()) == Start;
}

bool IsUtf8(std::string_view Source)
{
	uint32_t Character = 0;
	for (size_t At = 0; At < Source.size();)
	{
		const size_t Length = DecodeUtf8(Source, At, Character);
		if (Length == 0)
		{
			return false;
		}
		At += Length;
	}
	return true;
}

size_t CountCharacters(std::string_view Utf8)
{
	size_t Count = 0;
	for (const char Byte : Utf8)
	{
		Count += (static_cast<uint8_t>(Byte) & 0xC0) == 0x80 ? 0 : 1;
	}
	return Count;
}

void AppendUtf8(std::string& Out, uint32_t Character)
{
	if (Character < 0x80)
	{
		Out += static_cast<char>(Character);
		return;
	}
	if (Character < 0x800)
	{
		Out += static_cast<char>(0xC0 | (Character >> 6));
	}
	else if (Character < 0x10000)
	{
		Out += static_cast<char>(0xE0 | (Character >> 12));
		Out += static_cast<char>(0x80 | ((Character >> 6) & 0x3F));
	}
	else
	{
		Out += static_cast<char>(0xF0 | (Character >> 18));
		Out += static_cast<char>(0x80 | ((Character >> 12) & 0x3F));
		Out += static_cast<char>(0x80 | ((Character >> 6) & 0x3F));
	}
	Out += static_cast<char>(0x80 | (Character & 0x3F));
}

std::string CleanUtf8(std::string_view Source, size_t MostUnits)
{
	std::string Out;
	size_t Units = 0;
	for (size_t At = 0; At < Source.size();)
	{
		uint32_t Character = 0;
		const size_t Length = DecodeUtf8(Source, At, Character);
		if (Length == 0)
		{
			Character = '?';
		}
		else if (Character < 0x20 || Character == 0x7F)
		{
			Character = ' ';
		}
		Units += Character > 0xFFFF ? 2 : 1;
		if (Units > MostUnits)
		{
			break;
		}
		AppendUtf8(Out, Character);
		At += Length == 0 ? 1 : Length;
	}
	return Out;
}

std::string ToHex(std::string_view Bytes)
{
	std::string Out;
	Out.reserve(Bytes.size() * 2);
	for (const char Byte : Bytes)
	{
		Out += HexDigits[static_cast<uint8_t>(Byte) >> 4];
		Out += HexDigits[static_cast<uint8_t>(Byte) & 15];
	}
	return Out;
}

std::string ToBase64(std::string_view Bytes)
{
	return EncodeBase64(Bytes, Base64Letters, true);
}

std::string ToBase64Url(std::string_view Bytes)
{
	return EncodeBase64(Bytes, Base64UrlLetters, false);
}

std::optional<std::string> FromBase64(std::string_view Source)
{
	if (Source.size() % 4 != 0)
	{
		return std::nullopt;
	}
	const size_t Pad = Source.find('=');
	const std::string_view Letters = Source.substr(0, Pad);
	if (Source.size() - Letters.size() > 2 ||
		Source.substr(Letters.size()).find_first_not_of('=') != std::string_view::npos)
	{
		return std::nullopt;
	}
	return DecodeBase64(Letters, Base64Letters);
}

std::optional<std::string> FromBase64Url(std::string_view Source)
{
	return DecodeBase64(Source, Base64UrlLetters);
}

std::string ToTimestamp(Millis Time)
{
	const int64_t Days = (Time >= 0 ? Time : Time - (DayMs - 1)) / DayMs;
	const int64_t Rest = Time - Days * DayMs;
	int64_t Year = 0;
	int64_t Month = 0;
	int64_t Day = 0;
	DateFromDays(Days, Year, Month, Day);
	std::string Out;
	AppendPadded(Out, Year, 4);
	Out += '-';
	AppendPadded(Out, Month, 2);
	Out += '-';
	AppendPadded(Out, Day, 2);
	Out += 'T';
	AppendPadded(Out, Rest / (60 * MinuteMs), 2);
	Out += ':';
	AppendPadded(Out, Rest / MinuteMs % 60, 2);
	Out += ':';
	AppendPadded(Out, Rest / SecondMs % 60, 2);
	Out += '.';
	AppendPadded(Out, Rest % SecondMs, 3);
	Out += 'Z';
	return Out;
}

std::optional<Millis> FromTimestamp(std::string_view Source)
{
	if (Source.size() < 20 || Source.size() > 30 || Source[4] != '-' || Source[7] != '-' ||
		Source[10] != 'T' || Source[13] != ':' || Source[16] != ':' || Source.back() != 'Z')
	{
		return std::nullopt;
	}
	int64_t Part = 0;
	if (Source.size() > 20)
	{
		const size_t Digits = Source.size() - 21;
		if (Source[19] != '.' || DigitsAt(Source, 20, Digits) < 0 || Digits == 0)
		{
			return std::nullopt;
		}
		for (size_t Next = 0; Next < 3; ++Next)
		{
			Part = Part * 10 + (Next < Digits ? Source[20 + Next] - '0' : 0);
		}
	}
	const std::optional<Millis> Moment = MomentOf(DigitsAt(Source, 0, 4), DigitsAt(Source, 5, 2),
		DigitsAt(Source, 8, 2), DigitsAt(Source, 11, 2), DigitsAt(Source, 14, 2), DigitsAt(Source, 17, 2));
	return Moment ? std::optional<Millis>(*Moment + Part) : std::nullopt;
}

std::optional<Millis> FromHttpDate(std::string_view Source)
{
	if (Source.size() != 29 || Source.substr(3, 2) != ", " || Source[7] != ' ' || Source[11] != ' ' ||
		Source[16] != ' ' || Source[19] != ':' || Source[22] != ':' || Source.substr(25) != " GMT")
	{
		return std::nullopt;
	}
	const size_t Day = DayNames.find(Source.substr(0, 3));
	const size_t Month = MonthNames.find(Source.substr(8, 3));
	if (Day == std::string_view::npos || Month == std::string_view::npos || Day % 3 != 0 || Month % 3 != 0)
	{
		return std::nullopt;
	}
	return MomentOf(DigitsAt(Source, 12, 4), static_cast<int64_t>(Month / 3) + 1, DigitsAt(Source, 5, 2),
		DigitsAt(Source, 17, 2), DigitsAt(Source, 20, 2), DigitsAt(Source, 23, 2));
}

bool IsUuid(std::string_view Source)
{
	if (Source.size() != 36)
	{
		return false;
	}
	for (size_t At = 0; At < Source.size(); ++At)
	{
		const bool bHyphen = At == 8 || At == 13 || At == 18 || At == 23;
		const char Letter = Source[At];
		const bool bCapital = Letter >= 'A' && Letter <= 'F';
		if (bHyphen ? Letter != '-' : !(IsSmallHex(Letter) || bCapital))
		{
			return false;
		}
	}
	return true;
}

bool IsGameId(std::string_view Source)
{
	if (Source.size() < 2 || Source.size() > 40 || Source[0] < 'a' || Source[0] > 'z')
	{
		return false;
	}
	for (const char Letter : Source)
	{
		if (!IsDigit(Letter) && Letter != '-' && (Letter < 'a' || Letter > 'z'))
		{
			return false;
		}
	}
	return true;
}

bool IsVersion(std::string_view Source)
{
	if (Source.size() > 64)
	{
		return false;
	}
	size_t At = 0;
	for (int Part = 0; Part < 3; ++Part)
	{
		if (Part > 0 && (At >= Source.size() || Source[At++] != '.'))
		{
			return false;
		}
		const size_t Start = At;
		while (At < Source.size() && IsDigit(Source[At]))
		{
			++At;
		}
		if (At == Start)
		{
			return false;
		}
	}
	if (At == Source.size())
	{
		return true;
	}
	if ((Source[At] != '-' && Source[At] != '+') || At + 1 == Source.size())
	{
		return false;
	}
	for (const char Letter : Source.substr(At + 1))
	{
		if (!IsLetterOrDigit(Letter) && Letter != '.' && Letter != '-')
		{
			return false;
		}
	}
	return true;
}

bool IsShortName(std::string_view Source)
{
	if (Source.empty() || Source.size() > 64)
	{
		return false;
	}
	for (const char Letter : Source)
	{
		if (!IsLetterOrDigit(Letter) && Letter != '_' && Letter != '.' && Letter != '-')
		{
			return false;
		}
	}
	return true;
}

bool IsSha256(std::string_view Source)
{
	if (Source.size() != 64)
	{
		return false;
	}
	for (const char Letter : Source)
	{
		if (!IsSmallHex(Letter))
		{
			return false;
		}
	}
	return true;
}

std::string EncodeForUrl(std::string_view Source)
{
	std::string Out;
	for (const char Letter : Source)
	{
		if (IsLetterOrDigit(Letter) || std::string_view("-_.!~*'()").find(Letter) != std::string_view::npos)
		{
			Out += Letter;
			continue;
		}
		Out += '%';
		for (const char Digit : ToHex(std::string_view(&Letter, 1)))
		{
			Out += Digit >= 'a' ? static_cast<char>(Digit - 'a' + 'A') : Digit;
		}
	}
	return Out;
}

std::string_view WebScheme(std::string_view Url)
{
	constexpr size_t MostLetters = 8192;
	const size_t End = Url.find("://");
	const std::string_view Scheme = Url.substr(0, End);
	if (End == std::string_view::npos || Url.size() > MostLetters || (Scheme != "https" && Scheme != "http"))
	{
		return {};
	}
	for (const char Letter : Url)
	{
		if (Letter <= ' ' || Letter > '~' ||
			std::string_view("\"<>\\^`{|}").find(Letter) != std::string_view::npos)
		{
			return {};
		}
	}
	const std::string_view Rest = Url.substr(End + 3);
	const std::string_view Host = Rest.substr(0, Rest.find_first_of("/?#"));
	const bool bHost = !Host.empty() && (IsLetterOrDigit(Host[0]) || Host[0] == '[');
	return bHost && Host.find('@') == std::string_view::npos ? Scheme : std::string_view();
}

}
