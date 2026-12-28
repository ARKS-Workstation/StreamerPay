#pragma once

#include "CoreMinimal.h"

class IHttpBase
{
public:
	virtual ~IHttpBase() = default;
	virtual FString GetHeader(const FString& HeaderName) const = 0;
	virtual const TArray<uint8>& GetContent() const = 0;
};
class IHttpResponse : public IHttpBase
{
public:
	virtual int32 GetResponseCode() const = 0;
};
using FHttpResponsePtr = TSharedPtr<IHttpResponse, ESPMode::ThreadSafe>;
