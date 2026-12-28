#include "StreamerPayDevice.h"

#include "StreamerPayFiles.h"
#include "StreamerPayVault.h"

#include "Async/Async.h"
#include "HAL/FileManager.h"
#include "HAL/PlatformProcess.h"
#include "HAL/PlatformTime.h"
#include "HttpModule.h"
#include "IPAddress.h"
#include "Interfaces/IHttpRequest.h"
#include "Interfaces/IHttpResponse.h"
#include "Misc/App.h"
#include "Misc/DateTime.h"
#include "Misc/Paths.h"
#include "SocketSubsystem.h"
#include "StreamerPayCore/Log.h"
#include "StreamerPayCore/Net.h"

#if PLATFORM_MAC || PLATFORM_LINUX
#include <time.h>
#endif

using StreamerPay::EStored;

/** How often it looks if there is a network, in seconds. */
static constexpr double LookEverySeconds = 5;

static std::string ToUtf8(const FString& Source)
{
	const FTCHARToUTF8 Utf8(*Source);
	return std::string(Utf8.Get(), static_cast<size_t>(Utf8.Length()));
}

static TArray<uint8> ToBytes(const std::string& Source)
{
	TArray<uint8> Bytes;
	Bytes.Append(reinterpret_cast<const uint8*>(Source.data()), static_cast<int32>(Source.size()));
	return Bytes;
}

static std::string ToText(const TArray<uint8>& Bytes)
{
	return std::string(reinterpret_cast<const char*>(Bytes.GetData()), static_cast<size_t>(Bytes.Num()));
}

/** Whether a cable, a radio or anything else gives this device an address. */
static bool FindNetwork()
{
	ISocketSubsystem* const Sockets = ISocketSubsystem::Get(PLATFORM_SOCKETSUBSYSTEM);
	TArray<TSharedPtr<FInternetAddr>> Addresses;
	if (!Sockets || !Sockets->GetLocalAdapterAddresses(Addresses))
	{
		// If it cannot be told, there is one: then a request that fails is tried again, and nobody is
		// stopped.
		return true;
	}
	for (const TSharedPtr<FInternetAddr>& Address : Addresses)
	{
		if (Address.IsValid() && StreamerPay::IsNetworkAddress(ToUtf8(Address->ToString(false))))
		{
			return true;
		}
	}
	return false;
}

FStreamerPayDevice::FStreamerPayDevice(const FString& InFolder, const FString& InService)
	: Folder(InFolder)
	, Vault(MakeUnique<FStreamerPayVault>(InFolder, InService))
	, Network(MakeShared<std::atomic<bool>, ESPMode::ThreadSafe>(FindNetwork()))
	, LookedAt(FPlatformTime::Seconds())
{
}

FStreamerPayDevice::~FStreamerPayDevice()
{
	Flush();
}

int64_t FStreamerPayDevice::DeviceTime() const
{
	return (FDateTime::UtcNow() - FDateTime(1970, 1, 1)).GetTicks() / ETimespan::TicksPerMillisecond;
}

double FStreamerPayDevice::Uptime() const
{
	// `FPlatformTime` stands still while a Mac or a Linux computer sleeps, and a whole night would be
	// missing. On Windows it goes on.
#if PLATFORM_MAC
	return static_cast<double>(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)) / 1e9;
#elif PLATFORM_LINUX
	timespec Now;
	clock_gettime(CLOCK_BOOTTIME, &Now);
	return static_cast<double>(Now.tv_sec) + static_cast<double>(Now.tv_nsec) / 1e9;
#else
	return FPlatformTime::Seconds();
#endif
}

bool FStreamerPayDevice::HasNetwork() const
{
	return Network->load();
}

std::string FStreamerPayDevice::DeviceName() const
{
	return ToUtf8(FPlatformProcess::ComputerName());
}

std::string FStreamerPayDevice::LastLog(size_t MostBytes)
{
	TArray<FString> Files;
	IFileManager::Get().FindFiles(Files, *(FPaths::ProjectLogDir() / TEXT("*.log")), true, false);
	std::vector<std::string> Names;
	for (const FString& File : Files)
	{
		Names.push_back(ToUtf8(File));
	}
	const std::string Name = StreamerPay::FindLastLog(Names, ToUtf8(FApp::GetProjectName()));
	if (Name.empty())
	{
		return {};
	}
	const TUniquePtr<FArchive> Reader(IFileManager::Get().CreateFileReader(
		*(FPaths::ProjectLogDir() / UTF8_TO_TCHAR(Name.c_str())), FILEREAD_Silent));
	if (!Reader)
	{
		return {};
	}
	const int64 Count = FMath::Min(Reader->TotalSize(), static_cast<int64>(MostBytes));
	TArray<uint8> Bytes;
	Bytes.SetNumUninitialized(static_cast<int32>(Count));
	Reader->Seek(Reader->TotalSize() - Count);
	Reader->Serialize(Bytes.GetData(), Count);
	const std::string Log = StreamerPay::CleanLog(
		ToText(Bytes), {ToUtf8(FPlatformProcess::UserName(false)), ToUtf8(FPlatformProcess::ComputerName())});
	return Log.size() > MostBytes ? Log.substr(Log.size() - MostBytes) : Log;
}

