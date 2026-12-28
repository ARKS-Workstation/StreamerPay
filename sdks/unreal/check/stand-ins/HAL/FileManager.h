#pragma once

#include "CoreMinimal.h"

class FArchive
{
public:
	virtual ~FArchive() = default;
	virtual int64 TotalSize();
	virtual void Seek(int64 Position);
	virtual void Serialize(void* Bytes, int64 Count);
};
enum EFileRead
{
	FILEREAD_None = 0,
	FILEREAD_Silent = 2
};
class IFileManager
{
public:
	static IFileManager& Get();
	virtual ~IFileManager() = default;
	virtual FArchive* CreateFileReader(const TCHAR* Filename, uint32 ReadFlags = 0) = 0;
	virtual bool Delete(
		const TCHAR* Filename, bool RequireExists = false, bool EvenReadOnly = false, bool Quiet = false) = 0;
	virtual bool Move(const TCHAR* Dest, const TCHAR* Src, bool Replace = true, bool EvenIfReadOnly = false,
		bool Attributes = false, bool bDoNotRetryOrError = false) = 0;
	virtual void FindFiles(
		TArray<FString>& FileNames, const TCHAR* Filename, bool Files, bool Directories) = 0;
};
