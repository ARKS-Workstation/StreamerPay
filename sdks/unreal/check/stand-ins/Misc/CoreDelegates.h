#pragma once

#include "CoreMinimal.h"

/** The delegate for the end by the system has two forms, and the plugin has to take either
 * (`SP_NEWER_DELEGATES`). */
class FCoreDelegates
{
public:
#ifdef SP_NEWER_DELEGATES
	static TMulticastDelegate<void()>& GetApplicationWillTerminateDelegate();
	UE_DEPRECATED(5.1, "Use GetApplicationWillTerminateDelegate")
	static TMulticastDelegate<void()> ApplicationWillTerminateDelegate;
#else
	static TMulticastDelegate<void()> ApplicationWillTerminateDelegate;
#endif
};
