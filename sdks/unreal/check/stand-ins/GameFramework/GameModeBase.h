#pragma once

#include "UObject/StandIn.h"

namespace EEndPlayReason
{
enum Type : int
{
	Quit
};
}
class AActor : public UObject
{
protected:
	virtual void BeginPlay();
	virtual void EndPlay(const EEndPlayReason::Type EndPlayReason);
};
class AGameModeBase : public AActor
{
};
