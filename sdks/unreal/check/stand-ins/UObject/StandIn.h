#pragma once

#include "CoreMinimal.h"

/** Where every class of the engine comes from. The real one is behind `CoreMinimal.h` and the generated
 * header. */
class UObject
{
public:
	virtual ~UObject() = default;
	virtual class UWorld* GetWorld() const;
};
template <typename Type>
const Type* GetDefault();
template <typename Type>
Type* GetMutableDefault();
template <typename Type>
Type* Cast(UObject* Source);
