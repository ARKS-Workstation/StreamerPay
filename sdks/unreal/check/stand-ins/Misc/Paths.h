#pragma once

#include "CoreMinimal.h"

class FPaths
{
public:
	static FString ProjectDir();
	static FString ProjectConfigDir();
	static FString ProjectSavedDir();
	static FString ProjectContentDir();
	static FString ProjectLogDir();
	static bool FileExists(const FString& InPath);
};
