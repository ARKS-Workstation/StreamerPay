#pragma once

#include "CoreMinimal.h"

class IModuleInterface
{
public:
	virtual ~IModuleInterface() = default;
	virtual void StartupModule()
	{
	}
	virtual void ShutdownModule()
	{
	}
};
class FDefaultModuleImpl : public IModuleInterface
{
};
class FDefaultGameModuleImpl : public FDefaultModuleImpl
{
};
#define IMPLEMENT_PRIMARY_GAME_MODULE(Class, Name, Game) IMPLEMENT_MODULE(Class, Name)
#define IMPLEMENT_MODULE(Class, Name)                                                                        \
	extern "C" void InitializeStandIn_##Name()                                                               \
	{                                                                                                        \
		static_cast<void>(Class());                                                                          \
	}
