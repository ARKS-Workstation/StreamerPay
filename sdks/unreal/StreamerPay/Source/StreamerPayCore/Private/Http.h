#pragma once

#include "Contract.h"
#include "StreamerPayCore/Engine.h"

#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace StreamerPay
{

/** What came of something that was done over the net, for a task that may try again. */
struct Outcome
{
	bool bOk = false;
	/**
	 * The server did not get to say yes or no, so the same request may go out again after a while. If
	 * not, only the code says what to do.
	 */
	bool bAgain = false;
	int64_t RetryAfterSeconds = 0;
};

/** For a task that knows by itself when it is due again. */
constexpr Outcome DoneWith = {true, false, 0};
/** What a try that got no answer comes to. */
constexpr Outcome NobodyAnswered = {false, true, 0};

struct Answer : Outcome
{
	/** The contract's code for what went wrong; empty if nobody who speaks the contract has answered. */
	std::string Code;
	Json Body;
};

struct ApiRequest
{
	/** For the `{}` in the path. */
	std::string Param;
	std::vector<std::pair<std::string, std::string>> Query;
	/** Null for none. */
	Json Body;
	/** The `Idempotency-Key`. */
	std::string Key;
	/** The licence token. */
	std::string Licence;
};

/**
 * Our server, as a game knows it: where it is, and what time it is there. What it answers waits here
 * until `Deliver`, so that nothing in the client changes while it is at work on something else.
 */
class Server
{
public:
	using Reader = std::function<void(const Answer&)>;

	Server(const std::string& InApi, Engine& InDevice);

	/** Sends one request, and says later what came of it. */
	void Call(const Operation& Asked, const ApiRequest& Request, Reader Done);
	/** Sends a log to the address that the server gave for it. */
	void Upload(const CrashUpload& Where, const std::string& Log, std::function<void(bool bSent)> Done);

	/** Hands out the answers that have come. */
	void Deliver();
	/** Whether a request is on its way, or its answer waits. */
	bool IsBusy() const
	{
		return Running > 0;
	}

	/**
	 * The time by our clock, or by the device's while we have not answered yet. The player can set that
	 * one, so it is read once, at the start. From there on the uptime counts.
	 */
	Millis Now() const
	{
		return At(Device.Uptime());
	}
	/** What time it was at this uptime. */
	Millis At(double Uptime) const
	{
		return static_cast<Millis>(Zero + Uptime * static_cast<double>(SecondMs));
	}
	/**
	 * How far our clock was ahead of the device's when the game started. Nothing until the server has
	 * answered for the first time in this run.
	 */
	const std::optional<Millis>& Ahead() const
	{
		return OwnAhead;
	}

private:
	void Send(const HttpRequest& Request, std::function<void(const HttpAnswer&)> Done);
	Answer Read(const Operation& Asked, const HttpAnswer& Said);
	void HearTime(const std::string& Date);

	Engine& Device;
	std::string Api;
	/** What the clock showed when the engine's uptime began, in milliseconds. */
	double Zero;
	std::optional<Millis> OwnAhead;
	int Running = 0;
	/** Answers that wait to be handed out. The engine holds on to it only for as long as we live. */
	std::shared_ptr<std::vector<std::function<void()>>> Arrived;
};

/**
 * Something that is done over the net, one try at a time. When a try fails it waits: 2 seconds, then
 * twice as long each time, up to 5 minutes, and never less than `Retry-After`. When the server says
 * no, it does not ask again soon.
 */
class Task
{
public:
	using Settle = std::function<void(const Outcome&)>;

	explicit Task(const Engine& InDevice)
		: Device(InDevice)
	{
	}
	Task(const Task&) = delete;
	Task& operator=(const Task&) = delete;

	/** Whether it can try now: there is a network, no try is on its way, and the last wait is over. */
	bool IsReady() const;
	bool IsRunning() const
	{
		return bRunning;
	}
	/** Does the work, if it can try now. The work has to say once, now or later, what came of it. */
	void Attempt(const std::function<void(const Settle&)>& Work);
	/** No try for so many seconds. */
	void Rest(double Seconds);
	/** How long until the next try. */
	double Wait() const;
	/** Whether nobody has answered the last one. */
	bool HasFailed() const
	{
		return Failures > 0;
	}

private:
	void Finish(const Outcome& Came);

	const Engine& Device;
	bool bRunning = false;
	int Failures = 0;
	double NotBefore = 0;
};

}
