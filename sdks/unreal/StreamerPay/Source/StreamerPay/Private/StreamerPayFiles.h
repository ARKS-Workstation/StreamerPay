#pragma once

#include "CoreMinimal.h"

/** Files that are written whole or not at all. */
namespace StreamerPayFiles
{

/**
 * Writes the new content beside the old one, and then puts it in its place. If the device dies in
 * between, either the old file or the whole new one is there.
 */
bool Write(const FString& Path, const TArray<uint8>& Bytes);
/** False if there is no such file, or if it cannot be read. */
bool Read(const FString& Path, TArray<uint8>& Bytes);
/** Also true for one that cannot be read. */
bool Exists(const FString& Path);
void Remove(const FString& Path);

}
