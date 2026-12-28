#pragma once

#include "CoreMinimal.h"

/** The few types of Windows that are used, for a check on another system. */
using BYTE = unsigned char;
using DWORD = unsigned int;
using BOOL = int;
using LPCWSTR = const wchar_t*;
extern "C" void* LocalFree(void* Memory);
