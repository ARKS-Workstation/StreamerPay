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
#define IMPLEMENT_MODULE(Class, Name)                                                                        \
	extern "C" void InitializeStandIn_##Name()                                                               \
	{                                                                                                        \
		static_cast<void>(Class());                                                                          \
	}
