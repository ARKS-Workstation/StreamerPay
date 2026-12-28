#include "StreamerPay.h"

#include "StreamerPayDevice.h"
#include "StreamerPayLog.h"
#include "StreamerPaySettings.h"

#include "Async/Async.h"
#include "Containers/Ticker.h"
#include "HAL/PlatformProcess.h"
#include "HAL/PlatformTime.h"
#include "HttpManager.h"
#include "HttpModule.h"
#include "Misc/CoreDelegates.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "StreamerPayCore/Client.h"
#include "StreamerPayCore/Front.h"

/** How often the client looks what is due, in seconds. */
static constexpr float TickSeconds = 0.25F;
/** How long the end of a session may take when the player quits. */
static constexpr double GoodbyeSeconds = 1.5;

/** The one that runs. A game has one of it, also when the editor plays with several players. */
static TWeakObjectPtr<UStreamerPay> Current;

/**
 * What the system says when it ends the game. From one version of Unreal to another this has become a
 * function, and the variable is deprecated there. Whichever there is, is taken.
 */
PRAGMA_DISABLE_DEPRECATION_WARNINGS
template <typename Delegates>
static auto GetTerminateDelegate(int) -> decltype(Delegates::GetApplicationWillTerminateDelegate())
{
	return Delegates::GetApplicationWillTerminateDelegate();
}
template <typename Delegates>
static auto GetTerminateDelegate(long) -> decltype((Delegates::ApplicationWillTerminateDelegate))
{
	return Delegates::ApplicationWillTerminateDelegate;
}
PRAGMA_ENABLE_DEPRECATION_WARNINGS

static std::string ToText(const FString& Source)
{
	return std::string(TCHAR_TO_UTF8(*Source));
}

static StreamerPay::GameConfig ReadConfig()
{
	const UStreamerPaySettings& Settings = *GetDefault<UStreamerPaySettings>();
	const FStreamerPayServer& Server = Settings.GetServer();
	const auto ToKeys = [](const TArray<FStreamerPayPublicKey>& Keys)
	{
		std::vector<StreamerPay::PublicKey> Out;
		for (const FStreamerPayPublicKey& Key : Keys)
		{
			Out.push_back({ToText(Key.Id), ToText(Key.Modulus), ToText(Key.Exponent)});
		}
		return Out;
	};
	StreamerPay::GameConfig Config;
	Config.Api = ToText(Server.ApiAddress);
	Config.Game = ToText(Server.GameId);
	Config.Issuer = ToText(Server.Issuer);
	Config.Version = ToText(Settings.GetVersion());
	Config.Channel = Settings.Channel == EStreamerPayChannel::Playtest ? "playtest"
					 : Settings.Channel == EStreamerPayChannel::Early  ? "early"
																	   : "stable";
#if PLATFORM_WINDOWS
	Config.Platform = "windows";
#elif PLATFORM_MAC
	Config.Platform = "macos";
#else
	Config.Platform = "other";
#endif
	Config.LicenceKeys = ToKeys(Server.LicenceKeys);
	Config.ReleaseKeys = ToKeys(Server.ReleaseKeys);
	return Config;
}

/** The text of the licence agreement that the game team has put into `Content/StreamerPay`, if they have. */
static std::string ReadEula(const std::string& Version)
{
	FString Source;
	const FString Name = FString::Printf(TEXT("Eula-%s.txt"), UTF8_TO_TCHAR(Version.c_str()));
	FFileHelper::LoadFileToString(Source, *(FPaths::ProjectContentDir() / TEXT("StreamerPay") / Name),
		FFileHelper::EHashOptions::None, FILEREAD_Silent);
	return ToText(Source);
}

static StreamerPay::FrontOptions ReadOptions()
{
	const UStreamerPaySettings& Settings = *GetDefault<UStreamerPaySettings>();
	StreamerPay::FrontOptions Options;
	Options.LibraryAddress = ToText(Settings.LibraryAddress);
	Options.EulaText = &ReadEula;
	Options.BadgeKey = ToText(Settings.BadgeKey.GetDisplayName().ToString());
	return Options;
}

/** From the start of the game to its end. */
struct FStreamerPayRun
{
	explicit FStreamerPayRun(const StreamerPay::GameConfig& Config)
		: Device(FPaths::ProjectSavedDir() / TEXT("StreamerPay"),
			  FString::Printf(TEXT("StreamerPay %s"), UTF8_TO_TCHAR(Config.Game.c_str())))
		, Client(Config, Device)
		, Screens(Client, Device, ReadOptions())
	{
		// The mark that this run has begun. If the game dies before it is on the disk, nobody hears of it.
		Device.Flush();
	}

	FStreamerPayDevice Device;
	StreamerPay::GameClient Client;
	StreamerPay::Front Screens;
	FTSTicker::FDelegateHandle Ticker;
	/** Those who wait until the player may play. */
	TArray<FStreamerPayEvent> Waiting;
};

/** Whether this process has a player who could need StreamerPay. */
static bool IsWanted()
{
	return GetDefault<UStreamerPaySettings>()->bEnabled && !IsRunningDedicatedServer() &&
		   !IsRunningCommandlet();
}

