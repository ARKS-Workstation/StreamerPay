#include "RunnerGame.h"

#include <algorithm>
#include <utility>

using StreamerPay::Json;

namespace
{

constexpr double FrameSeconds = 5;
/** The runner answers once there is a command. */
constexpr double PatienceSeconds = 300;
constexpr int MostFailures = 5;
/** The log in a `crash` is longer than what the server takes. */
constexpr size_t MostCommandBytes = 16 * 1024 * 1024;

std::string TextAt(const Json& From, const char* Name)
{
	const Json* Found = From.Find(Name);
	return Found && Found->AsText() ? *Found->AsText() : std::string();
}

bool FlagAt(const Json& From, const char* Name)
{
	const Json* Found = From.Find(Name);
	return Found && Found->AsFlag().value_or(false);
}

int64_t WholeAt(const Json& From, const char* Name)
{
	const Json* Found = From.Find(Name);
	return Found ? Found->AsWhole().value_or(0) : 0;
}

/** So many digits as a number. */
int64_t DigitsAt(const std::string& Source, size_t At, size_t Count)
{
	int64_t Value = 0;
	for (const char Digit : Source.substr(At, Count))
	{
		Value = Value * 10 + (Digit - '0');
	}
	return Value;
}

/** `2027-03-01T08:00:00.000Z`, as the runner writes every time. */
int64_t TimeAt(const Json& From, const char* Name)
{
	const std::string Source = TextAt(From, Name);
	if (Source.size() != 24)
	{
		return 0;
	}
	const int64_t Month = DigitsAt(Source, 5, 2);
	// The days since 1970, in the calendar that begins its years with March.
	const int64_t Year = DigitsAt(Source, 0, 4) - (Month <= 2 ? 1 : 0);
	const int64_t DayOfYear =
		(153 * (Month > 2 ? Month - 3 : Month + 9) + 2) / 5 + DigitsAt(Source, 8, 2) - 1;
	const int64_t Days = Year * 365 + Year / 4 - Year / 100 + Year / 400 + DayOfYear - 719468;
	const int64_t Minutes = (Days * 24 + DigitsAt(Source, 11, 2)) * 60 + DigitsAt(Source, 14, 2);
	return (Minutes * 60 + DigitsAt(Source, 17, 2)) * 1000 + DigitsAt(Source, 20, 3);
}

std::vector<StreamerPay::PublicKey> KeysAt(const Json& From, const char* Name)
{
	std::vector<StreamerPay::PublicKey> Keys;
	if (const Json* Found = From.Find(Name))
	{
		for (const Json& Key : Found->Items())
		{
			Keys.push_back({TextAt(Key, "kid"), TextAt(Key, "n"), TextAt(Key, "e")});
		}
	}
	return Keys;
}

/** What the player sees, as the runner reads it (`Screen` in `control.ts`). */
Json Describe(const StreamerPay::Screen& Seen, const std::vector<std::string>& Opened, bool bFlashed)
{
	Json Licence;
	if (!Seen.LicenceId.empty())
	{
		Licence = Json::Object();
		Licence.Set("id", Seen.LicenceId).Set("kind", Seen.LicenceKind);
	}
	Json Eula;
	if (Seen.EulaToAccept)
	{
		Eula = Json::Object();
		Eula.Set("version", Seen.EulaToAccept->Version).Set("url", Seen.EulaToAccept->Url);
	}
	Json Activation;
	if (Seen.Code)
	{
		Activation = Json::Object();
		Activation.Set("user_code", Seen.Code->Code).Set("verification_uri", Seen.Code->Address);
	}
	Json Update;
	if (Seen.Update)
	{
		Update = Json::Object();
		Update.Set("version", Seen.Update->Version).Set("required", Json::Flag(Seen.Update->bRequired));
		Update.Set("notes", Seen.Update->Notes);
	}
	Json Badge;
	if (Seen.Badge)
	{
		Badge = Json::Object();
		Badge.Set("text", Seen.Badge->Text).Set("tag", Seen.Badge->Tag).Set("flashed", Json::Flag(bFlashed));
	}
	Json Addresses = Json::List();
	for (const std::string& Address : Opened)
	{
		Addresses.Add(Json::Text(Address));
	}
	Json Out = Json::Object();
	Out.Set("may_play", Json::Flag(Seen.bMayPlay));
	Out.Set("licence", std::move(Licence));
	Out.Set("eula", std::move(Eula));
	Out.Set("activation", std::move(Activation));
	Out.Set("go_online", Json::Flag(Seen.bGoOnline));
	Out.Set("licence_over", Json::Flag(Seen.bLicenceOver));
	Out.Set("update", std::move(Update));
	Out.Set("opened", std::move(Addresses));
	Out.Set("asks_for_crash_log", Json::Flag(Seen.bAsksForCrashLog));
	Out.Set("badge", std::move(Badge));
	return Out;
}

}

RunnerGame::RunnerGame(const std::string& Runner, StreamerPay::Engine& InDevice, RunnerWorld& InWorld)
	: Desk(Runner + "/control")
	, Device(InDevice)
	, World(InWorld)
	, Report(Json::Object())
{
	Ask();
}

