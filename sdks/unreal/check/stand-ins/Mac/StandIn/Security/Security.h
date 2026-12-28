#pragma once

#include <CoreFoundation/CoreFoundation.h>

using OSStatus = std::int32_t;
constexpr OSStatus errSecSuccess = 0;
constexpr OSStatus errSecItemNotFound = -25300;
extern const CFStringRef kSecClass;
extern const CFStringRef kSecClassGenericPassword;
extern const CFStringRef kSecAttrService;
extern const CFStringRef kSecAttrAccount;
extern const CFStringRef kSecValueData;
extern const CFStringRef kSecReturnData;
extern const CFStringRef kSecMatchLimit;
extern const CFStringRef kSecMatchLimitOne;
extern "C"
{
	OSStatus SecItemCopyMatching(CFDictionaryRef Query, CFTypeRef* Result);
	OSStatus SecItemAdd(CFDictionaryRef Attributes, CFTypeRef* Result);
	OSStatus SecItemUpdate(CFDictionaryRef Query, CFDictionaryRef Change);
	OSStatus SecItemDelete(CFDictionaryRef Query);
}
