#pragma once

#include "CoreMinimal.h"

class FInternetAddr
{
public:
	virtual ~FInternetAddr() = default;
	virtual FString ToString(bool bAppendPort) const = 0;
};
