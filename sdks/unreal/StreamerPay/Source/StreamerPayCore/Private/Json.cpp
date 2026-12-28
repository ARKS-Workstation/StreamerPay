#include "StreamerPayCore/Json.h"

#include "Text.h"

#include <algorithm>

namespace StreamerPay
{

/** Reads one text from the start to the end. */
class JsonReader
{
public:
	explicit JsonReader(std::string_view InSource)
		: Source(InSource)
	{
	}

	std::optional<Json> Read()
	{
		Json Value;
		SkipSpace();
		if (!ReadValue(Value, 0))
		{
			return std::nullopt;
		}
		SkipSpace();
		return At == Source.size() ? std::optional<Json>(std::move(Value)) : std::nullopt;
	}

private:
	bool ReadValue(Json& Out, int Depth)
	{
		if (At >= Source.size())
		{
			return false;
		}
		switch (Source[At])
		{
		case '{':
			return ReadObject(Out, Depth);
		case '[':
			return ReadList(Out, Depth);
		case '"':
			Out.OwnKind = Json::EKind::Text;
			return ReadText(Out.OwnText);
		case 't':
			Out = Json::Flag(true);
			return ReadWord("true");
		case 'f':
			Out = Json::Flag(false);
			return ReadWord("false");
		case 'n':
			return ReadWord("null");
		default:
			return ReadNumber(Out);
		}
	}

	bool ReadObject(Json& Out, int Depth)
	{
		Out.OwnKind = Json::EKind::Object;
		if (Depth >= Json::MostDepth)
		{
			return false;
		}
		++At;
		SkipSpace();
		if (Take('}'))
		{
			return true;
		}
		do
		{
			SkipSpace();
			std::string Name;
			if (At >= Source.size() || Source[At] != '"' || !ReadText(Name))
			{
				return false;
			}
			SkipSpace();
			if (!Take(':'))
			{
				return false;
			}
			SkipSpace();
			Json Value;
			if (!ReadValue(Value, Depth + 1))
			{
				return false;
			}
			Out.OwnNames.push_back(std::move(Name));
			Out.OwnItems.push_back(std::move(Value));
			SkipSpace();
		} while (Take(','));
		return Take('}') && AreDifferent(Out.OwnNames);
	}

	bool ReadList(Json& Out, int Depth)
	{
		Out.OwnKind = Json::EKind::List;
		if (Depth >= Json::MostDepth)
		{
			return false;
		}
		++At;
		SkipSpace();
		if (Take(']'))
		{
			return true;
		}
		do
		{
			SkipSpace();
			Json Value;
			if (!ReadValue(Value, Depth + 1))
			{
				return false;
			}
			Out.OwnItems.push_back(std::move(Value));
			SkipSpace();
		} while (Take(','));
		return Take(']');
	}

	bool ReadText(std::string& Out)
	{
		++At;
		const size_t Start = Out.size();
		while (At < Source.size())
		{
			const char Letter = Source[At++];
			if (Letter == '"')
			{
				return IsUtf8(std::string_view(Out).substr(Start));
			}
			if (static_cast<uint8_t>(Letter) < 0x20)
			{
				return false;
			}
			if (Letter != '\\')
			{
				Out += Letter;
			}
			else if (!ReadEscape(Out))
			{
				return false;
			}
		}
		return false;
	}

	bool ReadEscape(std::string& Out)
	{
		if (At >= Source.size())
		{
			return false;
		}
		const char Letter = Source[At++];
		if (Letter == 'u')
		{
			uint32_t Character = 0;
			if (!ReadHex(Character) || (Character >= 0xDC00 && Character <= 0xDFFF))
			{
				return false;
			}
			if (Character >= 0xD800 && Character <= 0xDBFF)
			{
				uint32_t Second = 0;
				if (Source.substr(At, 2) != "\\u")
				{
					return false;
				}
				At += 2;
				if (!ReadHex(Second) || Second < 0xDC00 || Second > 0xDFFF)
				{
					return false;
				}
				Character = 0x10000 + ((Character - 0xD800) << 10) + (Second - 0xDC00);
			}
			AppendUtf8(Out, Character);
			return true;
		}
		constexpr std::string_view Letters = "\"\\/bfnrt";
		constexpr std::string_view Meanings = "\"\\/\b\f\n\r\t";
		const size_t Found = Letters.find(Letter);
		if (Found == std::string_view::npos)
		{
			return false;
		}
		Out += Meanings[Found];
		return true;
	}

	bool ReadHex(uint32_t& Out)
	{
		if (At + 4 > Source.size())
		{
			return false;
		}
		for (const char Letter : Source.substr(At, 4))
		{
			const size_t Digit =
				std::string_view("0123456789abcdef").find(Lower(std::string_view(&Letter, 1)));
			if (Digit == std::string_view::npos)
			{
				return false;
			}
			Out = Out * 16 + static_cast<uint32_t>(Digit);
		}
		At += 4;
		return true;
	}

	bool ReadNumber(Json& Out)
	{
		const bool bBelowZero = Take('-');
		std::string Digits;
		if (!ReadDigits(Digits) || (Digits.size() > 1 && Digits[0] == '0'))
		{
			return false;
		}
		int64_t Power = 0;
		if (Take('.'))
		{
			const size_t Whole = Digits.size();
			if (!ReadDigits(Digits))
			{
				return false;
			}
			Power = -static_cast<int64_t>(Digits.size() - Whole);
		}
		if (Take('e') || Take('E'))
		{
			const bool bDown = Take('-');
			if (!bDown)
			{
				Take('+');
			}
			std::string Exponent;
			if (!ReadDigits(Exponent))
			{
				return false;
			}
			int64_t Tens = 0;
			for (const char Digit : Exponent)
			{
				Tens = std::min<int64_t>(Tens * 10 + (Digit - '0'), Json::MostBytes * 8);
			}
			Power += bDown ? -Tens : Tens;
		}
		Out.OwnKind = Json::EKind::Number;
		Out.bWhole = ToWhole(Digits, Power, Out.OwnNumber);
		Out.OwnNumber = Out.bWhole && bBelowZero ? -Out.OwnNumber : Out.OwnNumber;
		return true;
	}

