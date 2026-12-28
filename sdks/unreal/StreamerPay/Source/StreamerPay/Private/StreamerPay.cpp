#include "StreamerPay.h"

#include "StreamerPayDevice.h"
#include "StreamerPayLog.h"
#include "StreamerPaySettings.h"
#include "StreamerPayWindow.h"

#include "Async/Async.h"
#include "Containers/Ticker.h"
#include "Engine/GameInstance.h"
#include "Framework/Application/SlateApplication.h"
#include "HAL/PlatformProcess.h"
#include "HAL/PlatformTime.h"
#include "HttpManager.h"
#include "HttpModule.h"
#include "Kismet/KismetSystemLibrary.h"
#include "Misc/CoreDelegates.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "StreamerPayCore/BuildSettings.h"
#include "StreamerPayCore/Client.h"
#include "StreamerPayCore/Front.h"

/** How often the client looks what is due, in seconds. */
static constexpr float TickSeconds = 0.25F;
/** How long the end of a session may take when the player quits. */
static constexpr double GoodbyeSeconds = 1.5;

/** The one that runs. A game has one of it, also when the editor plays with several players. */
static TWeakObjectPtr<UStreamerPay> Current;
/**
 * What a game has said before that one was there, such as in the Event Init of its game instance. It is
 * taken over as soon as it is.
 */
static TArray<FStreamerPayEvent> EarlyEvents;
static bool bEarlyReduceMotion = false;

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

/**
 * What decides about the licence. In a Shipping build it comes from the packaged `DefaultGame.ini` alone,
 * read as it is: the object with the settings also has what a player writes into a `Game.ini` of their own.
 */
static StreamerPay::BuildSettings LoadSettings()
{
#if UE_BUILD_SHIPPING
	FString Source;
	FFileHelper::LoadFileToString(Source, *(FPaths::ProjectConfigDir() / TEXT("DefaultGame.ini")));
	return StreamerPay::ReadBuildSettings(ToText(Source));
#else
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
	StreamerPay::BuildSettings Out;
	Out.bEnabled = Settings.bEnabled;
	Out.Config.Api = ToText(Server.ApiAddress);
	Out.Config.Game = ToText(Server.GameId);
	Out.Config.Issuer = ToText(Server.Issuer);
	Out.Config.Version = ToText(Settings.GetVersion());
	Out.Config.Channel = Settings.Channel == EStreamerPayChannel::Playtest ? "playtest"
						 : Settings.Channel == EStreamerPayChannel::Early  ? "early"
																		   : "stable";
	Out.Config.LicenceKeys = ToKeys(Server.LicenceKeys);
	Out.Config.ReleaseKeys = ToKeys(Server.ReleaseKeys);
	return Out;
#endif
}

/** Read once in a build for players, and each time in the editor, where they change. */
static StreamerPay::BuildSettings GetSettings()
{
#if UE_BUILD_SHIPPING
	static const StreamerPay::BuildSettings Settings = LoadSettings();
	return Settings;
#else
	return LoadSettings();
#endif
}

