#pragma once

#include "CoreMinimal.h"

/**
 * Storage that the operating system protects for the person who is signed in: a file that only DPAPI can
 * read on Windows, and an entry of the Keychain on macOS. Another system has none, and then the core
 * encrypts the licence itself.
 */
class FStreamerPayVault
{
public:
	/** `InFolder` is for the file, and `InService` names the entry. */
	FStreamerPayVault(const FString& InFolder, const FString& InService);

	/** Whether this system has such storage, and it works. */
	bool Exists() const
	{
		return bExists;
	}
	bool Load(TArray<uint8>& Bytes) const;
	/** Whether there is a licence in it, also if the system does not give it out now. */
	bool HasLicence() const;
	bool Save(const TArray<uint8>& Bytes) const;
	void Forget() const;

private:
	bool Try() const;

	/** The path of the file, or the name of the entry. */
	const FString Place;
	const bool bExists;
};
