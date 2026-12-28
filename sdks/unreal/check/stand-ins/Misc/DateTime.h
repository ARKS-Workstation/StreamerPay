#pragma once

#include "CoreMinimal.h"

struct FDateTime
{
	FDateTime(int32 Year, int32 Month, int32 Day, int32 Hour = 0, int32 Minute = 0, int32 Second = 0,
		int32 Millisecond = 0);
	static FDateTime UtcNow();
	FTimespan operator-(const FDateTime& Other) const;
};
