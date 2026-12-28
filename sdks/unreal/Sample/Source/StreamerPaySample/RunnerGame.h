#pragma once

#include "StreamerPayCore/Client.h"
#include "StreamerPayCore/Json.h"

#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <vector>

/**
 * What the runner moves: the clocks, the network, and what is in the log. Whoever is the `Engine` of
 * the game under test has these from here, and all the rest from its own surroundings.
 */
struct RunnerWorld
{
	/** The device's clock, in milliseconds since 1970. */
	int64_t Now = 0;
	/** Seconds by a clock that only runs forward. */
	double Uptime = 0;
	bool bNetwork = true;
	std::string LastLog;
	/** The addresses it opened in the browser since the last command. */
	std::vector<std::string> Opened;
};

/**
 * A game without a picture, that the conformance runner plays (`sdks/conformance/src/control.ts`). It
 * picks up its commands at the runner and carries them out, until it is told that the run is over.
 *
 * There is no type of the engine in it. The sample project runs it inside of Unreal, and the check in
 * `sdks/unreal/check` runs the same game from the command line.
 */
class RunnerGame
{
public:
	/** `Runner` is the address that `pnpm conformance run` names. */
	RunnerGame(const std::string& Runner, StreamerPay::Engine& InDevice, RunnerWorld& InWorld);

	/** Does what there is to do now, without waiting for anything. False once the run is over. */
	bool Step();
	/** Whether the runner has said that it is over. If not, it is gone. */
	bool IsFinished() const
	{
		return bFinished;
	}

private:
	enum class EDoing : uint8_t
	{
		Asks,
		Settles,
		Quits,
		Nothing
	};

	void Ask();
	void Hear(const StreamerPay::HttpAnswer& Said);
	void CarryOut(const std::string& Name, const StreamerPay::Json& Command);
	void Launch(const StreamerPay::Json& Command);
	void Answer(const StreamerPay::Screen& Seen);
	void Fail(const std::string& Why);
	void Pass(double Seconds);

	const std::string Desk;
	StreamerPay::Engine& Device;
	RunnerWorld& World;
	std::unique_ptr<StreamerPay::GameClient> Client;
	EDoing Doing = EDoing::Nothing;
	/** What it says when it asks for the next command. */
	StreamerPay::Json Report;
	std::optional<StreamerPay::HttpAnswer> Heard;
	int64_t CommandId = 0;
	/** Of a `wait`: how long it still takes. */
	double Left = 0;
	int Failures = 0;
	bool bFinished = false;
};
