#pragma once

#include "CoreMinimal.h"

class FInputDeviceScope
{
public:
	FName InputDeviceName;
	FString HardwareDeviceIdentifier;
	static const FInputDeviceScope* GetCurrent();
};
