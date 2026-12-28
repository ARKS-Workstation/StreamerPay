#pragma once

#include "UObject/StandIn.h"

class APlayerController;
class UGameViewportClient;
class UWorld : public UObject
{
public:
	UGameViewportClient* GetGameViewport() const;
	APlayerController* GetFirstPlayerController() const;
};
