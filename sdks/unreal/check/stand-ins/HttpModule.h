#pragma once

#include "CoreMinimal.h"

class FHttpManager;
class IHttpRequest;
class FHttpModule
{
public:
	static FHttpModule& Get();
	TSharedRef<IHttpRequest, ESPMode::ThreadSafe> CreateRequest();
	FHttpManager& GetHttpManager();
};
