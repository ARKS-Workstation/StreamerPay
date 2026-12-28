#pragma once

#include "UObject/StandIn.h"

class UGameViewportClient;
class UGameInstance : public UObject
{
public:
	UGameViewportClient* GetGameViewportClient() const;
	bool IsDedicatedServerInstance() const;
};
