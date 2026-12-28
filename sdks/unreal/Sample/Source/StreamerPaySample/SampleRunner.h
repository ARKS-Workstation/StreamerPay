#pragma once

#include "CoreMinimal.h"
#include "Containers/Ticker.h"
#include "RunnerGame.h"
#include "StreamerPayDevice.h"

/**
 * Unreal with the clocks, the network and the log of the conformance runner. The requests, the files and
 * the protected storage are the SDK's own, so they are tested as a game has them.
 */
class FRunnerDevice : public FStreamerPayDevice
{
public:
	explicit FRunnerDevice(RunnerWorld& InWorld);

	virtual int64_t DeviceTime() const override;
	virtual double Uptime() const override;
	virtual bool HasNetwork() const override;
	virtual std::string LastLog(size_t MostBytes) override;
	virtual void OpenUrl(const std::string& Url) override;

private:
	RunnerWorld& World;
};

/** Plays the game that the conformance runner directs, and quits when it says that the run is over. */
class FSampleRunner
{
public:
	/** `Address` is the one that `pnpm conformance run` names. */
	explicit FSampleRunner(const FString& Address);
	~FSampleRunner();

private:
	bool Tick(float Seconds);

	RunnerWorld World;
	FRunnerDevice Device;
	RunnerGame Game;
	FTSTicker::FDelegateHandle Ticker;
};
