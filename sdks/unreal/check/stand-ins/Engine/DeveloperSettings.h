#pragma once

#include "UObject/StandIn.h"

class UDeveloperSettings : public UObject
{
public:
	virtual FName GetCategoryName() const;
};