void FStreamerPayDevice::OpenUrl(const std::string& Url)
{
	FPlatformProcess::LaunchURL(UTF8_TO_TCHAR(Url.c_str()), nullptr, nullptr);
}

void FStreamerPayDevice::Send(
	const StreamerPay::HttpRequest& Request, std::function<void(const StreamerPay::HttpAnswer&)> Done)
{
	const TSharedRef<IHttpRequest, ESPMode::ThreadSafe> Http = FHttpModule::Get().CreateRequest();
	Http->SetVerb(UTF8_TO_TCHAR(Request.Method.c_str()));
	Http->SetURL(UTF8_TO_TCHAR(Request.Url.c_str()));
	// Otherwise the engine says which game and which build of the system this is.
	Http->SetHeader(TEXT("User-Agent"), TEXT("StreamerPay-Unreal/1.0"));
	for (const auto& Header : Request.Headers)
	{
		Http->SetHeader(UTF8_TO_TCHAR(Header.first.c_str()), UTF8_TO_TCHAR(Header.second.c_str()));
	}
	if (!Request.Body.empty())
	{
		Http->SetContent(ToBytes(Request.Body));
	}
	Http->SetTimeout(static_cast<float>(Request.TimeoutSeconds));

	// A request that cannot even start says so by itself in some versions of the engine, and not in others.
	const TSharedRef<bool> bSaid = MakeShared<bool>(false);
	const auto Say = [bSaid, Done](const FHttpResponsePtr& Response)
	{
		if (*bSaid)
		{
			return;
		}
		*bSaid = true;
		StreamerPay::HttpAnswer Answer;
		if (Response.IsValid())
		{
			Answer.Status = Response->GetResponseCode();
			Answer.Date = ToUtf8(Response->GetHeader(TEXT("Date")));
			Answer.RetryAfter = ToUtf8(Response->GetHeader(TEXT("Retry-After")));
			Answer.Body = ToText(Response->GetContent());
		}
		Done(Answer);
	};
	Http->OnProcessRequestComplete().BindLambda(
		[Say](FHttpRequestPtr, FHttpResponsePtr Response, bool bAnswered)
		{ Say(bAnswered ? Response : FHttpResponsePtr()); });
	if (!Http->ProcessRequest())
	{
		Say(FHttpResponsePtr());
	}
}

FString FStreamerPayDevice::GetPath(EStored Name) const
{
	switch (Name)
	{
	case EStored::Install:
		return Folder / TEXT("install");
	case EStored::Licence:
		return Folder / TEXT("licence");
	case EStored::Queue:
		return Folder / TEXT("queue");
	default:
		return Folder / TEXT("crash-log");
	}
}

bool FStreamerPayDevice::ProtectsLicence() const
{
	return Vault->Exists();
}

bool FStreamerPayDevice::Load(EStored Name, std::string& Bytes)
{
	if (Name == EStored::Queue)
	{
		// What is on the disk may still be on its way there.
		Flush();
	}
	TArray<uint8> Content;
	const bool bFound = Name == EStored::Licence && Vault->Exists()
							? Vault->Load(Content)
							: StreamerPayFiles::Read(GetPath(Name), Content);
	Bytes = ToText(Content);
	return bFound;
}

bool FStreamerPayDevice::Exists(EStored Name)
{
	return Name == EStored::Licence && Vault->Exists() ? Vault->HasLicence()
													   : StreamerPayFiles::Exists(GetPath(Name));
}

bool FStreamerPayDevice::Save(EStored Name, const std::string& Bytes)
{
	if (Name == EStored::Queue)
	{
		Queue = ToBytes(Bytes);
		bQueueWaits = true;
		return true;
	}
	if (Name == EStored::Licence && Vault->Exists())
	{
		return Vault->Save(ToBytes(Bytes));
	}
	return StreamerPayFiles::Write(GetPath(Name), ToBytes(Bytes));
}

void FStreamerPayDevice::Forget(EStored Name)
{
	if (Name == EStored::Queue)
	{
		Flush();
	}
	if (Name == EStored::Licence && Vault->Exists())
	{
		Vault->Forget();
	}
	StreamerPayFiles::Remove(GetPath(Name));
}

void FStreamerPayDevice::Tick()
{
	if (bQueueWaits && (!Writing.IsValid() || Writing.IsReady()))
	{
		bQueueWaits = false;
		Writing = Async(EAsyncExecution::ThreadPool,
			[Path = GetPath(EStored::Queue), Bytes = Queue] { StreamerPayFiles::Write(Path, Bytes); });
	}
	const double Now = FPlatformTime::Seconds();
	if (Now - LookedAt >= LookEverySeconds)
	{
		LookedAt = Now;
		AsyncTask(
			ENamedThreads::AnyBackgroundThreadNormalTask, [Found = Network] { Found->store(FindNetwork()); });
	}
}

void FStreamerPayDevice::Flush()
{
	if (Writing.IsValid())
	{
		Writing.Wait();
	}
	if (bQueueWaits)
	{
		bQueueWaits = false;
		StreamerPayFiles::Write(GetPath(EStored::Queue), Queue);
	}
}
