#include "StreamerPaySample.h"

#include "SampleRunner.h"

#include "Misc/CommandLine.h"
#include "Misc/FileHelper.h"
#include "Misc/Parse.h"
#include "Misc/Paths.h"
#include "Modules/ModuleManager.h"
#include "StreamerPayCore/Json.h"
#include "StreamerPaySettings.h"

DEFINE_LOG_CATEGORY(LogStreamerPaySample);

/** The current and the next TEST key of one kind, out of the vectors of the conformance suite. */
static TArray<FStreamerPayPublicKey> ReadTestKeys(const StreamerPay::Json& File, const std::string& Purpose)
{
	const auto TextOf = [](const StreamerPay::Json* From)
	{ return From && From->AsText() ? FString(UTF8_TO_TCHAR(From->AsText()->c_str())) : FString(); };
	TArray<FStreamerPayPublicKey> Keys;
	const StreamerPay::Json* const List = File.Find("keys");
	for (const StreamerPay::Json& Key : List ? List->Items() : std::vector<StreamerPay::Json>())
	{
		const StreamerPay::Json* const For = Key.Find("purpose");
		const StreamerPay::Json* const Slot = Key.Find("slot");
		const StreamerPay::Json* const Numbers = Key.Find("jwk");
		if (For && For->AsText() && *For->AsText() == Purpose && Slot && Slot->AsText() &&
			*Slot->AsText() != "unknown" && Numbers)
		{
			FStreamerPayPublicKey One;
			One.Id = TextOf(Key.Find("kid"));
			One.Modulus = TextOf(Numbers->Find("n"));
			One.Exponent = TextOf(Numbers->Find("e"));
			Keys.Add(One);
		}
	}
	return Keys;
}

/**
 * The sample is for tests only. By itself it plays with the mock server (`pnpm conformance mock`), and with
 * `-StreamerPayRunner=http://127.0.0.1:4010` it is the game of `pnpm conformance run`.
 */
class FStreamerPaySampleModule : public FDefaultGameModuleImpl
{
public:
	virtual void StartupModule() override
	{
		UStreamerPaySettings* const Settings = GetMutableDefault<UStreamerPaySettings>();
		FString Address;
		if (FParse::Value(FCommandLine::Get(), TEXT("StreamerPayRunner="), Address))
		{
			// The runner starts and ends its game many times, with clocks of its own. So the SDK's subsystem,
			// which lives as long as the program, stays out of it.
			Settings->bEnabled = false;
			Runner = MakeUnique<FSampleRunner>(Address);
			return;
		}
		FString Source;
		const FString Path = FPaths::ProjectDir() / TEXT("../../conformance/vectors/TEST-keys.json");
		const bool bRead = FFileHelper::LoadFileToString(Source, *Path);
		const std::optional<StreamerPay::Json> File = StreamerPay::Json::Read(TCHAR_TO_UTF8(*Source));
		if (!bRead || !File)
		{
			UE_LOG(LogStreamerPaySample, Error, TEXT("The TEST keys are not there: %s"), *Path);
			return;
		}
		Settings->Development.LicenceKeys = ReadTestKeys(*File, "licence");
		Settings->Development.ReleaseKeys = ReadTestKeys(*File, "release");
	}

	virtual void ShutdownModule() override
	{
		Runner.Reset();
	}

private:
	TUniquePtr<FSampleRunner> Runner;
};

IMPLEMENT_PRIMARY_GAME_MODULE(FStreamerPaySampleModule, StreamerPaySample, "StreamerPaySample");
