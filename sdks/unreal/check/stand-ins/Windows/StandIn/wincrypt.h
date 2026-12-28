#pragma once

#include "Windows/AllowWindowsPlatformTypes.h"

struct DATA_BLOB
{
	DWORD cbData;
	BYTE* pbData;
};
