#pragma once

#include <cstdint>

/** The few functions of Core Foundation that are used, for a check on another system. */
using CFTypeRef = const void*;
using CFAllocatorRef = const struct __CFAllocator*;
using CFStringRef = const struct __CFString*;
using CFDataRef = const struct __CFData*;
using CFBooleanRef = const struct __CFBoolean*;
using CFMutableDictionaryRef = struct __CFDictionary*;
using CFDictionaryRef = const struct __CFDictionary*;
using CFIndex = long;
using UInt8 = unsigned char;
struct CFDictionaryKeyCallBacks
{
};
struct CFDictionaryValueCallBacks
{
};
extern const CFAllocatorRef kCFAllocatorDefault;
extern const CFBooleanRef kCFBooleanTrue;
extern const CFDictionaryKeyCallBacks kCFTypeDictionaryKeyCallBacks;
extern const CFDictionaryValueCallBacks kCFTypeDictionaryValueCallBacks;
constexpr std::uint32_t kCFStringEncodingUTF8 = 0x08000100;
CFStringRef CFStandInString(const char* Source);
#define CFSTR(Source) CFStandInString("" Source "")
extern "C"
{
	void CFRelease(CFTypeRef Object);
	CFMutableDictionaryRef CFDictionaryCreateMutable(CFAllocatorRef Allocator, CFIndex Capacity,
		const CFDictionaryKeyCallBacks* KeyCallBacks, const CFDictionaryValueCallBacks* ValueCallBacks);
	void CFDictionarySetValue(CFMutableDictionaryRef Dictionary, const void* Key, const void* Value);
	CFStringRef CFStringCreateWithCString(
		CFAllocatorRef Allocator, const char* Source, std::uint32_t Encoding);
	CFDataRef CFDataCreate(CFAllocatorRef Allocator, const UInt8* Bytes, CFIndex Length);
	const UInt8* CFDataGetBytePtr(CFDataRef Data);
	CFIndex CFDataGetLength(CFDataRef Data);
}
