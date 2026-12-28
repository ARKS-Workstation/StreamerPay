#pragma once

#include "Http.h"
#include "Licence.h"
#include "Outbox.h"
#include "Store.h"
#include "StreamerPayCore/Config.h"

#include <optional>
#include <string>

namespace StreamerPay
{

/** What waits longer than this is dropped (plan 8.3). */
constexpr Millis KeptMs = 30 * DayMs;

/**
 * Counts play (plan 8.5). Each minute goes to the server as a heartbeat. One that does not get there is
 * written down on the device, and is sent when the server can be reached.
 */
class Playtime
{
public:
	Playtime(const GameConfig& InConfig, Engine& InDevice, Server& InApi, Licence& InOwn, Store& InFiles);

	bool IsPlaying() const
	{
		return !SessionId.empty();
	}
	void Play();
	/** The player stops. What there is to send about it goes out at once, if it can. */
	void Stop();
	void Update();

private:
	StoredSession* Find(const std::string& Id);
	void Start(double Uptime);
	/** The server has told us the time, so what was written down before that moves to where it was. */
	void Correct();
	/** The minute that ended at this uptime, and was a minute long by the same clock. */
	void EndMinute(double End);
	void WriteDown(const std::string& Id, double End);
	/** Play waits for 30 days, with a connection or without one (Privacy Policy 9.3). */
	void ForgetOld();
	/** What was written down, as the server takes it. */
	std::optional<ApiRequest> NextBatch();
	std::optional<ApiRequest> NextEnd();
	/** Whatever the server says about them, they are not sent again. */
	void ForgetSent(const Json& Sent);
	template <typename Rule>
	void Drop(const Rule& Which);

	const GameConfig& Config;
	Engine& Device;
	Server& Api;
	Licence& Own;
	Store& Files;
	Outbox Offline;
	Outbox Ends;
	/** Of the session that is running. */
	std::string SessionId;
	int64_t Sequence = 0;
	/** By the engine's uptime: when the running minute began, and when the game last ran. */
	double MinuteFrom = 0;
	double LastSeen = 0;
};

}
