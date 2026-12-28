#include "StreamerPayCore/Log.h"

#include "Crypto.h"
#include "Text.h"

#include <algorithm>

namespace StreamerPay
{

namespace
{

/** How many lines of the stack count. Further down, all crashes look alike. */
constexpr int SignatureFrames = 3;
constexpr int SignatureLines = 60;
constexpr size_t ShortestName = 3;

bool IsBlank(char Letter)
{
	return Letter == ' ' || Letter == '\t' || Letter == '\r' || Letter == '\n';
}

std::string_view Trim(std::string_view Source)
{
	while (!Source.empty() && IsBlank(Source.front()))
	{
		Source.remove_prefix(1);
	}
	while (!Source.empty() && IsBlank(Source.back()))
	{
		Source.remove_suffix(1);
	}
	return Source;
}

char LowerLetter(char Letter)
{
	return Letter >= 'A' && Letter <= 'Z' ? static_cast<char>(Letter - 'A' + 'a') : Letter;
}

/** Whether this stands here, in small or in capital letters. `Word` is in small ones. */
bool StandsAt(std::string_view Source, size_t At, std::string_view Word)
{
	if (At + Word.size() > Source.size())
	{
		return false;
	}
	for (size_t Next = 0; Next < Word.size(); ++Next)
	{
		if (LowerLetter(Source[At + Next]) != Word[Next])
		{
			return false;
		}
	}
	return true;
}

bool Contains(std::string_view Source, std::string_view Word)
{
	for (size_t At = 0; At + Word.size() <= Source.size(); ++At)
	{
		if (StandsAt(Source, At, Word))
		{
			return true;
		}
	}
	return false;
}

/** Goes through the lines of a log from its end. */
bool TakeLastLine(std::string_view& Source, std::string_view& Line)
{
	while (!Source.empty())
	{
		const size_t Start = Source.find_last_of('\n');
		Line = Trim(Start == std::string_view::npos ? Source : Source.substr(Start + 1));
		Source = Source.substr(0, Start == std::string_view::npos ? 0 : Start);
		if (!Line.empty())
		{
			return true;
		}
	}
	return false;
}

/** Without paths, addresses and numbers, which are others on every device. */
std::string Simplify(std::string_view Line)
{
	std::string Out;
	for (size_t At = 0; At < Line.size();)
	{
		const char Letter = Line[At];
		const char Next = At + 1 < Line.size() ? Line[At + 1] : ' ';
		const char After = At + 2 < Line.size() ? Line[At + 2] : ' ';
		const bool bDrive =
			IsLetterOrDigit(Letter) && !IsDigit(Letter) && Next == ':' && (After == '\\' || After == '/');
		if (bDrive || Letter == '/' || (Letter == '\\' && Next == '\\'))
		{
			At += bDrive ? 3 : Letter == '/' ? 1 : 2;
			while (At < Line.size() && !IsBlank(Line[At]) &&
				   std::string_view(":*?\"<>|").find(Line[At]) == std::string_view::npos)
			{
				++At;
			}
			Out += "<path>";
		}
		else if (IsDigit(Letter))
		{
			const bool bHex = Letter == '0' && (Next == 'x' || Next == 'X');
			At += bHex ? 2 : 1;
			while (At < Line.size() && (IsDigit(Line[At]) || (bHex && LowerLetter(Line[At]) >= 'a' &&
																 LowerLetter(Line[At]) <= 'f')))
			{
				++At;
			}
			Out += "<number>";
		}
		else
		{
			Out += Letter;
			++At;
		}
	}
	return std::string(Trim(Out));
}

/** A line of Unreal's log without what stands before the message: `[time][frame]LogWindows: Error: `. */
std::string_view MessageOf(std::string_view Line)
{
	const size_t Found = Line.find("Error: ");
	return Trim(Found == std::string_view::npos ? Line : Line.substr(Found + 7));
}

/**
 * What Unreal writes when it crashes: the reason, and then the stack, line by line and each one an
 * error. The last of them is the same in every crash.
 */
std::string UnrealCrash(std::string_view Log)
{
	const size_t Found = Log.rfind("=== Critical error: ===");
	if (Found == std::string_view::npos)
	{
		return {};
	}
	std::string_view Rest = Log.substr(Found);
	std::string Out;
	int Frames = 0;
	for (int Line = 0; Line < SignatureLines && !Rest.empty() && Frames < SignatureFrames; ++Line)
	{
		const size_t End = std::min(Rest.find('\n'), Rest.size());
		const std::string_view Message = MessageOf(Rest.substr(0, End));
		Rest.remove_prefix(std::min(End + 1, Rest.size()));
		if (Line == 0 || Message.empty() || Message == "Fatal error!")
		{
			continue;
		}
		const bool bFrame = StandsAt(Message, 0, "[callstack]");
		if (Frames > 0 && !bFrame)
		{
			break;
		}
		Frames += bFrame ? 1 : 0;
		// Where it stands in the code comes last: ` [C:\build\Door.cpp:42]`, or ` [File:C:\build\Door.cpp]`.
		Out += Simplify(Message.substr(0, bFrame ? Message.rfind(" [") : Message.find(" [File:"))) + "\n";
	}
	return Out;
}

bool IsWordLetter(char Letter)
{
	return IsLetterOrDigit(Letter) || Letter == '_' || static_cast<uint8_t>(Letter) >= 0x80;
}

/**
 * The end of an IP address that begins here, with its port, or the same place if none does. A time such as
 * `18:30:00`, a version of three numbers and `ADoor::Open` are none.
 */
size_t EndOfAddress(std::string_view Source, size_t At)
{
	const size_t End = std::min(Source.find_first_not_of("0123456789abcdefABCDEF:.", At), Source.size());
	const std::string_view Run = Source.substr(At, End - At);
	if (End < Source.size() && IsWordLetter(Source[End]))
	{
		return At;
	}
	int Dots = 0;
	int Colons = 0;
	int Digits = 0;
	int Number = 0;
	bool bDecimal = true;
	for (const char Letter : Run)
	{
		Dots += Letter == '.' ? 1 : 0;
		Colons += Letter == ':' ? 1 : 0;
		Digits += IsDigit(Letter) ? 1 : 0;
		bDecimal = bDecimal && (IsDigit(Letter) || Letter == '.' || Letter == ':');
		Number = IsDigit(Letter) ? std::min(Number * 10 + (Letter - '0'), 100000) : 0;
		// The parts of an IPv4 address go up to 255. What comes after a colon is its port.
		bDecimal = bDecimal && (Colons > 0 || Number <= 255);
	}
	const bool bFour = bDecimal && Colons <= 1 && (Dots == 3 || (Dots == 4 && Run.back() == '.'));
	const bool bSix =
		Digits > 0 && (Colons >= 7 || (Colons >= 2 && Run.find("::") != std::string_view::npos));
	if (!bFour && !bSix)
	{
		return At;
	}
	return Run.back() == '.' ? End - 1 : End;
}

/** The end of a run of letters that a token or an email address is made of. */
size_t EndOfRun(std::string_view Source, size_t At, std::string_view Others)
{
	while (At < Source.size() &&
		   (IsLetterOrDigit(Source[At]) || Others.find(Source[At]) != std::string_view::npos))
	{
		++At;
	}
	return At;
}

/** Where the name of a folder ends, or a line. */
constexpr std::string_view FolderEnds = "/\\\r\n\"";

/** The name of the folder of a user begins here: after `Users`, or after `home`. */
bool IsUserFolder(std::string_view Source, size_t At)
{
	if (At == 0 || (Source[At - 1] != '/' && Source[At - 1] != '\\') ||
		FolderEnds.find(Source[At]) != std::string_view::npos || IsBlank(Source[At]))
	{
		return false;
	}
	// In JSON, and in some paths, a slash comes twice.
	const std::string_view Before = Source.substr(0, Source.find_last_not_of("/\\", At - 1) + 1);
	for (const std::string_view Word : {std::string_view("users"), std::string_view("home")})
	{
		if (Before.size() > Word.size() && StandsAt(Before, Before.size() - Word.size(), Word))
		{
			const char Slash = Before[Before.size() - Word.size() - 1];
			return Slash == '/' || Slash == '\\';
		}
	}
	return false;
}

}

std::string FindLastLog(const std::vector<std::string>& Files, std::string_view Project)
{
	const std::string Start = std::string(Project) + "-backup-";
	constexpr std::string_view End = ".log";
	std::string Newest;
	for (const std::string& File : Files)
	{
		// A date is written so that a later one sorts after an earlier one.
		if (File.size() > Start.size() + End.size() && StartsWith(File, Start) &&
			File.compare(File.size() - End.size(), End.size(), End) == 0 && File > Newest)
		{
			Newest = File;
		}
	}
	return Newest;
}

std::string CleanLog(std::string_view Source, const std::vector<std::string>& Names)
{
	std::vector<std::string> Words;
	for (const std::string& Name : Names)
	{
		// A name of one or two letters is part of too many words.
		if (Name.size() >= ShortestName)
		{
			Words.push_back(Lower(Name));
		}
	}
	constexpr std::string_view EmailLetters = "._%+-";
	std::string Out;
	Out.reserve(Source.size());
	bool bAddress = false;
	for (size_t At = 0; At < Source.size();)
	{
		const bool bStart = At == 0 || !IsWordLetter(Source[At - 1]);
		if (IsBlank(Source[At]) || Source[At] == '"')
		{
			bAddress = false;
		}
		bAddress =
			bAddress || (bStart && (StandsAt(Source, At, "https://") || StandsAt(Source, At, "http://")));
		if (bAddress && Source[At] == '?')
		{
			while (At < Source.size() && !IsBlank(Source[At]) && Source[At] != '"')
			{
				++At;
			}
			Out += "?<query>";
			continue;
		}
		if (IsUserFolder(Source, At))
		{
			At = std::min(Source.find_first_of(FolderEnds, At), Source.size());
			Out += "<user>";
			continue;
		}
		const auto Named = std::find_if(Words.begin(), Words.end(),
			[&](const std::string& Word)
			{
				const size_t End = At + Word.size();
				return bStart && StandsAt(Source, At, Word) &&
					   (End >= Source.size() || !IsWordLetter(Source[End]));
			});
		if (Named != Words.end())
		{
			At += Named->size();
			Out += "<name>";
			continue;
		}
		if (bStart && StandsAt(Source, At, "eyj"))
		{
			At = EndOfRun(Source, At, "._-");
			Out += "<token>";
			continue;
		}
		const bool bInRun = At > 0 && (Source[At - 1] == ':' || Source[At - 1] == '.');
		if (bStart && !bInRun && EndOfAddress(Source, At) != At)
		{
			At = EndOfAddress(Source, At);
			Out += "<address>";
			continue;
		}
		if (bStart && IsLetterOrDigit(Source[At]))
		{
			const size_t Sign = EndOfRun(Source, At, EmailLetters);
			const size_t End =
				Sign < Source.size() && Source[Sign] == '@' ? EndOfRun(Source, Sign + 1, ".-") : 0;
			if (End > Sign + 1 && Source.substr(Sign, End - Sign).find('.') != std::string_view::npos)
			{
				At = End;
				Out += "<email>";
				continue;
			}
		}
		Out += Source[At++];
	}
	return Out;
}

std::string CrashSignature(std::string_view Log)
{
	const std::string Known = UnrealCrash(Log);
	if (!Known.empty())
	{
		return Sha256Hex(Known);
	}
	std::string_view Rest = Log;
	std::string_view Line;
	std::string_view Last;
	while (TakeLastLine(Rest, Line))
	{
		Last = Last.empty() ? Line : Last;
		if (Contains(Line, "exception") || Contains(Line, "error") || Contains(Line, "fatal") ||
			Contains(Line, "assert"))
		{
			return Sha256Hex(Simplify(Line));
		}
	}
	return Sha256Hex(Simplify(Last));
}

}
