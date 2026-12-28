#include "StreamerPayCore/BuildSettings.h"

#include "Text.h"

#include <algorithm>
#include <map>

namespace StreamerPay
{

namespace
{

constexpr std::string_view OwnSection = "[/Script/StreamerPay.StreamerPaySettings]";
constexpr std::string_view ProjectSection = "[/Script/EngineSettings.GeneralProjectSettings]";

/** A value as Unreal writes it: `text`, `"text"`, `(Name=value,...)` or `(value,...)`. */
struct IniValue
{
	std::string Text;
	/** Of the parts, in their order. In a list, each one is empty. */
	std::vector<std::string> Names;
	std::vector<IniValue> Parts;

	const IniValue* Find(std::string_view Name) const
	{
		for (size_t At = 0; At < Parts.size(); ++At)
		{
			if (Names[At] == Name)
			{
				return &Parts[At];
			}
		}
		return nullptr;
	}
	std::string TextOf(std::string_view Name, std::string_view Otherwise = "") const
	{
		const IniValue* Found = Find(Name);
		return Found ? Found->Text : std::string(Otherwise);
	}
};

class IniValueReader
{
public:
	explicit IniValueReader(std::string_view InSource)
		: Source(InSource)
	{
	}

	IniValue Read(int Depth = 0)
	{
		IniValue Out;
		if (Take('"'))
		{
			while (At < Source.size() && !Take('"'))
			{
				At += Source[At] == '\\' && At + 1 < Source.size() ? 1 : 0;
				Out.Text += Source[At++];
			}
		}
		else if (Depth < MostDepth && Take('('))
		{
			while (At < Source.size() && !Take(')'))
			{
				const size_t End = Source.find_first_of("=(),\"", At);
				std::string Name;
				if (End != std::string_view::npos && Source[End] == '=')
				{
					Name = Source.substr(At, End - At);
					At = End + 1;
				}
				Out.Names.push_back(std::move(Name));
				Out.Parts.push_back(Read(Depth + 1));
				if (!Take(',') && At < Source.size() && Source[At] != ')')
				{
					++At;
				}
			}
		}
		else
		{
			const size_t End =
				Depth == 0 ? Source.size() : std::min(Source.find_first_of(",)", At), Source.size());
			Out.Text = Source.substr(At, End - At);
			At = End;
		}
		return Out;
	}

private:
	static constexpr int MostDepth = 8;

	bool Take(char Letter)
	{
		if (At >= Source.size() || Source[At] != Letter)
		{
			return false;
		}
		++At;
		return true;
	}

	std::string_view Source;
	size_t At = 0;
};

std::vector<PublicKey> ReadKeys(const IniValue* List)
{
	std::vector<PublicKey> Out;
	for (const IniValue& Key : List ? List->Parts : std::vector<IniValue>())
	{
		Out.push_back({Key.TextOf("Id"), Key.TextOf("Modulus"), Key.TextOf("Exponent", "AQAB")});
	}
	return Out;
}

std::string_view TrimLine(std::string_view Line)
{
	const size_t First = Line.find_first_not_of(" \t\r\xEF\xBB\xBF");
	const size_t Last = Line.find_last_not_of(" \t\r");
	return First == std::string_view::npos ? std::string_view() : Line.substr(First, Last - First + 1);
}

}

BuildSettings ReadBuildSettings(std::string_view DefaultGameIni)
{
	std::map<std::string, std::string> Own;
	std::string ProjectVersion;
	std::string_view Section;
	while (!DefaultGameIni.empty())
	{
		const size_t End = std::min(DefaultGameIni.find('\n'), DefaultGameIni.size());
		const std::string_view Line = TrimLine(DefaultGameIni.substr(0, End));
		DefaultGameIni.remove_prefix(std::min(End + 1, DefaultGameIni.size()));
		const size_t Equals = Line.find('=');
		if (StartsWith(Line, "["))
		{
			Section = Line;
		}
		else if (Equals != std::string_view::npos && Section == OwnSection)
		{
			Own[std::string(TrimLine(Line.substr(0, Equals)))] = TrimLine(Line.substr(Equals + 1));
		}
		else if (Equals != std::string_view::npos && Section == ProjectSection &&
				 TrimLine(Line.substr(0, Equals)) == "ProjectVersion")
		{
			ProjectVersion = IniValueReader(TrimLine(Line.substr(Equals + 1))).Read().Text;
		}
	}
	const IniValue Server = IniValueReader(Own["Release"]).Read();
	const std::string Version = IniValueReader(Own["Version"]).Read().Text;
	const std::string Channel = Lower(Own["Channel"]);
	BuildSettings Out;
	Out.bEnabled = Lower(Own["bEnabled"]) != "false";
	Out.Config.Api = Server.TextOf("ApiAddress");
	Out.Config.Game = Server.TextOf("GameId");
	Out.Config.Issuer = Server.TextOf("Issuer", "streamerpay");
	Out.Config.Channel = Channel.empty() ? "stable" : Channel;
	Out.Config.Version = Version.empty() ? ProjectVersion : Version;
	Out.Config.LicenceKeys = ReadKeys(Server.Find("LicenceKeys"));
	Out.Config.ReleaseKeys = ReadKeys(Server.Find("ReleaseKeys"));
	return Out;
}

}
