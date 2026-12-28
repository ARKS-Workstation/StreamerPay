#pragma once

/**
 * STAND-INS. They are written for this check, from Unreal's public documentation: names and signatures of
 * what the plugin uses, and next to nothing behind them. A plugin that compiles with them has no typing
 * mistake and passes no text where a number belongs. It says nothing about the real engine.
 *
 * Every header has only what the plugin may expect from the real one of that name, so a missing
 * `#include` is found, too.
 */
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <initializer_list>
#include <string>
#include <tuple>
#include <type_traits>
#include <utility>
#include <vector>

#ifndef PLATFORM_WINDOWS
#define PLATFORM_WINDOWS 0
#endif
#ifndef PLATFORM_MAC
#define PLATFORM_MAC 0
#endif
#ifndef PLATFORM_LINUX
#define PLATFORM_LINUX 0
#endif
#ifndef UE_BUILD_SHIPPING
#define UE_BUILD_SHIPPING 0
#endif
#define WITH_EDITOR !UE_BUILD_SHIPPING

// The macros that other code stumbles over.
#define check(Expression) ((void)(Expression))
#define verify(Expression) ((void)(Expression))
#define ensure(Expression) (!!(Expression))
#define PI (3.1415926535897932f)
#define FORCEINLINE inline
#define THIRD_PARTY_INCLUDES_START
#define THIRD_PARTY_INCLUDES_END
#define PRAGMA_DISABLE_DEPRECATION_WARNINGS                                                                  \
	_Pragma("clang diagnostic push") _Pragma("clang diagnostic ignored \"-Wdeprecated-declarations\"")
#define PRAGMA_ENABLE_DEPRECATION_WARNINGS _Pragma("clang diagnostic pop")
#define UE_DEPRECATED(Version, Message) [[deprecated(Message)]]

using uint8 = std::uint8_t;
using int32 = std::int32_t;
using uint32 = std::uint32_t;
using int64 = long long;
using uint64 = unsigned long long;
using ANSICHAR = char;
#if PLATFORM_WINDOWS
using TCHAR = wchar_t;
#define TEXT(Source) L##Source
#else
using TCHAR = char16_t;
#define TEXT(Source) u##Source
#endif
constexpr int32 INDEX_NONE = -1;

// What Unreal's header tool reads, and the compiler does not.
#define UCLASS(...)
#define USTRUCT(...)
#define UENUM(...)
#define UPROPERTY(...)
#define UFUNCTION(...)
#define UPARAM(...)

template <typename Type>
constexpr std::remove_reference_t<Type>&& MoveTemp(Type&& Source)
{
	return static_cast<std::remove_reference_t<Type>&&>(Source);
}

class FTCHARToUTF8
{
public:
	explicit FTCHARToUTF8(const TCHAR* Source);
	const ANSICHAR* Get() const;
	int32 Length() const;
};
class FUTF8ToTCHAR
{
public:
	explicit FUTF8ToTCHAR(const ANSICHAR* Source);
	const TCHAR* Get() const;
	int32 Length() const;
};
#define TCHAR_TO_UTF8(Source) (const ANSICHAR*)FTCHARToUTF8((const TCHAR*)Source).Get()
#define UTF8_TO_TCHAR(Source) (const TCHAR*)FUTF8ToTCHAR((const ANSICHAR*)Source).Get()

/** What `%s` and its like take: a number or a pointer, and never a string object. */
template <typename... Types>
constexpr bool ArePrintable =
	((std::is_arithmetic_v<std::decay_t<Types>> || std::is_enum_v<std::decay_t<Types>> ||
		 std::is_pointer_v<std::decay_t<Types>>) &&
		...);

class FString;
class FName;

template <typename Signature>
class TFunction;
template <typename Result, typename... Types>
class TFunction<Result(Types...)>
{
public:
	template <typename Functor, typename = std::enable_if_t<std::is_invocable_r_v<Result, Functor, Types...>>>
	TFunction(Functor&&)
	{
	}
	Result operator()(Types... Values) const;
};

