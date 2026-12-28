#pragma once

#include "Http.h"
#include "Licence.h"
#include "Store.h"
#include "StreamerPayCore/Config.h"

#include <string>

namespace StreamerPay
{

/** Notices a crash at the next launch, and reports it if the player says yes (plan 8.6). */
class Crashes
{
public:
	Crashes(const GameConfig& InConfig, Engine& InDevice, Server& InApi, Licence& InOwn, Store& InFiles);

	/** The player quits, so this run was no crash. */
	void Quit();
	/** Whether to ask the player for the log. */
	bool Asks() const
	{
		return Files.Waiting.Crash && !Files.Waiting.Crash->bAgreed;
	}
	void Decide(bool bYes);
	void Update();

private:
	void Forget();
	/** A log waits for 30 days, for the answer or for a connection (Privacy Policy 9.3). */
	void ForgetOld();
	void Report(const Task::Settle& Settle);
	void HearReport(const Answer& Said, const std::string& Log, const Task::Settle& Settle);

	const GameConfig& Config;
	Engine& Device;
	Server& Api;
	Licence& Own;
	Store& Files;
	Task Reporting;
};

}
