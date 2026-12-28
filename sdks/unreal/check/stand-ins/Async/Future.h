#pragma once

#include "CoreMinimal.h"

template <typename Type>
class TFuture
{
public:
	TFuture() = default;
	TFuture(TFuture&&) = default;
	TFuture& operator=(TFuture&&) = default;
	bool IsValid() const;
	bool IsReady() const;
	void Wait() const;
};
