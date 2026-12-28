#include "SampleRunner.h"

#include "StreamerPaySample.h"

#include "HAL/PlatformMisc.h"
#include "HAL/PlatformTime.h"
#include "Misc/Paths.h"

/** The time of a scenario is not that of a clock. As much of it goes by in a frame as fits into this. */
static constexpr double SecondsPerFrame = 0.02;

FRunnerDevice::FRunnerDevice(RunnerWorld& InWorld)
	: FStreamerPayDevice(FPaths::ProjectSavedDir() / TEXT("StreamerPayRunner"), TEXT("StreamerPay runner"))
	, World(InWorld)
{
}

int64_t FRunnerDevice::DeviceTime() const
{
	return World.Now;
}

double FRunnerDevice::Uptime() const
{
	return World.Uptime;
}

bool FRunnerDevice::HasNetwork() const
{
	return World.bNetwork;
}

std::string FRunnerDevice::LastLog(size_t MostBytes)
{
	const size_t Length = World.LastLog.size();
	return Length > MostBytes ? World.LastLog.substr(Length - MostBytes) : World.LastLog;
}

void FRunnerDevice::OpenUrl(const std::string& Url)
{
	World.Opened.push_back(Url);
}

FSampleRunner::FSampleRunner(const FString& Address)
	: Device(World)
	, Game(TCHAR_TO_UTF8(*Address), Device, World)
{
	UE_LOG(LogStreamerPaySample, Display, TEXT("The game is directed by the conformance runner at %s."),
		*Address);
	Ticker = FTSTicker::GetCoreTicker().AddTicker(FTickerDelegate::CreateRaw(this, &FSampleRunner::Tick));
}

FSampleRunner::~FSampleRunner()
{
	FTSTicker::GetCoreTicker().RemoveTicker(Ticker);
}

bool FSampleRunner::Tick(float)
{
	Device.Tick();
	const double Until = FPlatformTime::Seconds() + SecondsPerFrame;
	bool bGoesOn = Game.Step();
	while (bGoesOn && FPlatformTime::Seconds() < Until)
	{
		bGoesOn = Game.Step();
	}
	if (!bGoesOn)
	{
		UE_LOG(LogStreamerPaySample, Display, TEXT("%s"),
			Game.IsFinished() ? TEXT("The run is over. The runner says how it went.")
							  : TEXT("The runner is gone."));
		FPlatformMisc::RequestExit(false);
	}
	return bGoesOn;
}
