#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>
#include <utility>
#include <vector>

namespace StreamerPay
{

/** One request over the net. */
struct HttpRequest
{
	/** `GET`, `POST` or `PUT`. */
	std::string Method;
	std::string Url;
	std::vector<std::pair<std::string, std::string>> Headers;
	/** The bytes to send; empty for none. */
	std::string Body;
	double TimeoutSeconds = 0;
};

/** What came of it. */
struct HttpAnswer
{
	/** 0 if nobody answered. */
	int Status = 0;
	/** These two headers of the answer; empty if it has none. */
	std::string Date;
	std::string RetryAfter;
	std::string Body;
};

/**
 * What the client saves on the device. `Install` is the ID of this install, and is used only where the
 * system protects no `Licence`. `Queue` is what waits to be sent, and `CrashLog` the log of a crash.
 */
enum class EStored : uint8_t
{
	Install,
	Licence,
	Queue,
	CrashLog
};

/**
 * What the client takes from the engine it runs in. All of it is called on the thread that calls the
 * client, and nothing here may wait for the net.
 */
class Engine
{
public:
	Engine() = default;
	Engine(const Engine&) = delete;
	Engine& operator=(const Engine&) = delete;
	virtual ~Engine() = default;

	/** The time by the device's clock, in milliseconds since 1970. It can be wrong, and the player can set
	 * it. */
	virtual int64_t DeviceTime() const = 0;
	/**
	 * Seconds by a clock that only runs forward, whatever the player sets. It goes on while the device
	 * sleeps: otherwise a night would be missing from it.
	 */
	virtual double Uptime() const = 0;
	/** Whether the device has a network. If it has one and nobody answers, our servers are down. */
	virtual bool HasNetwork() const = 0;
	/** The name that the operating system gives this device. */
	virtual std::string DeviceName() const = 0;
	/** The engine's log of the run before this one: its end, and no more than so many bytes. */
	virtual std::string LastLog(size_t MostBytes) = 0;
	/** Opens an address in the player's browser. */
	virtual void OpenUrl(const std::string& Url) = 0;
	/** Sends a request in the background. `Done` is called once, now or later, on this same thread. */
	virtual void Send(const HttpRequest& Request, std::function<void(const HttpAnswer&)> Done) = 0;

	/** What was saved under this name. False if there is nothing, or if it cannot be read. */
	virtual bool Load(EStored Name, std::string& Bytes) = 0;
	/** Whether something is saved under this name, also if `Load` cannot read it now. */
	virtual bool Exists(EStored Name) = 0;
	/** Saves all of it or, if the device dies meanwhile, nothing: what was there before stays. */
	virtual bool Save(EStored Name, const std::string& Bytes) = 0;
	virtual void Forget(EStored Name) = 0;
	/**
	 * Whether `Licence`, which holds secrets, is kept where the operating system protects it. If not,
	 * the client encrypts it before it saves it.
	 */
	virtual bool ProtectsLicence() const = 0;
};

}