bool UStreamerPay::ShouldCreateSubsystem(UObject* Outer) const
{
	return IsWanted() && !Current.IsValid() && Super::ShouldCreateSubsystem(Outer);
}

void UStreamerPay::Initialize(FSubsystemCollectionBase& Collection)
{
	Super::Initialize(Collection);
	Current = this;
	const StreamerPay::GameConfig Config = ReadConfig();
	const std::string Problem = StreamerPay::FindProblem(Config, UE_BUILD_SHIPPING != 0);
	if (!Problem.empty())
	{
		UE_LOG(LogStreamerPay, Error, TEXT("StreamerPay isn't set up in this build. %s"),
			UTF8_TO_TCHAR(Problem.c_str()));
		return;
	}
	Run = MakePimpl<FStreamerPayRun>(Config);
	Run->Ticker = FTSTicker::GetCoreTicker().AddTicker(
		FTickerDelegate::CreateUObject(this, &UStreamerPay::Tick), TickSeconds);
	GetTerminateDelegate<FCoreDelegates>(0).AddUObject(this, &UStreamerPay::OnTerminate);
	UE_LOG(LogStreamerPay, Log, TEXT("StreamerPay runs for %s, version %s."),
		UTF8_TO_TCHAR(Config.Game.c_str()), UTF8_TO_TCHAR(Config.Version.c_str()));
}

void UStreamerPay::Deinitialize()
{
	GetTerminateDelegate<FCoreDelegates>(0).RemoveAll(this);
	End();
	Current.Reset();
	Super::Deinitialize();
}

bool UStreamerPay::Tick(float)
{
	Run->Device.Tick();
	Run->Client.Update();
	Run->Screens.Update();
	LetPlay();
	return true;
}

void UStreamerPay::LetPlay()
{
	if (Run->Waiting.Num() == 0 || !Run->Screens.Start())
	{
		return;
	}
	// The game may do anything in its event, and quit, too. So nothing of ours is touched after it.
	const TArray<FStreamerPayEvent> Ready = MoveTemp(Run->Waiting);
	Run->Waiting.Reset();
	for (const FStreamerPayEvent& Event : Ready)
	{
		Event.ExecuteIfBound();
	}
}

void UStreamerPay::OnTerminate()
{
	if (IsInGameThread())
	{
		End();
		return;
	}
	AsyncTask(ENamedThreads::GameThread,
		[Self = TWeakObjectPtr<UStreamerPay>(this)]
		{
			if (Self.IsValid())
			{
				Self->End();
			}
		});
}

void UStreamerPay::End()
{
	if (!Run)
	{
		return;
	}
	FTSTicker::GetCoreTicker().RemoveTicker(Run->Ticker);
	Run->Client.Quit();
	Run->Device.Flush();
	// The end of the session goes out while the game closes. If it does not get there, it waits on the disk.
	const double Until = FPlatformTime::Seconds() + GoodbyeSeconds;
	while (Run->Client.IsBusy() && Run->Device.HasNetwork() && FPlatformTime::Seconds() < Until)
	{
		FHttpModule::Get().GetHttpManager().Tick(0.01F);
		Run->Client.Deliver();
		FPlatformProcess::Sleep(0.01F);
	}
	Run.Reset();
}

FStreamerPayRun* UStreamerPay::GetRun()
{
	return Current.IsValid() ? Current->Run.Get() : nullptr;
}

void UStreamerPay::WhenMayPlay(FStreamerPayEvent Event)
{
	if (FStreamerPayRun* const Now = GetRun())
	{
		Now->Waiting.Add(Event);
		Current->LetPlay();
	}
	else if (!IsWanted())
	{
		Event.ExecuteIfBound();
	}
}

bool UStreamerPay::MayPlay()
{
	const FStreamerPayRun* const Now = GetRun();
	return Now ? Now->Client.MayPlay() : !IsWanted();
}

void UStreamerPay::SetInMenu(bool bInMenu)
{
	if (FStreamerPayRun* const Now = GetRun())
	{
		Now->Screens.SetInMenu(bInMenu);
	}
}

void UStreamerPay::Chapter(const FString& ChapterId)
{
	FStreamerPayRun* const Now = GetRun();
	if (Now && !Now->Client.Chapter(ToText(ChapterId)))
	{
		UE_LOG(LogStreamerPay, Warning,
			TEXT("\"%s\" is no ID of a chapter. It has up to 64 letters, digits, '.', '_' or '-'."),
			*ChapterId);
	}
}

void UStreamerPay::SetBadgeVisible(bool bVisible)
{
	if (FStreamerPayRun* const Now = GetRun())
	{
		Now->Client.ShowBadge(bVisible);
	}
}

void UStreamerPay::SetReduceMotion(bool bReduce)
{
	if (FStreamerPayRun* const Now = GetRun())
	{
		Now->Client.ReduceFlashing(bReduce);
	}
}

void UStreamerPay::OpenBadgeSettings()
{
	if (FStreamerPayRun* const Now = GetRun())
	{
		Now->Screens.OpenBadgeSettings();
	}
}

bool UStreamerPay::IsCreatorCopy()
{
	const FStreamerPayRun* const Now = GetRun();
	return Now && Now->Client.See().LicenceKind == "creator";
}
