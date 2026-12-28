#include "Crashes.h"

#include "Crypto.h"
#include "Playtime.h"
#include "StreamerPayCore/Log.h"

#include <optional>
#include <utility>

namespace StreamerPay
{

Crashes::Crashes(const GameConfig& InConfig, Engine& InDevice, Server& InApi, Licence& InOwn, Store& InFiles)
	: Config(InConfig)
	, Device(InDevice)
	, Api(InApi)
	, Own(InOwn)
	, Files(InFiles)
	, Reporting(InDevice)
{
	// Whoever quits takes this mark away. A game can also die while it loads, or on the screen that asks
	// for an activation: "the game does not start" is what its log is for.
	const std::optional<StoredRun> Died =
		std::exchange(Files.Waiting.Run, StoredRun{Config.Version, Api.Now()});
	if (Died)
	{
		// The engine keeps its old logs for a while only, so this one is copied now.
		const std::string Log = Device.LastLog(MostCrashLogBytes);
		Device.Save(EStored::CrashLog, Log);
		Files.Waiting.Crash = StoredCrash{
			RandomUuid(), Own.InstallId(), Died->Version, Died->SeenAt, CrashSignature(Log), false};
	}
	Files.SaveQueue();
	ForgetOld();
}

void Crashes::Quit()
{
	Files.Waiting.Run.reset();
	Files.SaveQueue();
}

void Crashes::Decide(bool bYes)
{
	if (!Files.Waiting.Crash)
	{
		return;
	}
	if (!bYes)
	{
		Forget();
		return;
	}
	Files.Waiting.Crash->bAgreed = true;
	Files.SaveQueue();
}

void Crashes::Forget()
{
	Files.Waiting.Crash.reset();
	Files.SaveQueue();
	Device.Forget(EStored::CrashLog);
}

void Crashes::ForgetOld()
{
	if (Files.Waiting.Crash && Files.Waiting.Crash->OccurredAt < Api.Now() - KeptMs)
	{
		Forget();
	}
}

void Crashes::Update()
{
	const Millis Now = Api.Now();
	std::optional<StoredRun>& Run = Files.Waiting.Run;
	if (Run && (Now - Run->SeenAt >= MinuteMs || Run->SeenAt - Now >= MinuteMs))
	{
		Run->SeenAt = Now;
		Files.SaveQueue();
	}
	ForgetOld();
	if (Files.Waiting.Crash && Files.Waiting.Crash->bAgreed)
	{
		Reporting.Attempt([this](const Task::Settle& Settle) { Report(Settle); });
	}
}

void Crashes::Report(const Task::Settle& Settle)
{
	const StoredCrash& Crash = *Files.Waiting.Crash;
	std::string Log;
	if (!Device.Load(EStored::CrashLog, Log) || Log.size() > MostCrashLogBytes)
	{
		Log.clear();
	}
	ApiRequest Request;
	// A new key gets a new address, and `crash_id` keeps it one crash.
	Request.Key = RandomUuid();
	Request.Body = Json::Object();
	Request.Body.Set("crash_id", Crash.Id);
	Request.Body.Set("game", Config.Game);
	Request.Body.Set("install_id", Crash.InstallId);
	Request.Body.Set("version", Crash.Version);
	Request.Body.Set("platform", Config.Platform);
	Request.Body.Set("occurred_at", ToTimestamp(Crash.OccurredAt));
	Request.Body.Set("signature_hash", Crash.SignatureHash);
	if (!Log.empty())
	{
		Json File = Json::Object();
		File.Set("content_length", Json::Number(static_cast<int64_t>(Log.size())));
		File.Set("content_type", "text/plain");
		Request.Body.Set("log", std::move(File));
	}
	Own.Send(Operations::ReportCrash, Request,
		[this, Request, Log, Settle](const Answer& Said)
		{
			// A licence that has ended, or is on hold, is no reason to lose the log. Without the token, the
			// install ID is enough.
			if (!Said.bOk && !Said.bAgain && StartsWith(Said.Code, "licence_"))
			{
				Api.Call(Operations::ReportCrash, Request,
					[this, Log, Settle](const Answer& Then) { HearReport(Then, Log, Settle); });
				return;
			}
			HearReport(Said, Log, Settle);
		});
}

void Crashes::HearReport(const Answer& Said, const std::string& Log, const Task::Settle& Settle)
{
	const std::optional<CrashUpload> Upload = Said.bOk ? ReadCrashUpload(Said.Body) : std::nullopt;
	if (Upload && Upload->bWanted)
	{
		// The log goes nowhere that the API itself would not be.
		if (WebScheme(Upload->Url) != WebScheme(Config.Api))
		{
			Settle(NobodyAnswered);
			return;
		}
		Api.Upload(*Upload, Log,
			[this, Settle](bool bSent)
			{
				if (bSent)
				{
					Forget();
				}
				Settle(bSent ? DoneWith : NobodyAnswered);
			});
		return;
	}
	if (Said.bOk || !Said.bAgain)
	{
		Forget();
	}
	Settle(Said);
}

}
