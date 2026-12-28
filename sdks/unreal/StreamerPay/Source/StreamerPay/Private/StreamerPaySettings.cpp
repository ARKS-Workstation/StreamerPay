#include "StreamerPaySettings.h"

#include "GeneralProjectSettings.h"

UStreamerPaySettings::UStreamerPaySettings()
	: BadgeKey(EKeys::F8)
{
}

const FStreamerPayServer& UStreamerPaySettings::GetServer() const
{
#if UE_BUILD_SHIPPING
	return Release;
#else
	return Development.ApiAddress.IsEmpty() ? Release : Development;
#endif
}

FString UStreamerPaySettings::GetVersion() const
{
	return Version.IsEmpty() ? GetDefault<UGeneralProjectSettings>()->ProjectVersion : Version;
}

FName UStreamerPaySettings::GetCategoryName() const
{
	return FName(TEXT("Game"));
}