	/** Whether these digits, times ten to this power, are a whole number that is not too large. */
	static bool ToWhole(std::string_view Digits, int64_t Power, int64_t& Out)
	{
		Out = 0;
		Digits.remove_prefix(std::min(Digits.find_first_not_of('0'), Digits.size()));
		while (Power < 0 && !Digits.empty() && Digits.back() == '0')
		{
			Digits.remove_suffix(1);
			++Power;
		}
		if (Digits.empty())
		{
			return true;
		}
		if (Power < 0 || static_cast<int64_t>(Digits.size()) + Power > 16)
		{
			return false;
		}
		int64_t Value = 0;
		for (const char Digit : Digits)
		{
			Value = Value * 10 + (Digit - '0');
		}
		for (int64_t Tens = 0; Tens < Power; ++Tens)
		{
			Value *= 10;
		}
		Out = Value <= MostWhole ? Value : 0;
		return Value <= MostWhole;
	}

	bool ReadDigits(std::string& Out)
	{
		const size_t Start = At;
		while (At < Source.size() && IsDigit(Source[At]))
		{
			Out += Source[At++];
		}
		return At > Start;
	}

	bool ReadWord(std::string_view Word)
	{
		if (Source.substr(At, Word.size()) != Word)
		{
			return false;
		}
		At += Word.size();
		return true;
	}

	static bool AreDifferent(const std::vector<std::string>& Names)
	{
		std::vector<std::string_view> Sorted(Names.begin(), Names.end());
		std::sort(Sorted.begin(), Sorted.end());
		return std::adjacent_find(Sorted.begin(), Sorted.end()) == Sorted.end();
	}

	bool Take(char Letter)
	{
		if (At >= Source.size() || Source[At] != Letter)
		{
			return false;
		}
		++At;
		return true;
	}

	void SkipSpace()
	{
		while (At < Source.size() &&
			   (Source[At] == ' ' || Source[At] == '\t' || Source[At] == '\n' || Source[At] == '\r'))
		{
			++At;
		}
	}

	std::string_view Source;
	size_t At = 0;
};

namespace
{

void AppendQuoted(std::string& Out, std::string_view Source)
{
	Out += '"';
	for (const char Letter : Source)
	{
		if (Letter == '"' || Letter == '\\')
		{
			Out += '\\';
			Out += Letter;
		}
		else if (static_cast<uint8_t>(Letter) < 0x20)
		{
			Out += "\\u00";
			Out += ToHex(std::string_view(&Letter, 1));
		}
		else
		{
			Out += Letter;
		}
	}
	Out += '"';
}

}

Json Json::Flag(bool bValue)
{
	Json Out;
	Out.OwnKind = EKind::Flag;
	Out.OwnNumber = bValue ? 1 : 0;
	return Out;
}

Json Json::Number(int64_t Value)
{
	Json Out;
	Out.OwnKind = EKind::Number;
	Out.bWhole = true;
	Out.OwnNumber = Value;
	return Out;
}

Json Json::Text(std::string Value)
{
	Json Out;
	Out.OwnKind = EKind::Text;
	Out.OwnText = std::move(Value);
	return Out;
}

Json Json::List()
{
	Json Out;
	Out.OwnKind = EKind::List;
	return Out;
}

Json Json::Object()
{
	Json Out;
	Out.OwnKind = EKind::Object;
	return Out;
}

std::optional<Json> Json::Read(std::string_view Source, size_t Most)
{
	return Source.size() > Most ? std::nullopt : JsonReader(Source).Read();
}

std::string Json::Write() const
{
	std::string Out;
	WriteTo(Out);
	return Out;
}

const Json* Json::Find(std::string_view Name) const
{
	for (size_t At = 0; At < OwnNames.size(); ++At)
	{
		if (OwnNames[At] == Name)
		{
			return &OwnItems[At];
		}
	}
	return nullptr;
}

Json& Json::Add(Json Value)
{
	OwnItems.push_back(std::move(Value));
	return *this;
}

Json& Json::Set(std::string Name, Json Value)
{
	OwnNames.push_back(std::move(Name));
	OwnItems.push_back(std::move(Value));
	return *this;
}

void Json::WriteTo(std::string& Out) const
{
	switch (OwnKind)
	{
	case EKind::Null:
		Out += "null";
		break;
	case EKind::Flag:
		Out += OwnNumber != 0 ? "true" : "false";
		break;
	case EKind::Number:
		Out += std::to_string(OwnNumber);
		break;
	case EKind::Text:
		AppendQuoted(Out, OwnText);
		break;
	case EKind::List:
	case EKind::Object:
		Out += OwnKind == EKind::List ? '[' : '{';
		for (size_t At = 0; At < OwnItems.size(); ++At)
		{
			Out += At > 0 ? "," : "";
			if (OwnKind == EKind::Object)
			{
				AppendQuoted(Out, OwnNames[At]);
				Out += ':';
			}
			OwnItems[At].WriteTo(Out);
		}
		Out += OwnKind == EKind::List ? ']' : '}';
		break;
	}
}

}
