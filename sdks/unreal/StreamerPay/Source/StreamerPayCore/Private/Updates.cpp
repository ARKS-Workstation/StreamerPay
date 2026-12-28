#include "Updates.h"

#include "Tokens.h"

#include <utility>

namespace StreamerPay
{

namespace
{

constexpr double CheckEverySeconds = 6 * 3600;

}

Updates::Updates(const GameConfig& InConfig, Engine& InDevice, Licence& InOwn, Store& InFiles)
	: Config(InConfig)
	, Device(InDevice)
	, Own(InOwn)
	, Files(InFiles)
	, Trusted(InConfig.ReleaseKeys)
	, Checking(InDevice)
{
}

std::string Updates::Channel() const
{
	const std::optional<LicenceClaims>& Claims = Own.Claims();
	const bool bPlaytestOver = Config.Channel == "playtest" && (!Claims || Claims->Kind != "playtest");
	return bPlaytestOver || (Claims && TurnedAway == Claims->Id) ? "stable" : Config.Channel;
}

std::optional<UpdateOffer> Updates::Offer() const
{
	if (!Latest || Latest->Version == Config.Version)
	{
		return std::nullopt;
	}
	// Another channel has not come as far as this build yet. That is no reason to go back.
	if (Latest->Channel != Config.Channel && CompareVersions(Latest->Version, Config.Version) <= 0)
	{
		return std::nullopt;
	}
	const bool bUnsupported = CompareVersions(Config.Version, Latest->MinSupported) < 0;
	return UpdateOffer{Latest->Version, Latest->bRequired || bUnsupported, Latest->Notes};
}

void Updates::Update()
{
	if (!Own.IsHeld())
	{
		return;
	}
	Checking.Attempt(
		[this](const Task::Settle& Settle)
		{
			const std::string From = Channel();
			ApiRequest Request;
			Request.Param = Config.Game;
			Request.Query = {{"platform", Config.Platform}, {"channel", From}, {"version", Config.Version}};
			Own.Send(Operations::GetManifest, std::move(Request),
				[this, Settle, From](const Answer& Said) { Settle(HearManifest(From, Said)); });
		});
}

Outcome Updates::HearManifest(const std::string& From, const Answer& Said)
{
	if (Said.bOk)
	{
		std::map<std::string, int64_t>& Sequences = Files.Waiting.ManifestSeq;
		const auto Last = Sequences.find(From);
		ManifestCheck Check = {
			Trusted, Config.Game, Config.Platform, From, Device.DeviceTime(), std::nullopt};
		if (Last != Sequences.end())
		{
			Check.LastSeq = Last->second;
		}
		ReleaseManifest Manifest;
		if (CheckManifest(Said.Body, Check, Manifest) == EVerdict::Good)
		{
			Sequences[From] = Manifest.ManifestSeq;
			if (Asked != EDownload::Asks && (!Latest || Latest->Version != Manifest.Version))
			{
				Asked = EDownload::None;
			}
			Latest = std::move(Manifest);
			Files.SaveQueue();
		}
		Checking.Rest(CheckEverySeconds);
	}
	else if (Said.Code == "wrong_licence_kind" && From != "stable")
	{
		TurnedAway = Own.Claims() ? Own.Claims()->Id : std::string();
		return DoneWith;
	}
	return Said;
}

void Updates::Download()
{
	const std::optional<UpdateOffer> Offered = Offer();
	if (!Offered || !Own.IsHeld() || Asked == EDownload::Asks)
	{
		return;
	}
	Asked = EDownload::Asks;
	ApiRequest Request;
	Request.Param = Config.Game;
	Request.Key = RandomUuid();
	Request.Body = Json::Object();
	Request.Body.Set("platform", Config.Platform);
	Request.Body.Set("channel", Latest->Channel);
	Request.Body.Set("version", Offered->Version);
	Own.Send(Operations::CreateDownload, std::move(Request),
		[this](const Answer& Said)
		{
			const std::string Url = Said.bOk ? ReadDownload(Said.Body).value_or("") : std::string();
			// An address of another kind could start a program on the device.
			const bool bGood = !Url.empty() && WebScheme(Url) == WebScheme(Config.Api);
			Asked = bGood ? EDownload::Opened : EDownload::Failed;
			if (bGood)
			{
				Device.OpenUrl(Url);
			}
			// Another release has taken its place.
			if (Said.Code == "release_not_found")
			{
				Checking.Rest(0);
			}
		});
}

}
