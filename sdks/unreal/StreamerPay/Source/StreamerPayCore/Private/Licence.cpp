#include "Licence.h"

#include <algorithm>
#include <utility>

namespace StreamerPay
{

namespace
{

constexpr double RenewAgainSeconds = 3600;
/** From here on, a player without a connection is asked to go online once. */
constexpr Millis NearTheEndMs = 3 * DayMs;
/** The longest wait between two polls when nobody answers them. */
constexpr int64_t LongestPollWait = 60;
constexpr size_t MostDeviceName = 100;

/** After these the licence token is renewed, once. */
bool IsDoubt(const std::string& Code)
{
	return Code == "licence_invalid" || Code == "licence_expired" || Code == "licence_revoked" ||
		   Code == "licence_ended";
}

/** Of a licence that has no next token, these say that it is over. */
bool IsFinal(const std::string& Code)
{
	return Code == "licence_revoked" || Code == "licence_ended" || Code == "refresh_token_reused";
}

}

Licence::Licence(const GameConfig& InConfig, Engine& InDevice, Server& InApi, Store& InFiles,
	std::function<bool()> InIsPlaying)
	: Config(InConfig)
	, Device(InDevice)
	, Api(InApi)
	, Files(InFiles)
	, IsPlaying(std::move(InIsPlaying))
	, Trusted(InConfig.LicenceKeys)
	, Asking(InDevice)
	, Polling(InDevice)
	, Renewing(InDevice)
{
	const LicenceFile File = Files.ReadLicence();
	OwnInstallId = File.InstallId;
	AcceptedEula = File.Eula;
	Token = File.LicenceToken;
	bRenewable = !File.RefreshToken.empty();
	LicenceClaims Found;
	const EVerdict Verdict = Token.empty() ? EVerdict::Malformed : Check(Token, 0, Found);
	if (Verdict == EVerdict::Good)
	{
		OwnClaims = std::move(Found);
	}
}

EVerdict Licence::Check(const std::string& InToken, Millis Now, LicenceClaims& Out) const
{
	return CheckLicenceToken(InToken, {Trusted, Config.Issuer, Config.Game, OwnInstallId, Now}, Out);
}

Millis Licence::LeftMs() const
{
	return OwnClaims ? OwnClaims->ExpiresAt * SecondMs - Device.DeviceTime() : 0;
}

bool Licence::MayPlay() const
{
	return LeftMs() > 0 || (OwnClaims && bServersDown && Device.HasNetwork());
}

bool Licence::AsksToGoOnline() const
{
	return OwnClaims && LeftMs() < NearTheEndMs && !Device.HasNetwork();
}

std::optional<Eula> Licence::NeededEula() const
{
	if (!Current || Current->Codes.EulaVersion == AcceptedEula)
	{
		return std::nullopt;
	}
	return Eula{Current->Codes.EulaVersion, Current->Codes.EulaUrl};
}

std::optional<UserCode> Licence::ShownCode() const
{
	if (!Current || NeededEula())
	{
		return std::nullopt;
	}
	const std::string& Code = Current->Codes.UserCode;
	return UserCode{Code.substr(0, 4) + "-" + Code.substr(4), Current->Codes.VerificationUri};
}

EActivation Licence::Activation() const
{
	if (Current)
	{
		return NeededEula() ? EActivation::ShowsEula : EActivation::ShowsCode;
	}
	if (!Wanted.empty())
	{
		return EActivation::GetsCode;
	}
	// There is a try with the refresh token first: a copy that had ended may be back.
	if (LeftMs() <= 0 && bRenewable)
	{
		return NotNow == EActivation::None ? EActivation::Renews : NotNow;
	}
	return LastEnd;
}

void Licence::Activate()
{
	if (!Current && Wanted.empty())
	{
		Wanted = RandomUuid();
		LastEnd = EActivation::None;
		// After a no, nobody asks again for an hour by themselves. But this is the player.
		Asking.Rest(0);
	}
}

void Licence::AcceptEula()
{
	if (const std::optional<Eula> Shown = NeededEula())
	{
		AcceptedEula = Shown->Version;
		Files.ChangeLicence([this](LicenceFile& File) { File.Eula = AcceptedEula; });
	}
}

void Licence::HurryUp()
{
	Asking.Rest(0);
	Renewing.Rest(0);
}

void Licence::Send(const Operation& Asked, ApiRequest Request, Server::Reader Done)
{
	if (IsHeld())
	{
		Request.Licence = Token;
	}
	Api.Call(Asked, Request,
		[this, Then = std::move(Done)](const Answer& Said)
		{
			if (Said.bOk || !IsDoubt(Said.Code))
			{
				Then(Said);
				return;
			}
			Doubt = Said.Code;
			if (!bRenewable)
			{
				Judge();
			}
			Answer Doubted = Said;
			Doubted.bAgain = bRenewable;
			Then(Doubted);
		});
}

void Licence::Update()
{
	if (bOver && !IsPlaying())
	{
		ForgetToken();
	}
	// A renewal can bring back a licence that had ended. Then nobody has to type a code any more. If that
	// activation was approved in this very moment, its tokens still come, and `HearPoll` takes them.
	if (IsHeld())
	{
		Wanted.clear();
		Current.reset();
		LastEnd = EActivation::None;
	}
	if (Current && Device.Uptime() >= Current->ExpiresAt)
	{
		StartAgain();
	}
	if (!Wanted.empty())
	{
		GetCodes();
	}
	if (Current && !NeededEula())
	{
		Poll();
	}
	// Without a licence token there is one try at each start: a refund can fail, and then it is back.
	const bool bOld = OwnClaims && Device.DeviceTime() - OwnClaims->IssuedAt * SecondMs > DayMs;
	if (bRenewable && (!OwnClaims || bOld || !Doubt.empty()))
	{
		Renew();
	}
}

/**
 * There is no next token, and the server does not take this one. If the copy has ended or the device
 * was removed, it is over. Any other no leaves the player their token until it runs out.
 */
void Licence::Judge()
{
	if (!IsFinal(Doubt) || !OwnClaims)
	{
		return;
	}
	bOver = true;
	OwnEnding = Doubt == "licence_ended"	 ? EEnding::CopyEnded
				: Doubt == "licence_revoked" ? EEnding::DeviceRemoved
											 : EEnding::UsedElsewhere;
	Files.ChangeLicence([](LicenceFile& File) { File.LicenceToken.clear(); });
	if (!IsPlaying())
	{
		ForgetToken();
	}
}

/** The session is over, or there was none. */
void Licence::ForgetToken()
{
	bOver = false;
	Doubt.clear();
	OwnClaims.reset();
	Token.clear();
}

/** The codes no longer work, so the player gets new ones. */
void Licence::StartAgain()
{
	Current.reset();
	Activate();
}

void Licence::GetCodes()
{
	Asking.Attempt(
		[this](const Task::Settle& Settle)
		{
			// Another computer goes on with a copy of this install, so this one becomes a device of its own.
			if (Files.ReadLicence().bCopied)
			{
				OwnInstallId = RandomUuid();
				Files.ChangeLicence(
					[this](LicenceFile& File)
					{
						File.InstallId = OwnInstallId;
						File.bCopied = false;
					});
			}
			const std::string Name = CleanUtf8(Device.DeviceName(), MostDeviceName);
			ApiRequest Request;
			Request.Key = Wanted;
			Request.Body = Json::Object();
			Request.Body.Set("game", Config.Game);
			Request.Body.Set("install_id", OwnInstallId);
			Request.Body.Set("platform", Config.Platform);
			Request.Body.Set("device_name", Name.empty() ? std::string("Computer") : Name);
			Api.Call(Operations::CreateDeviceCode, Request,
				[this, Settle](const Answer& Said)
				{
					const std::optional<DeviceCodes> Codes =
						Said.bOk ? ReadDeviceCodes(Said.Body) : std::nullopt;
					if (Codes)
					{
						Current = std::make_shared<Started>();
						Current->Codes = *Codes;
						Current->Key = RandomUuid();
						Current->ExpiresAt = Device.Uptime() + static_cast<double>(Codes->ExpiresIn);
						Current->Interval = Codes->Interval;
						Polling.Rest(static_cast<double>(Codes->Interval));
					}
					if (Said.bOk || !Said.bAgain)
					{
						Wanted.clear();
						LastEnd = Said.bOk ? EActivation::None : EActivation::Failed;
					}
					Settle(Said);
				});
		});
}

void Licence::Poll()
{
	Polling.Attempt(
		[this](const Task::Settle& Settle)
		{
			const std::shared_ptr<Started> Asked = Current;
			ApiRequest Request;
			Request.Key = Asked->Key;
			Request.Body = Json::Object();
			Request.Body.Set("device_code", Asked->Codes.DeviceCode);
			Request.Body.Set("install_id", OwnInstallId);
			Request.Body.Set("eula_version", Asked->Codes.EulaVersion);
			Api.Call(Operations::ExchangeDeviceCode, Request,
				[this, Settle, Asked](const Answer& Said)
				{
					// The player may have other codes by now. What is said of the old ones is nothing to
					// them.
					const int64_t Wait = Said.bOk || Asked == Current ? HearPoll(*Asked, Said) : 0;
					Settle(DoneWith);
					Polling.Rest(static_cast<double>(std::max(Wait, Asked->Interval)));
				});
		});
}

int64_t Licence::HearPoll(Started& Asked, const Answer& Said)
{
	if (Said.bOk)
	{
		const EVerdict Verdict = Take(Said.Body);
		Current.reset();
		// A new token can have run out only if the device's clock is far ahead.
		LastEnd = Verdict == EVerdict::Good		 ? EActivation::None
				  : Verdict == EVerdict::Expired ? EActivation::WrongDate
												 : EActivation::Failed;
		return 0;
	}
	if (Said.bAgain)
	{
		Asked.Failures = std::min(Asked.Failures + 1, 6);
		return std::max(Said.RetryAfterSeconds, std::min(Asked.Interval << Asked.Failures, LongestPollWait));
	}
	if (Said.Code == "authorization_pending")
	{
		Asked.Failures = 0;
		return 0;
	}
	if (Said.Code == "slow_down")
	{
		Asked.Interval += 5;
		return Said.RetryAfterSeconds;
	}
	if (Said.Code == "expired_token" || Said.Code == "eula_outdated")
	{
		StartAgain();
		return 0;
	}
	Current.reset();
	LastEnd = Said.Code == "access_denied"		 ? EActivation::TurnedDown
			  : Said.Code == "licence_suspended" ? EActivation::OnHold
			  : Said.Code == "licence_ended"	 ? EActivation::CopyEnded
												 : EActivation::Failed;
	return 0;
}

void Licence::Renew()
{
	Renewing.Attempt(
		[this](const Task::Settle& Settle)
		{
			const std::string Stored = Files.ReadLicence().RefreshToken;
			if (Stored.empty())
			{
				bRenewable = false;
				Settle(DoneWith);
				return;
			}
			if (RenewalToken != Stored)
			{
				RenewalToken = Stored;
				RenewalKey = RandomUuid();
			}
			ApiRequest Request;
			Request.Key = RenewalKey;
			Request.Body = Json::Object();
			Request.Body.Set("refresh_token", Stored);
			Request.Body.Set("install_id", OwnInstallId);
			Api.Call(Operations::RefreshLicence, Request,
				[this, Settle](const Answer& Said) { Settle(HearRenewal(Said)); });
		});
}

Outcome Licence::HearRenewal(const Answer& Said)
{
	if (Said.bOk ? Take(Said.Body) != EVerdict::Good : Said.bAgain)
	{
		bServersDown = true;
		return Said.bOk ? NobodyAnswered : static_cast<const Outcome&>(Said);
	}
	bServersDown = false;
	NotNow = EActivation::None;
	// If the device's clock is wrong, even a new token looks old. Once an hour is enough.
	Renewing.Rest(RenewAgainSeconds);
	if (Said.bOk)
	{
		return DoneWith;
	}
	if (Said.Code == "licence_ended")
	{
		// The refresh token stays where it is, for the next start.
		bRenewable = false;
		Doubt = Said.Code;
	}
	else if (Said.Code == "invalid_grant" || Said.Code == "refresh_token_reused")
	{
		bRenewable = false;
		const bool bCopied = Said.Code == "refresh_token_reused";
		if (bCopied)
		{
			Doubt = Said.Code;
		}
		Files.ChangeLicence(
			[bCopied](LicenceFile& File)
			{
				File.RefreshToken.clear();
				File.bCopied = File.bCopied || bCopied;
			});
	}
	else
	{
		Doubt.clear();
		NotNow = Said.Code == "licence_suspended" ? EActivation::OnHold : EActivation::Failed;
	}
	if (!bRenewable)
	{
		Judge();
	}
	return DoneWith;
}

/** Stores what the server gave, if the licence token is good. If not, it keeps none of it. */
EVerdict Licence::Take(const Json& Given)
{
	const std::optional<LicenceTokens> Tokens = ReadLicenceTokens(Given);
	LicenceClaims Fresh;
	const EVerdict Verdict =
		Tokens ? Check(Tokens->LicenceToken, Device.DeviceTime(), Fresh) : EVerdict::Malformed;
	if (Verdict != EVerdict::Good)
	{
		return Verdict;
	}
	Files.ChangeLicence(
		[&Tokens](LicenceFile& File)
		{
			File.LicenceToken = Tokens->LicenceToken;
			File.RefreshToken = Tokens->RefreshToken;
		});
	OwnClaims = std::move(Fresh);
	Token = Tokens->LicenceToken;
	bRenewable = true;
	RenewalToken.clear();
	Doubt.clear();
	bOver = false;
	return Verdict;
}

}
