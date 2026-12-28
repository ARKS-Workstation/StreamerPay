#pragma once

#include "StreamerPayCore/Api.h"
#include "StreamerPayCore/Config.h"

#include <string>
#include <string_view>

namespace StreamerPay
{

/** What decides about the licence in a build for players. */
struct BuildSettings
{
	bool bEnabled = true;
	/** All but the platform. */
	GameConfig Config;
};

/**
 * Reads them out of the text of the packaged `DefaultGame.ini`, as Unreal's editor writes it. A build for
 * players goes by nothing else: Unreal's own settings also take what a player has written into a
 * `Game.ini` under `Saved`, and that could switch the SDK off or bring keys of their own. Without its
 * section in the file, the SDK is on, and `FindProblem` finds that everything is missing.
 */
STREAMERPAYCORE_API BuildSettings ReadBuildSettings(std::string_view DefaultGameIni);

}
