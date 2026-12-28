#include "StreamerPayFiles.h"

#include "HAL/FileManager.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"

namespace StreamerPayFiles
{

static FString GetFreshPath(const FString& Path)
{
	return Path + TEXT(".new");
}

bool Write(const FString& Path, const TArray<uint8>& Bytes)
{
	const FString Fresh = GetFreshPath(Path);
	// `Move` removes the old file first. For that moment, only the new one is there.
	return FFileHelper::SaveArrayToFile(Bytes, *Fresh) && IFileManager::Get().Move(*Path, *Fresh, true, true);
}

bool Read(const FString& Path, TArray<uint8>& Bytes)
{
	return FFileHelper::LoadFileToArray(Bytes, *Path, FILEREAD_Silent) ||
		   FFileHelper::LoadFileToArray(Bytes, *GetFreshPath(Path), FILEREAD_Silent);
}

bool Exists(const FString& Path)
{
	return FPaths::FileExists(Path) || FPaths::FileExists(GetFreshPath(Path));
}

void Remove(const FString& Path)
{
	IFileManager::Get().Delete(*Path, false, true, true);
	IFileManager::Get().Delete(*GetFreshPath(Path), false, true, true);
}

}