template <typename Type>
class TArray
{
public:
	TArray() = default;
	TArray(std::initializer_list<Type> Source)
		: Items(Source)
	{
	}
	int32 Num() const
	{
		return static_cast<int32>(Items.size());
	}
	bool IsEmpty() const
	{
		return Items.empty();
	}
	bool IsValidIndex(int32 At) const
	{
		return At >= 0 && At < Num();
	}
	Type* GetData()
	{
		return Items.data();
	}
	const Type* GetData() const
	{
		return Items.data();
	}
	Type& operator[](int32 At)
	{
		return Items[static_cast<size_t>(At)];
	}
	const Type& operator[](int32 At) const
	{
		return Items[static_cast<size_t>(At)];
	}
	int32 Add(const Type& Item)
	{
		Items.push_back(Item);
		return Num() - 1;
	}
	int32 Add(Type&& Item)
	{
		Items.push_back(std::move(Item));
		return Num() - 1;
	}
	void Append(const Type* Source, int32 Count)
	{
		Items.insert(Items.end(), Source, Source + Count);
	}
	void Append(const TArray& Source)
	{
		Append(Source.GetData(), Source.Num());
	}
	void Reset()
	{
		Items.clear();
	}
	void SetNumUninitialized(int32 Count)
	{
		Items.resize(static_cast<size_t>(Count));
	}
	int32 IndexOfByKey(const Type& Item) const
	{
		const auto Found = std::find(Items.begin(), Items.end(), Item);
		return Found == Items.end() ? INDEX_NONE : static_cast<int32>(Found - Items.begin());
	}
	bool operator==(const TArray& Other) const
	{
		return Items == Other.Items;
	}
	auto begin()
	{
		return Items.begin();
	}
	auto end()
	{
		return Items.end();
	}
	auto begin() const
	{
		return Items.begin();
	}
	auto end() const
	{
		return Items.end();
	}

private:
	std::vector<Type> Items;
};

template <typename Type>
class TArrayView
{
public:
	TArrayView(const TArray<std::remove_const_t<Type>>& Source);
};

class FString
{
public:
	FString() = default;
	FString(const TCHAR* Source);
	const TCHAR* operator*() const;
	int32 Len() const;
	bool IsEmpty() const;
	bool operator==(const FString& Other) const;
	bool operator!=(const FString& Other) const;
	FString& operator+=(const TCHAR* Other);
	template <size_t Length, typename... Types>
	static FString Printf(const TCHAR (&)[Length], const Types&...)
	{
		static_assert(
			ArePrintable<Types...>, "A format takes numbers and pointers. Put a * before an FString.");
		return {};
	}
	static FString FromInt(int32 Number);
};
FString operator+(const FString& First, const FString& Second);
FString operator+(const FString& First, const TCHAR* Second);
FString operator/(const FString& First, const FString& Second);
FString operator/(const FString& First, const TCHAR* Second);

enum EName
{
	NAME_None
};
class FName
{
public:
	FName() = default;
	FName(EName Name);
	FName(const TCHAR* Name);
	FString ToString() const;
	bool operator==(const FName& Other) const;
};

class FText
{
public:
	static FText FromString(const FString& Source);
	static const FText& GetEmpty();
	const FString& ToString() const;
	bool IsEmpty() const;
};

