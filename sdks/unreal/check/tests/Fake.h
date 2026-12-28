#pragma once

#include "StreamerPayCore/Client.h"
#include "StreamerPayCore/Engine.h"
#include "StreamerPayCore/Json.h"

#include <cstdint>
#include <functional>
#include <map>
#include <string>
#include <utility>
#include <vector>

/** A device in memory, for what the scenarios of the conformance suite cannot reach. */
class FakeEngine final : public StreamerPay::Engine
{
public:
	/** A request that nobody has answered yet. */
	struct Pending
	{
		StreamerPay::HttpRequest Request;
		std::function<void(const StreamerPay::HttpAnswer&)> Done;
	};

	/** `2027-03-01T12:00:00Z`, when the TEST vectors are good. */
	int64_t Clock = 1803902400000;
	double Seconds = 1000;
	bool bNetwork = true;
	bool bProtects = true;
	bool bCanSave = true;
	/** Another program holds the files, or the system does not unlock them. */
	bool bCanLoad = true;
	/** So many loads of a file fail, and the ones after them work. */
	std::map<StreamerPay::EStored, int> FailingLoads;
	std::string Name = "Maya's PC";
	std::string Log;
	std::vector<std::string> Opened;
	std::map<StreamerPay::EStored, std::string> Files;
	std::vector<Pending> Waiting;
	/** Every request so far. */
	std::vector<StreamerPay::HttpRequest> Sent;

	int64_t DeviceTime() const override
	{
		return Clock;
	}
	double Uptime() const override
	{
		return Seconds;
	}
	bool HasNetwork() const override
	{
		return bNetwork;
	}
	std::string DeviceName() const override
	{
		return Name;
	}
	std::string LastLog(size_t) override
	{
		return Log;
	}
	void OpenUrl(const std::string& Url) override
	{
		Opened.push_back(Url);
	}
	void Send(const StreamerPay::HttpRequest& Request,
		std::function<void(const StreamerPay::HttpAnswer&)> Done) override
	{
		Sent.push_back(Request);
		Waiting.push_back({Request, std::move(Done)});
	}
	bool Load(StreamerPay::EStored Which, std::string& Bytes) override
	{
		int& Failing = FailingLoads[Which];
		const bool bFails = !bCanLoad || Failing > 0;
		Failing -= Failing > 0 ? 1 : 0;
		const auto Found = bFails ? Files.end() : Files.find(Which);
		Bytes = Found == Files.end() ? "" : Found->second;
		return Found != Files.end();
	}
	bool Exists(StreamerPay::EStored Which) override
	{
		return Files.count(Which) > 0;
	}
	bool Save(StreamerPay::EStored Which, const std::string& Bytes) override
	{
		if (bCanSave)
		{
			Files[Which] = Bytes;
		}
		return bCanSave;
	}
	void Forget(StreamerPay::EStored Which) override
	{
		Files.erase(Which);
	}
	bool ProtectsLicence() const override
	{
		return bProtects;
	}

	void Pass(double Time)
	{
		Seconds += Time;
		Clock += static_cast<int64_t>(Time * 1000);
	}
	/** Whether a request to this path waits for its answer. */
	bool Waits(const std::string& Path) const;
	/** Answers the first one to this path. Every answer has the time of the device, moved by `Ahead`. */
	bool Answer(const std::string& Path, int Status, const std::string& Body);
	/** Nobody answers any of them. */
	void Drop();
	/** The last request to this path, as JSON. */
	StreamerPay::Json Body(const std::string& Path) const;
	size_t Count(const std::string& Path) const;

	/** How far the clock of the server is ahead of this device's, in seconds. */
	int64_t Ahead = 0;
};

/** The server, as far as these tests need it. It signs with the published TEST keys. */
namespace FakeServer
{

/** The settings of a build that trusts the TEST keys. */
StreamerPay::GameConfig Config();
/** The answer to an activation or a renewal. `Now` is the time by the server's clock. */
std::string Tokens(int64_t Now, const std::string& InstallId, const std::string& Kind = "purchase");
/** The ID of the token that it gave last. */
std::string LastTokenId();
std::string Codes(const std::string& EulaVersion = "1.2.0");
/** A signed manifest on `stable`. */
std::string Manifest(int64_t Sequence, const std::string& Version, bool bRequired = false,
	const std::string& Notes = "Chapter 3 is here.");
std::string Error(const std::string& Code);
std::string Badge(bool bSaleFlash = false);

/** Takes a fresh client through its activation, until it may play. */
void Activate(FakeEngine& Device, StreamerPay::GameClient& Client, const std::string& Kind = "purchase");

}
