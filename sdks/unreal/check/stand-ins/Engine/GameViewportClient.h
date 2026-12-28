#pragma once

#include "UObject/StandIn.h"

class SViewport;
class SWidget;
class UGameViewportClient : public UObject
{
public:
	virtual void AddViewportWidgetContent(TSharedRef<SWidget> ViewportContent, const int32 ZOrder = 0);
	virtual void RemoveViewportWidgetContent(TSharedRef<SWidget> ViewportContent);
	TSharedPtr<SViewport> GetGameViewportWidget() const;
};