enum class ESPMode : uint8
{
	NotThreadSafe,
	ThreadSafe
};
template <typename Type, ESPMode Mode = ESPMode::ThreadSafe>
class TSharedPtr;
template <typename Type, ESPMode Mode = ESPMode::ThreadSafe>
class TSharedRef
{
public:
	template <typename Other, typename = std::enable_if_t<std::is_convertible_v<Other*, Type*>>>
	TSharedRef(const TSharedRef<Other, Mode>& Source);
	Type& Get() const;
	Type& operator*() const;
	Type* operator->() const;

private:
	template <typename Other, ESPMode OtherMode, typename... Types>
	friend TSharedRef<Other, OtherMode> MakeShared(Types&&... Values);
	template <typename, ESPMode>
	friend class TSharedPtr;
	template <typename>
	friend class TSharedFromThis;
	TSharedRef() = default;
};
template <typename Type, ESPMode Mode>
class TSharedPtr
{
public:
	TSharedPtr() = default;
	TSharedPtr(std::nullptr_t);
	template <typename Other, typename = std::enable_if_t<std::is_convertible_v<Other*, Type*>>>
	TSharedPtr(const TSharedPtr<Other, Mode>& Source);
	template <typename Other, typename = std::enable_if_t<std::is_convertible_v<Other*, Type*>>>
	TSharedPtr(const TSharedRef<Other, Mode>& Source);
	bool IsValid() const;
	explicit operator bool() const;
	Type* Get() const;
	Type& operator*() const;
	Type* operator->() const;
	TSharedRef<Type, Mode> ToSharedRef() const&
	{
		return {};
	}
	void Reset();
};
template <typename Type>
class TWeakPtr
{
public:
	TWeakPtr() = default;
	TWeakPtr(const TSharedRef<Type>& Source);
	TWeakPtr(const TSharedPtr<Type>& Source);
	bool IsValid() const;
	TSharedPtr<Type> Pin() const;
};
template <typename Type, ESPMode Mode = ESPMode::ThreadSafe, typename... Types>
TSharedRef<Type, Mode> MakeShared(Types&&... Values)
{
	static_assert(std::is_constructible_v<Type, Types...>, "There is no such constructor.");
	(static_cast<void>(Values), ...);
	return {};
}
template <typename Type>
class TSharedFromThis
{
public:
	TSharedRef<Type> AsShared()
	{
		return {};
	}
};
template <typename To, typename From, ESPMode Mode>
TSharedRef<To, Mode> StaticCastSharedRef(const TSharedRef<From, Mode>& Source);

template <typename Type>
class TWeakObjectPtr
{
public:
	TWeakObjectPtr() = default;
	TWeakObjectPtr(Type* Source);
	TWeakObjectPtr& operator=(Type* Source);
	bool IsValid() const;
	Type* Get() const;
	Type* operator->() const;
	void Reset();
};

struct FMath
{
	template <typename Type>
	static Type Min(Type First, Type Second);
	template <typename Type>
	static Type Max(Type First, Type Second);
	template <typename Type>
	static Type Clamp(Type Value, Type Least, Type Most);
	template <typename Type>
	static Type Abs(Type Value);
	template <typename Type, typename Part>
	static Type Lerp(const Type& From, const Type& To, const Part& Along);
};
struct FMemory
{
	template <typename Type>
	static void Memzero(Type& Out)
	{
		static_assert(!std::is_pointer_v<Type>, "Memzero of a pointer");
		Out = Type();
	}
};

namespace ETimespan
{
inline constexpr int64 TicksPerMillisecond = 10000;
}
struct FTimespan
{
	int64 GetTicks() const;
};

namespace ELogVerbosity
{
enum Type : uint8
{
	Error,
	Warning,
	Display,
	Log,
	Verbose,
	All
};
}
struct FLogCategoryStandIn
{
};
#define DECLARE_LOG_CATEGORY_EXTERN(Name, Default, Compiled)                                                 \
	extern struct FLogCategory##Name : FLogCategoryStandIn                                                   \
	{                                                                                                        \
	} Name
#define DEFINE_LOG_CATEGORY(Name) FLogCategory##Name Name
template <size_t Length, typename... Types>
void LogStandIn(const FLogCategoryStandIn&, ELogVerbosity::Type, const TCHAR (&)[Length], const Types&...)
{
	static_assert(
		ArePrintable<Types...>, "A log line takes numbers and pointers. Put a * before an FString.");
}
#define UE_LOG(Category, Verbosity, ...) LogStandIn(Category, ELogVerbosity::Verbosity, __VA_ARGS__)

struct FColor
{
	FColor() = default;
	FColor(uint8 InR, uint8 InG, uint8 InB, uint8 InA = 255);
};
struct FLinearColor
{
	float R = 0;
	float G = 0;
	float B = 0;
	float A = 0;
	FLinearColor() = default;
	constexpr FLinearColor(float InR, float InG, float InB, float InA = 1.0F);
	static FLinearColor FromSRGBColor(const FColor& Color);
	FLinearColor operator+(const FLinearColor& Other) const;
	FLinearColor operator-(const FLinearColor& Other) const;
	FLinearColor operator*(float Scalar) const;
	static const FLinearColor White;
	static const FLinearColor Transparent;
};
struct FVector2D
{
	double X = 0;
	double Y = 0;
	FVector2D() = default;
	FVector2D(double InX, double InY);
	bool IsNearlyZero() const;
};
struct FVector2f
{
	float X = 0;
	float Y = 0;
	bool IsNearlyZero() const;
};

