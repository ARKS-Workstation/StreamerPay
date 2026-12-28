#pragma once

#include "UObject/StandIn.h"

class APlayerController;
namespace EQuitPreference
{
enum Type
{
	Quit,
	Background
};
}
class UKismetSystemLibrary : public UObject
{
public:
	static void QuitGame(const UObject* WorldContextObject, APlayerController* SpecificPlayer,
		EQuitPreference::Type QuitPreference, bool bIgnorePlatformRestrictions);
};
