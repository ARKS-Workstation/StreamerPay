#pragma once

#include "CoreMinimal.h"

/**
 * What the SDK writes into the log of the game. The log may go to our servers after a crash, so it never
 * gets a token, a code, an address with a signature, or the name of anybody.
 */
DECLARE_LOG_CATEGORY_EXTERN(LogStreamerPay, Log, All);
