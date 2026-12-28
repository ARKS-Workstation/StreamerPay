#pragma once

#include "StreamerPayCore/Api.h"

#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

/** What the engine's log is good for: finding it, taking names out of it, and telling crashes apart. */
namespace StreamerPay
{

/**
 * The log of the run before this one, out of the names of the files in the folder of the logs. Unreal
 * gives a log a name with its date when the next run begins, such as
 * `Horror-backup-2027.03.01-18.30.00.log`. Empty if there is none.
 */
STREAMERPAYCORE_API std::string FindLastLog(const std::vector<std::string>& Files, std::string_view Project);

/**
 * A log without what it could tell about a person: these names (the player's and the computer's), the
 * folder of a user, email and IP addresses, licence tokens, and what an address on the net has after its `?`.
 */
STREAMERPAYCORE_API std::string CleanLog(std::string_view Source, const std::vector<std::string>& Names);

/**
 * The same for the same crash on every device: a hash of the line with the error and the top of the
 * stack, without paths, addresses and numbers.
 */
STREAMERPAYCORE_API std::string CrashSignature(std::string_view Log);

}