bool RunnerGame::Step()
{
	if (Heard)
	{
		Hear(*std::exchange(Heard, std::nullopt));
	}
	if (Doing == EDoing::Settles)
	{
		Client->Update();
		if (!Client->IsBusy())
		{
			if (Left > 0)
			{
				Pass(std::min(Left, FrameSeconds));
				Left -= FrameSeconds;
			}
			else
			{
				Answer(Client->See());
			}
		}
	}
	else if (Doing == EDoing::Quits)
	{
		Client->Deliver();
		if (!Client->IsBusy())
		{
			Client.reset();
			Answer({});
		}
	}
	return Doing != EDoing::Nothing;
}

void RunnerGame::Ask()
{
	Doing = EDoing::Asks;
	StreamerPay::HttpRequest Request;
	Request.Method = "POST";
	Request.Url = Desk;
	Request.Headers = {{"Content-Type", "application/json"}};
	Request.Body = Report.Write();
	Request.TimeoutSeconds = PatienceSeconds;
	Device.Send(Request, [this](const StreamerPay::HttpAnswer& Said) { Heard = Said; });
}

void RunnerGame::Hear(const StreamerPay::HttpAnswer& Said)
{
	const std::optional<Json> Command =
		Said.Status == 200 ? Json::Read(Said.Body, MostCommandBytes) : std::nullopt;
	if (!Command)
	{
		// If the answer was lost, asking again brings the same command.
		Doing = EDoing::Nothing;
		if (++Failures < MostFailures)
		{
			Ask();
		}
		return;
	}
	Failures = 0;
	CommandId = WholeAt(*Command, "id");
	CarryOut(TextAt(*Command, "do"), *Command);
}

void RunnerGame::CarryOut(const std::string& Name, const Json& Command)
{
	Doing = EDoing::Settles;
	Left = 0;
	if (Name == "finish")
	{
		bFinished = true;
		Doing = EDoing::Nothing;
	}
	else if (Name == "launch")
	{
		Launch(Command);
	}
	else if (!Client)
	{
		// A game that is not running has nothing to do.
		Answer({});
	}
	else if (Name == "crash")
	{
		World.LastLog = TextAt(Command, "log");
		Client.reset();
		Answer({});
	}
	else if (Name == "quit")
	{
		Client->Quit();
		Doing = EDoing::Quits;
	}
	else if (Name == "network")
	{
		World.bNetwork = FlagAt(Command, "up");
	}
	else if (Name == "wait")
	{
		Left = static_cast<double>(WholeAt(Command, "seconds"));
	}
	else if (Name == "sleep")
	{
		Pass(static_cast<double>(WholeAt(Command, "seconds")));
	}
	else if (Name == "set_clock")
	{
		World.Now = TimeAt(Command, "now");
	}
	else if (Name == "activate")
	{
		Client->Activate();
	}
	else if (Name == "accept_eula")
	{
		Client->AcceptEula();
	}
	else if (Name == "play")
	{
		Client->Play();
	}
	else if (Name == "chapter")
	{
		Client->Chapter(TextAt(Command, "chapter_id"));
	}
	else if (Name == "download")
	{
		Client->Download();
	}
	else if (Name == "send_crash_log")
	{
		Client->SendCrashLog(FlagAt(Command, "yes"));
	}
	else if (Name == "show_badge")
	{
		Client->ShowBadge(FlagAt(Command, "visible"));
	}
	else if (Name == "reduce_flashing")
	{
		Client->ReduceFlashing(FlagAt(Command, "on"));
	}
	else
	{
		Fail("this sample does not know the command `" + Name + "`");
	}
}

void RunnerGame::Launch(const Json& Command)
{
	const Json* Build = Command.Find("config");
	if (!Build)
	{
		Fail("`launch` has no `config`");
		return;
	}
	if (FlagAt(Command, "fresh"))
	{
		for (const StreamerPay::EStored Name : {StreamerPay::EStored::Install, StreamerPay::EStored::Licence,
				 StreamerPay::EStored::Queue, StreamerPay::EStored::CrashLog})
		{
			Device.Forget(Name);
		}
		World.LastLog.clear();
	}
	World.Now = TimeAt(Command, "now");
	World.bNetwork = FlagAt(Command, "network");
	StreamerPay::GameConfig Config;
	Config.Api = TextAt(*Build, "api");
	Config.Game = TextAt(*Build, "game");
	Config.Platform = TextAt(*Build, "platform");
	Config.Channel = TextAt(*Build, "channel");
	Config.Version = TextAt(*Build, "version");
	Config.Issuer = TextAt(*Build, "issuer");
	Config.LicenceKeys = KeysAt(*Build, "licence_keys");
	Config.ReleaseKeys = KeysAt(*Build, "release_keys");
	const std::string Problem = StreamerPay::FindProblem(Config, false);
	if (!Problem.empty())
	{
		Fail(Problem);
		return;
	}
	Client = std::make_unique<StreamerPay::GameClient>(Config, Device);
	Client->Update();
	if (FlagAt(Command, "at_once"))
	{
		Answer(Client->See());
	}
}

void RunnerGame::Answer(const StreamerPay::Screen& Seen)
{
	const bool bFlashed = Client && Seen.Badge && Client->TakeFlash();
	Report = Json::Object();
	Report.Set("id", Json::Number(CommandId));
	Report.Set("screen", Describe(Seen, World.Opened, bFlashed));
	World.Opened.clear();
	Ask();
}

void RunnerGame::Fail(const std::string& Why)
{
	Report = Json::Object();
	Report.Set("id", Json::Number(CommandId)).Set("error", Why);
	Ask();
}

void RunnerGame::Pass(double Seconds)
{
	World.Uptime += Seconds;
	World.Now += static_cast<int64_t>(Seconds) * 1000;
}
