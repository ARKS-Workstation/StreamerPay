#pragma once

#include <wincrypt.h>

#define CRYPTPROTECT_UI_FORBIDDEN 0x1
extern "C" BOOL CryptProtectData(DATA_BLOB* pDataIn, LPCWSTR szDataDescr, DATA_BLOB* pOptionalEntropy,
	void* pvReserved, void* pPromptStruct, DWORD dwFlags, DATA_BLOB* pDataOut);
extern "C" BOOL CryptUnprotectData(DATA_BLOB* pDataIn, wchar_t** ppszDataDescr, DATA_BLOB* pOptionalEntropy,
	void* pvReserved, void* pPromptStruct, DWORD dwFlags, DATA_BLOB* pDataOut);
