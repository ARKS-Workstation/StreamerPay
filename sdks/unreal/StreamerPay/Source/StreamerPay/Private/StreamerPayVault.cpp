#include "StreamerPayVault.h"

#include "StreamerPayFiles.h"

#if PLATFORM_WINDOWS
#include "Windows/WindowsHWrapper.h"
#include "Windows/AllowWindowsPlatformTypes.h"
THIRD_PARTY_INCLUDES_START
#include <wincrypt.h>
#include <dpapi.h>
THIRD_PARTY_INCLUDES_END
#include "Windows/HideWindowsPlatformTypes.h"
#elif PLATFORM_MAC
// Otherwise Apple's headers have a `check` and a `verify` of their own.
#ifndef __ASSERT_MACROS_DEFINE_VERSIONS_WITHOUT_UNDERSCORES
#define __ASSERT_MACROS_DEFINE_VERSIONS_WITHOUT_UNDERSCORES 0
#endif
THIRD_PARTY_INCLUDES_START
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
THIRD_PARTY_INCLUDES_END
#endif

FStreamerPayVault::FStreamerPayVault(const FString& InFolder, const FString& InService)
	: Place(PLATFORM_MAC ? InService : InFolder / TEXT("licence"))
	, bExists(Try())
{
}

#if PLATFORM_WINDOWS

/** Only a program of the same person on the same computer gets these bytes back. */
static bool Protect(const TArray<uint8>& From, bool bBack, TArray<uint8>& To)
{
	DATA_BLOB In;
	In.pbData = const_cast<uint8*>(From.GetData());
	In.cbData = static_cast<uint32>(From.Num());
	DATA_BLOB Out;
	FMemory::Memzero(Out);
	const bool bDone = bBack ? ::CryptUnprotectData(&In, nullptr, nullptr, nullptr, nullptr,
								   CRYPTPROTECT_UI_FORBIDDEN, &Out) != 0
							 : ::CryptProtectData(&In, L"StreamerPay", nullptr, nullptr, nullptr,
								   CRYPTPROTECT_UI_FORBIDDEN, &Out) != 0;
	if (bDone)
	{
		To.Reset();
		To.Append(Out.pbData, static_cast<int32>(Out.cbData));
	}
	if (Out.pbData)
	{
		::LocalFree(Out.pbData);
	}
	return bDone;
}

bool FStreamerPayVault::Try() const
{
	const TArray<uint8> Probe = {1, 2, 3};
	TArray<uint8> Hidden;
	TArray<uint8> Back;
	return Protect(Probe, false, Hidden) && Protect(Hidden, true, Back) && Back == Probe;
}

bool FStreamerPayVault::Load(TArray<uint8>& Bytes) const
{
	TArray<uint8> Hidden;
	return StreamerPayFiles::Read(Place, Hidden) && Hidden.Num() > 0 && Protect(Hidden, true, Bytes);
}

bool FStreamerPayVault::HasLicence() const
{
	return StreamerPayFiles::Exists(Place);
}

bool FStreamerPayVault::Save(const TArray<uint8>& Bytes) const
{
	TArray<uint8> Hidden;
	return Protect(Bytes, false, Hidden) && StreamerPayFiles::Write(Place, Hidden);
}

void FStreamerPayVault::Forget() const
{
	StreamerPayFiles::Remove(Place);
}

#elif PLATFORM_MAC

/** Whatever Core Foundation gives has to be given back. */
template <typename Type>
class TStreamerPayRef
{
public:
	explicit TStreamerPayRef(Type InRef)
		: Ref(InRef)
	{
	}
	TStreamerPayRef(const TStreamerPayRef&) = delete;
	TStreamerPayRef& operator=(const TStreamerPayRef&) = delete;
	~TStreamerPayRef()
	{
		if (Ref)
		{
			CFRelease(Ref);
		}
	}
	Type Get() const
	{
		return Ref;
	}

private:
	Type Ref;
};

/** Names the one entry that is ours. */
static CFMutableDictionaryRef NameEntry(const FString& Service)
{
	CFMutableDictionaryRef Entry = CFDictionaryCreateMutable(
		kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	const TStreamerPayRef<CFStringRef> Name(
		CFStringCreateWithCString(kCFAllocatorDefault, TCHAR_TO_UTF8(*Service), kCFStringEncodingUTF8));
	CFDictionarySetValue(Entry, kSecClass, kSecClassGenericPassword);
	CFDictionarySetValue(Entry, kSecAttrService, Name.Get());
	CFDictionarySetValue(Entry, kSecAttrAccount, CFSTR("licence"));
	return Entry;
}

static OSStatus ReadEntry(const FString& Service, TArray<uint8>& Bytes)
{
	const TStreamerPayRef<CFMutableDictionaryRef> Entry(NameEntry(Service));
	CFDictionarySetValue(Entry.Get(), kSecReturnData, kCFBooleanTrue);
	CFDictionarySetValue(Entry.Get(), kSecMatchLimit, kSecMatchLimitOne);
	CFTypeRef Found = nullptr;
	const OSStatus Status = SecItemCopyMatching(Entry.Get(), &Found);
	const TStreamerPayRef<CFTypeRef> Data(Found);
	Bytes.Reset();
	if (Status == errSecSuccess && Found)
	{
		const CFDataRef Content = static_cast<CFDataRef>(Found);
		Bytes.Append(CFDataGetBytePtr(Content), static_cast<int32>(CFDataGetLength(Content)));
	}
	return Status;
}

bool FStreamerPayVault::Try() const
{
	TArray<uint8> Bytes;
	const OSStatus Status = ReadEntry(Place, Bytes);
	return Status == errSecSuccess || Status == errSecItemNotFound;
}

bool FStreamerPayVault::Load(TArray<uint8>& Bytes) const
{
	return ReadEntry(Place, Bytes) == errSecSuccess;
}

bool FStreamerPayVault::HasLicence() const
{
	TArray<uint8> Bytes;
	return ReadEntry(Place, Bytes) != errSecItemNotFound;
}

bool FStreamerPayVault::Save(const TArray<uint8>& Bytes) const
{
	const TStreamerPayRef<CFDataRef> Content(CFDataCreate(kCFAllocatorDefault, Bytes.GetData(), Bytes.Num()));
	const TStreamerPayRef<CFMutableDictionaryRef> Entry(NameEntry(Place));
	const TStreamerPayRef<CFMutableDictionaryRef> Change(CFDictionaryCreateMutable(
		kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks));
	CFDictionarySetValue(Change.Get(), kSecValueData, Content.Get());
	OSStatus Status = SecItemUpdate(Entry.Get(), Change.Get());
	if (Status == errSecItemNotFound)
	{
		CFDictionarySetValue(Entry.Get(), kSecValueData, Content.Get());
		Status = SecItemAdd(Entry.Get(), nullptr);
	}
	return Status == errSecSuccess;
}

void FStreamerPayVault::Forget() const
{
	const TStreamerPayRef<CFMutableDictionaryRef> Entry(NameEntry(Place));
	SecItemDelete(Entry.Get());
}

#else

bool FStreamerPayVault::Try() const
{
	return false;
}

bool FStreamerPayVault::Load(TArray<uint8>&) const
{
	return false;
}

bool FStreamerPayVault::HasLicence() const
{
	return false;
}

bool FStreamerPayVault::Save(const TArray<uint8>&) const
{
	return false;
}

void FStreamerPayVault::Forget() const
{
}

#endif
