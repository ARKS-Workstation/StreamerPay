#pragma once

#include "UObject/StandIn.h"

// Unreal's header tool writes one such file for each header, and with it what its classes are made of.
#undef GENERATED_BODY
#define GENERATED_BODY()                                                                                     \
public:                                                                                                      \
	using Super = UGameInstanceSubsystem;                                                                    \
                                                                                                             \
private:
