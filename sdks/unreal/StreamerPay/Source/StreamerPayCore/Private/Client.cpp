#include "StreamerPayCore/Client.h"

#include "Badge.h"
#include "Chapters.h"
#include "Crashes.h"
#include "Http.h"
#include "Licence.h"
#include "Playtime.h"
#include "Store.h"
#include "Updates.h"

#include <cmath>
#include <utility>

namespace StreamerPay
{

/** The order is that of the reference: whoever is made first is asked first. */
struct GameClient::Parts
{
	Parts(const GameConfig& InConfig, Engine& InDevice)
		: Config(InConfig)
		, Device(InDevice)
		, Files(InDevice)
		, Api(InConfig.Api, InDevice)
		, Own(Config, InDevice, Api, Files, [this] { return Play && Play->IsPlaying(); })
		, Update(Config, InDevice, Own, Files)
		, Play(std::in_place, Config, InDevice, Api, Own, Files)
		, Crash(Config, InDevice, Api, Own, Files)
		, Chapter(InDevice, Own, Files)
		, Look(InDevice, Own, Files)
	{
	}

	const GameConfig Config;
	Engine& Device;
	Store Files;
	Server Api;
	Licence Own;
	Updates Update;
	/** Optional only because the licence, which comes first, asks for it. */
	std::optional<Playtime> Play;
	Crashes Crash;
	Chapters Chapter;
	Badge Look;
};

GameClient::GameClient(const GameConfig& Config, Engine& Device)
	: Own(std::make_unique<Parts>(Config, Device))
{
}

GameClient::~GameClient() = default;

void GameClient::Update()
{
	Own->Api.Deliver();
	Own->Own.Update();
	Own->Update.Update();
	Own->Play->Update();
	Own->Chapter.Update();
	Own->Crash.Update();
	Own->Look.Update(Own->Play->IsPlaying());
}

void GameClient::Deliver()
{
	Own->Api.Deliver();
}

bool GameClient::IsBusy() const
{
	return Own->Api.IsBusy();
}

bool GameClient::MayPlay() const
{
	const std::optional<UpdateOffer> Offer = Own->Update.Offer();
	return Own->Own.MayPlay() && !(Offer && Offer->bRequired);
}

Screen GameClient::See() const
{
	const Licence& Mine = Own->Own;
	Screen Out;
	Out.bMayPlay = MayPlay();
	Out.bLicensed = Mine.MayPlay();
	Out.bPlays = Own->Play->IsPlaying();
	Out.bHasNetwork = Own->Device.HasNetwork();
	if (Mine.Claims())
	{
		Out.LicenceId = Mine.Claims()->Id;
		Out.LicenceKind = Mine.Claims()->Kind;
	}
	Out.Activation = Mine.Activation();
	Out.EulaToAccept = Mine.NeededEula();
	Out.Code = Mine.ShownCode();
	Out.bRetries = Mine.HasFailed();
	Out.RetrySeconds = static_cast<int>(std::ceil(Mine.Wait()));
	Out.bGoOnline = Mine.AsksToGoOnline();
	Out.DaysLeft = Mine.LeftMs() > 0 ? static_cast<int>(std::min<Millis>(Mine.LeftMs() / DayMs, 365)) : 0;
	Out.bLicenceOver = Mine.IsOver();
	Out.Ending = Mine.Ending();
	Out.Update = Own->Update.Offer();
	Out.Download = Own->Update.LastDownload();
	Out.bAsksForCrashLog = Own->Crash.Asks();
	if (const BadgeSettings* Badge = Own->Look.Shown(Out.bPlays))
	{
		Out.Badge = BadgeLook{Badge->Text, Badge->Label, Badge->Code, Badge->Site, Badge->Tag,
			Badge->Position, Badge->Size, static_cast<int>(Badge->Opacity)};
	}
	return Out;
}

void GameClient::Activate()
{
	Own->Own.Activate();
}

void GameClient::AcceptEula()
{
	Own->Own.AcceptEula();
}

void GameClient::HurryUp()
{
	Own->Own.HurryUp();
}

void GameClient::Play()
{
	if (MayPlay())
	{
		Own->Play->Play();
	}
}

bool GameClient::Chapter(std::string_view Id)
{
	return Own->Chapter.Reach(Id);
}

void GameClient::Download()
{
	Own->Update.Download();
}

void GameClient::SendCrashLog(bool bYes)
{
	Own->Crash.Decide(bYes);
}

void GameClient::ShowBadge(bool bVisible)
{
	Own->Look.Show(bVisible);
}

bool GameClient::ToggleBadge()
{
	return Own->Look.Toggle(Own->Play->IsPlaying());
}

bool GameClient::IsBadgeHidden() const
{
	return Own->Look.IsHidden();
}

void GameClient::ReduceFlashing(bool bOn)
{
	Own->Look.ReduceFlashing(bOn);
}

bool GameClient::TakeFlash()
{
	return Own->Look.TakeFlash();
}

void GameClient::Quit()
{
	Own->Play->Stop();
	Own->Crash.Quit();
}

}
