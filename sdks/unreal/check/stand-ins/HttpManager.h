#pragma once

#include "CoreMinimal.h"

class FHttpManager
{
public:
	virtual ~FHttpManager() = default;
	virtual bool Tick(float DeltaSeconds);
};
