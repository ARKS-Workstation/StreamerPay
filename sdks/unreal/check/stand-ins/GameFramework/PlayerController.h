#pragma once

#include "UObject/StandIn.h"

struct FInputModeDataBase
{
};
struct FInputModeGameAndUI : public FInputModeDataBase
{
};
class APlayerController : public UObject
{
public:
	bool bShowMouseCursor = false;
	void SetInputMode(const FInputModeDataBase& InData);
};