template <typename Type>
class TOptional
{
public:
	TOptional() = default;
	TOptional(const Type& Source);
};

class UObject;
class UClass;

/** As much of a delegate as is needed to see that what is bound to it fits. */
struct FDelegateHandle
{
	void Reset();
	bool IsValid() const;
};
template <typename Signature>
class TDelegate;
template <typename Result, typename... Types>
class TDelegate<Result(Types...)>
{
public:
	template <typename Functor, typename... Bound>
	static TDelegate CreateLambda(Functor&&, Bound...)
	{
		static_assert(
			std::is_invocable_r_v<Result, Functor, Types..., Bound...>, "This does not fit the delegate.");
		return {};
	}
	template <typename Type, typename Method, typename... Bound>
	static TDelegate CreateUObject(Type*, Method, Bound...)
	{
		static_assert(std::is_invocable_r_v<Result, Method, Type*, Types..., Bound...>,
			"This does not fit the delegate.");
		return {};
	}
	template <typename Functor, typename... Bound>
	static TDelegate CreateWeakLambda(const UObject*, Functor&&, Bound...)
	{
		static_assert(
			std::is_invocable_r_v<Result, Functor, Types..., Bound...>, "This does not fit the delegate.");
		return {};
	}
	template <typename Type, typename Method, typename... Bound>
	static TDelegate CreateSP(Type*, Method, Bound...)
	{
		static_assert(std::is_invocable_r_v<Result, Method, Type*, Types..., Bound...>,
			"This does not fit the delegate.");
		return {};
	}
	template <typename Type, typename Method, typename... Bound>
	static TDelegate CreateRaw(Type*, Method, Bound...)
	{
		static_assert(std::is_invocable_r_v<Result, Method, Type*, Types..., Bound...>,
			"This does not fit the delegate.");
		return {};
	}
	template <typename Functor>
	void BindLambda(Functor&& Source)
	{
		CreateLambda(std::forward<Functor>(Source));
	}
	bool IsBound() const;
	Result Execute(Types... Values) const;
	bool ExecuteIfBound(Types... Values) const;
};
template <typename Signature>
class TMulticastDelegate;
template <typename... Types>
class TMulticastDelegate<void(Types...)>
{
public:
	template <typename Type, typename Method>
	FDelegateHandle AddUObject(Type* Object, Method Function)
	{
		TDelegate<void(Types...)>::CreateUObject(Object, Function);
		return {};
	}
	bool Remove(FDelegateHandle Handle);
	int32 RemoveAll(const void* Object);
};
using FSimpleDelegate = TDelegate<void()>;
using FSimpleMulticastDelegate = TMulticastDelegate<void()>;
#define DECLARE_DELEGATE(Name) using Name = TDelegate<void()>
#define DECLARE_DELEGATE_OneParam(Name, First) using Name = TDelegate<void(First)>
#define DECLARE_DELEGATE_RetVal(Result, Name) using Name = TDelegate<Result()>
#define DECLARE_DYNAMIC_DELEGATE(Name)                                                                       \
	class Name                                                                                               \
	{                                                                                                        \
	public:                                                                                                  \
		bool IsBound() const;                                                                                \
		bool ExecuteIfBound() const;                                                                         \
		void Execute() const;                                                                                \
		bool operator==(const Name&) const;                                                                  \
		template <typename Type, typename Method>                                                            \
		void BindDynamic(Type*, Method)                                                                      \
		{                                                                                                    \
			static_assert(std::is_invocable_v<Method, Type*>, "This does not fit the event.");               \
		}                                                                                                    \
	}

bool IsInGameThread();
bool IsRunningCommandlet();
bool IsRunningDedicatedServer();
