#pragma once

#include "CoreMinimal.h"

using FTickerDelegate = TDelegate<bool(float)>;
class FTSTicker
{
public:
	struct FDelegateHandle
	{
	};
	static FTSTicker& GetCoreTicker();
	FDelegateHandle AddTicker(const FTickerDelegate& Delegate, float Delay = 0.0F);
	static void RemoveTicker(FDelegateHandle Handle);
};
