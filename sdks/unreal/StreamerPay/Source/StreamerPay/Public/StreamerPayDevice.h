#pragma once

#include "CoreMinimal.h"
#include "Async/Future.h"
#include "StreamerPayCore/Engine.h"
#include "Templates/UniquePtr.h"

#include <atomic>

class FStreamerPayVault;

/**
 * Unreal, as the core of the SDK sees it: its HTTP, its files, its logs, and the clocks of the system. It
 * decides nothing. A game never needs it; the sample project puts the clocks of the conformance runner
 * in the place of these.
 */
class STREAMERPAY_API FStreamerPayDevice : public StreamerPay::Engine
{
public:
	/** `InFolder` is the folder for the files, and `InService` the name of the entry in the Keychain. */
	FStreamerPayDevice(const FString& InFolder, const FString& InService);
	virtual ~FStreamerPayDevice() override;

	//~ StreamerPay::Engine
	virtual int64_t DeviceTime() const override;
	virtual double Uptime() const override;
	virtual bool HasNetwork() const override;
	virtual std::string DeviceName() const override;
	virtual std::string LastLog(size_t MostBytes) override;
	virtual void OpenUrl(const std::string& Url) override;
	virtual void Send(const StreamerPay::HttpRequest& Request,
		std::function<void(const StreamerPay::HttpAnswer&)> Done) override;
	virtual bool Load(StreamerPay::EStored Name, std::string& Bytes) override;
	virtual bool Exists(StreamerPay::EStored Name) override;
	virtual bool Save(StreamerPay::EStored Name, const std::string& Bytes) override;
	virtual void Forget(StreamerPay::EStored Name) override;
	virtual bool ProtectsLicence() const override;

	/**
	 * Call it in every tick. It writes the queue, which changes every minute, in the background, and looks
	 * now and then if there is a network.
	 */
	void Tick();
	/** Writes what still waits, and gives back when it is on the disk: right after the start, and at the end.
	 */
	void Flush();

private:
	FString GetPath(StreamerPay::EStored Name) const;

	const FString Folder;
	const TUniquePtr<FStreamerPayVault> Vault;
	/** The queue as it is to be, while the disk has an older one. */
	TArray<uint8> Queue;
	bool bQueueWaits = false;
	TFuture<void> Writing;
	/** Set by a task in the background, which can outlive this. */
	const TSharedRef<std::atomic<bool>, ESPMode::ThreadSafe> Network;
	double LookedAt = 0;
};
