#pragma once

#include "CoreMinimal.h"

struct FPlatformProcess
{
	static const TCHAR* ComputerName();
	static const TCHAR* UserName(bool bOnlyAlphaNumeric = true);
	static void LaunchURL(const TCHAR* URL, const TCHAR* Parms, FString* Error);
	static void Sleep(float Seconds);
};
