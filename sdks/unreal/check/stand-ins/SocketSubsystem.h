#pragma once

#include "CoreMinimal.h"

#define PLATFORM_SOCKETSUBSYSTEM FName(TEXT("STANDIN"))

class FInternetAddr;
class ISocketSubsystem
{
public:
	static ISocketSubsystem* Get(const FName& SubsystemName = NAME_None);
	virtual ~ISocketSubsystem() = default;
	virtual bool GetLocalAdapterAddresses(TArray<TSharedPtr<FInternetAddr>>& OutAddresses) = 0;
};