static StreamerPay::GameConfig ReadConfig()
{
	StreamerPay::GameConfig Config = GetSettings().Config;
#if PLATFORM_WINDOWS
	Config.Platform = "windows";
#elif PLATFORM_MAC
	Config.Platform = "macos";
#else
	Config.Platform = "other";
#endif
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

static FString ReadCorner()
{
	switch (GetDefault<UStreamerPaySettings>()->BadgeCorner)
	{
	case EStreamerPayCorner::TopRight:
		return TEXT("top_right");
	case EStreamerPayCorner::BottomLeft:
		return TEXT("bottom_left");
	case EStreamerPayCorner::BottomRight:
		return TEXT("bottom_right");
	default:
		return TEXT("top_left");
	}
}

/** The client of a game whose settings are right. */
struct FStreamerPayGame
{
	explicit FStreamerPayGame(const StreamerPay::GameConfig& Config)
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
	/** Those who wait until the player may play. */
	TArray<FStreamerPayEvent> Waiting;
};

/** From the start of the game to its end. */
struct FStreamerPayRun
{
	/** What is wrong with the settings. Empty if there is a `Game`. */
	std::string Problem;
	TUniquePtr<FStreamerPayGame> Game;
	/** There is none in a process that shows nothing. */
	TUniquePtr<FStreamerPayWindow> Window;
	FTSTicker::FDelegateHandle Ticker;
};

/** Whether this process has a player who could need StreamerPay. `STREAMERPAY_OFF` compiles it out. */
static bool IsWanted()
{
#ifdef STREAMERPAY_OFF
	return false;
#else
	return GetSettings().bEnabled && !IsRunningDedicatedServer() && !IsRunningCommandlet();
#endif
}

bool UStreamerPay::ShouldCreateSubsystem(UObject* Outer) const
{
	// In the editor, "Play As Client" also has the instance of a server. It comes first, and has no window.
	const UGameInstance* const Instance = Cast<UGameInstance>(Outer);
	const bool bServer = Instance && Instance->IsDedicatedServerInstance();
	return IsWanted() && !bServer && !Current.IsValid() && Super::ShouldCreateSubsystem(Outer);
}

void UStreamerPay::Initialize(FSubsystemCollectionBase& Collection)
{
	Super::Initialize(Collection);
	Current = this;
	Run = MakePimpl<FStreamerPayRun>();
	const StreamerPay::GameConfig Config = ReadConfig();
	Run->Problem = StreamerPay::FindProblem(Config, UE_BUILD_SHIPPING != 0);
	if (Run->Problem.empty())
	{
		Run->Game = MakeUnique<FStreamerPayGame>(Config);
		UE_LOG(LogStreamerPay, Log, TEXT("StreamerPay runs for %s, version %s."),
			UTF8_TO_TCHAR(Config.Game.c_str()), UTF8_TO_TCHAR(Config.Version.c_str()));
	}
	else
	{
		UE_LOG(LogStreamerPay, Error, TEXT("StreamerPay isn't set up in this build. %s"),
			UTF8_TO_TCHAR(Run->Problem.c_str()));
	}
	if (FSlateApplication::IsInitialized())
	{
		auto OnPress = [this](StreamerPay::EPress Which)
		{
			if (Run->Game ? Run->Game->Screens.Press(Which) : Which == StreamerPay::EPress::QuitGame)
			{
				UKismetSystemLibrary::QuitGame(GetGameInstance(), nullptr, EQuitPreference::Quit, false);
				return;
			}
			Refresh();
		};
		auto OnBadgeKey = [this]
		{
			const bool bOurs = Run->Game && Run->Game->Client.ToggleBadge();
			if (bOurs)
			{
				Refresh();
			}
			return bOurs;
		};
		Run->Window =
			MakeUnique<FStreamerPayWindow>(ReadCorner(), GetDefault<UStreamerPaySettings>()->BadgeKey,
				FStreamerPayOnPress::CreateWeakLambda(this, MoveTemp(OnPress)),
				FStreamerPayOnBadgeKey::CreateWeakLambda(this, MoveTemp(OnBadgeKey)));
	}
	Run->Ticker = FTSTicker::GetCoreTicker().AddTicker(
		FTickerDelegate::CreateUObject(this, &UStreamerPay::Tick), TickSeconds);
	GetTerminateDelegate<FCoreDelegates>(0).AddUObject(this, &UStreamerPay::OnTerminate);
	SetReduceMotion(bEarlyReduceMotion);
	if (Run->Game)
	{
		// The first tick runs them, once the game instance is whole.
		Run->Game->Waiting = MoveTemp(EarlyEvents);
	}
	EarlyEvents.Reset();
}

void UStreamerPay::Deinitialize()
{
	GetTerminateDelegate<FCoreDelegates>(0).RemoveAll(this);
	End();
	Current.Reset();
	EarlyEvents.Reset();
	bEarlyReduceMotion = false;
	Super::Deinitialize();
}

bool UStreamerPay::Tick(float)
{
	if (const TUniquePtr<FStreamerPayGame>& Game = Run->Game)
	{
		Game->Device.Tick();
		Game->Client.Update();
		Game->Screens.Update();
		if (Game->Client.TakeFlash() && Run->Window)
		{
			Run->Window->Flash();
		}
	}
	Refresh();
	return true;
}

void UStreamerPay::Refresh()
{
	FStreamerPayGame* const Game = Run->Game.Get();
	if (Run->Window)
	{
		Run->Window->Show(GetGameInstance()->GetGameViewportClient(),
			Game ? Game->Screens.Look() : StreamerPay::Front::DescribeProblem(Run->Problem),
			Game ? Game->Client.See().Badge : std::nullopt);
	}
	if (!Game || Game->Waiting.Num() == 0 || !Game->Screens.Start())
	{
		return;
	}
	// The game may do anything in its event, and quit, too. So nothing of ours is touched after it.
	const TArray<FStreamerPayEvent> Ready = MoveTemp(Game->Waiting);
	Game->Waiting.Reset();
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
	Run->Window.Reset();
	if (const TUniquePtr<FStreamerPayGame>& Game = Run->Game)
	{
		Game->Client.Quit();
		Game->Device.Flush();
		// The end of the session goes out while the game closes. If it does not get there, it waits on the
		// disk.
		const double Until = FPlatformTime::Seconds() + GoodbyeSeconds;
		while (Game->Client.IsBusy() && Game->Device.HasNetwork() && FPlatformTime::Seconds() < Until)
		{
			FHttpModule::Get().GetHttpManager().Tick(0.01F);
			Game->Client.Deliver();
			FPlatformProcess::Sleep(0.01F);
		}
	}
	Run.Reset();
}

FStreamerPayGame* UStreamerPay::GetGame()
{
	return Current.IsValid() && Current->Run ? Current->Run->Game.Get() : nullptr;
}

void UStreamerPay::WhenMayPlay(FStreamerPayEvent Event)
{
	if (FStreamerPayGame* const Game = GetGame())
	{
		Game->Waiting.Add(Event);
		Current->Refresh();
	}
	else if (!IsWanted())
	{
		Event.ExecuteIfBound();
	}
	else if (!Current.IsValid())
	{
		EarlyEvents.Add(Event);
	}
}

bool UStreamerPay::MayPlay()
{
	const FStreamerPayGame* const Game = GetGame();
	return Game ? Game->Client.MayPlay() : !IsWanted();
}

void UStreamerPay::SetInMenu(bool bInMenu)
{
	if (FStreamerPayGame* const Game = GetGame())
	{
		Game->Screens.SetInMenu(bInMenu);
		Current->Refresh();
	}
}

void UStreamerPay::Chapter(const FString& ChapterId)
{
	FStreamerPayGame* const Game = GetGame();
	if (Game && !Game->Client.Chapter(ToText(ChapterId)))
	{
		UE_LOG(LogStreamerPay, Warning,
			TEXT("\"%s\" is no ID of a chapter. It has up to 64 letters, digits, '.', '_' or '-'."),
			*ChapterId);
	}
}

void UStreamerPay::SetBadgeVisible(bool bVisible)
{
	if (FStreamerPayGame* const Game = GetGame())
	{
		// A cutscene can begin in this very frame.
		Game->Client.ShowBadge(bVisible);
		Current->Refresh();
	}
}

void UStreamerPay::SetReduceMotion(bool bReduce)
{
	if (!Current.IsValid())
	{
		bEarlyReduceMotion = bReduce;
	}
	if (FStreamerPayGame* const Game = GetGame())
	{
		Game->Client.ReduceFlashing(bReduce);
	}
	if (Current.IsValid() && Current->Run && Current->Run->Window)
	{
		Current->Run->Window->SetReduceMotion(bReduce);
	}
}

void UStreamerPay::OpenBadgeSettings()
{
	if (FStreamerPayGame* const Game = GetGame())
	{
		Game->Screens.OpenBadgeSettings();
		Current->Refresh();
	}
}

bool UStreamerPay::IsCreatorCopy()
{
	const FStreamerPayGame* const Game = GetGame();
	return Game && Game->Client.See().LicenceKind == "creator";
}
