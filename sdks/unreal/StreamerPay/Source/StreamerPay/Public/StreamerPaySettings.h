#pragma once

#include "CoreMinimal.h"
#include "Engine/DeveloperSettings.h"
#include "InputCoreTypes.h"

#include "StreamerPaySettings.generated.h"

/** A public key, as the company's list `packages/config/signing-keys.json` has it. */
USTRUCT()
struct STREAMERPAY_API FStreamerPayPublicKey
{
	GENERATED_BODY()

	/** The ID of the key: `kid` in the list. */
	UPROPERTY(EditAnywhere, Config, Category = "Key")
	FString Id;

	/** The modulus: `n` in the list. */
	UPROPERTY(EditAnywhere, Config, Category = "Key")
	FString Modulus;

	/** The exponent: `e` in the list. */
	UPROPERTY(EditAnywhere, Config, Category = "Key")
	FString Exponent = TEXT("AQAB");
};

/** Which server a build belongs to, and whose signatures it trusts. */
USTRUCT()
struct STREAMERPAY_API FStreamerPayServer
{
	GENERATED_BODY()

	/** Where the API is, such as https://api.example.com, without a path. */
	UPROPERTY(EditAnywhere, Config, Category = "Server")
	FString ApiAddress;

	/** The permanent ID of the game, such as `horror`. */
	UPROPERTY(EditAnywhere, Config, Category = "Server")
	FString GameId;

	/** Who issues the licences: `streamerpay` for the live service. */
	UPROPERTY(EditAnywhere, Config, Category = "Server")
	FString Issuer = TEXT("streamerpay");

	/** The current and the next licence key. */
	UPROPERTY(EditAnywhere, Config, Category = "Server", meta = (TitleProperty = "Id"))
	TArray<FStreamerPayPublicKey> LicenceKeys;

	/** The current and the next release key. */
	UPROPERTY(EditAnywhere, Config, Category = "Server", meta = (TitleProperty = "Id"))
	TArray<FStreamerPayPublicKey> ReleaseKeys;
};

/** Which releases a build follows. */
UENUM()
enum class EStreamerPayChannel : uint8
{
	Stable,
	Playtest,
	Early
};

UENUM()
enum class EStreamerPayCorner : uint8
{
	TopLeft,
	TopRight,
	BottomLeft,
	BottomRight
};

/**
 * Project Settings > Game > StreamerPay. They are in `Config/DefaultGame.ini`. A Shipping build reads what
 * decides about the licence from that packaged file alone (`StreamerPayCore/BuildSettings.h`), and only the
 * badge's corner and key and the library's address from here.
 */
UCLASS(Config = Game, DefaultConfig, meta = (DisplayName = "StreamerPay"))
class STREAMERPAY_API UStreamerPaySettings : public UDeveloperSettings
{
	GENERATED_BODY()

public:
	/**
	 * Switch this off in a build that is sold in another store. Then the SDK asks for nothing, sends nothing
	 * and shows nothing, and everybody may play.
	 */
	UPROPERTY(EditAnywhere, Config, Category = "Build")
	bool bEnabled = true;

	/** The channel of this build. */
	UPROPERTY(EditAnywhere, Config, Category = "Build")
	EStreamerPayChannel Channel = EStreamerPayChannel::Stable;

	/**
	 * The version of this build, such as 1.3.0: the same one that goes to `release-cli`. If it is empty, it
	 * is the Project Version from Project Settings > Project > Description.
	 */
	UPROPERTY(EditAnywhere, Config, Category = "Build")
	FString Version;

	/** For Shipping builds. */
	UPROPERTY(EditAnywhere, Config, Category = "Servers")
	FStreamerPayServer Release;

	/** For the editor and every other build. Without an address, these use the server of the release. */
	UPROPERTY(EditAnywhere, Config, Category = "Servers")
	FStreamerPayServer Development;

	/** The library page of the store. The player can go there when a download does not start. */
	UPROPERTY(EditAnywhere, Config, Category = "Servers")
	FString LibraryAddress;

	/** The corner where your HUD is not. A streamer can choose another one. */
	UPROPERTY(EditAnywhere, Config, Category = "Badge")
	EStreamerPayCorner BadgeCorner = EStreamerPayCorner::TopLeft;

	/** The key that hides the badge and shows it again. */
	UPROPERTY(EditAnywhere, Config, Category = "Badge")
	FKey BadgeKey;

	UStreamerPaySettings();

	/** The one that this build belongs to. */
	const FStreamerPayServer& GetServer() const;
	FString GetVersion() const;

	//~ UDeveloperSettings
	virtual FName GetCategoryName() const override;
};
