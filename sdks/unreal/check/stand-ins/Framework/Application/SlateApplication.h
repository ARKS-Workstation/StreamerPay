#pragma once

#include "Input/StandIn.h"

class IInputProcessor;
class FSlateApplication
{
public:
	static bool IsInitialized();
	static FSlateApplication& Get();
	bool RegisterInputPreProcessor(
		TSharedPtr<IInputProcessor> InputProcessor, const int32 Index = INDEX_NONE);
	void UnregisterInputPreProcessor(TSharedPtr<IInputProcessor> InputProcessor);
	void ReleaseAllPointerCapture();
	float GetDeltaTime() const;
};
