#include "Http.h"

#include "Crypto.h"

#include <algorithm>

namespace StreamerPay
{

namespace
{

constexpr double RequestSeconds = 10;
constexpr double UploadSeconds = 60;
constexpr double AfterNoSeconds = 3600;
constexpr int64_t SmallStepMs = 15 * SecondMs;

/** Whole seconds. Anything else in that header counts as none. */
int64_t ReadRetryAfter(const std::string& Header)
{
	const std::optional<Json> Seconds = Json::Read(Header);
	return Seconds ? std::clamp<int64_t>(Seconds->AsWhole().value_or(0), 0, DaySeconds) : 0;
}

}

Server::Server(const std::string& InApi, Engine& InDevice)
	: Device(InDevice)
	, Api(InApi.substr(0, InApi.find_last_not_of('/') + 1))
	, Zero(static_cast<double>(InDevice.DeviceTime()) - InDevice.Uptime() * static_cast<double>(SecondMs))
	, Arrived(std::make_shared<std::vector<std::function<void()>>>())
{
}

void Server::Call(const Operation& Asked, const ApiRequest& Request, Reader Done)
{
	HttpRequest Http;
	Http.Method = Asked.Method;
	Http.Url = Api + "/v1/game" + Asked.Path;
	const size_t Gap = Http.Url.find("{}");
	if (Gap != std::string::npos)
	{
		Http.Url.replace(Gap, 2, EncodeForUrl(Request.Param));
	}
	for (size_t At = 0; At < Request.Query.size(); ++At)
	{
		Http.Url +=
			(At == 0 ? "?" : "&") + Request.Query[At].first + "=" + EncodeForUrl(Request.Query[At].second);
	}
	if (!Request.Body.IsNull())
	{
		Http.Headers.emplace_back("Content-Type", "application/json");
		Http.Body = Request.Body.Write();
	}
	if (!Request.Key.empty())
	{
		Http.Headers.emplace_back("Idempotency-Key", Request.Key);
	}
	if (!Request.Licence.empty())
	{
		Http.Headers.emplace_back("Authorization", "Bearer " + Request.Licence);
	}
	Http.TimeoutSeconds = RequestSeconds;
	Send(Http, [this, &Asked, Then = std::move(Done)](const HttpAnswer& Said) { Then(Read(Asked, Said)); });
}

void Server::Upload(const CrashUpload& Where, const std::string& Log, std::function<void(bool)> Done)
{
	HttpRequest Http;
	Http.Method = "PUT";
	Http.Url = Where.Url;
	for (const auto& Header : Where.Headers)
	{
		// The engine sets this one itself, from the body.
		if (Lower(Header.first) != "content-length")
		{
			Http.Headers.push_back(Header);
		}
	}
	Http.Body = Log;
	Http.TimeoutSeconds = UploadSeconds;
	Send(Http,
		[Then = std::move(Done)](const HttpAnswer& Said) { Then(Said.Status >= 200 && Said.Status < 300); });
}

void Server::Send(const HttpRequest& Request, std::function<void(const HttpAnswer&)> Done)
{
	++Running;
	const std::weak_ptr<std::vector<std::function<void()>>> Waiting = Arrived;
	Device.Send(Request,
		[Waiting, Then = std::move(Done)](const HttpAnswer& Said)
		{
			// The game may be gone by now.
			if (const auto List = Waiting.lock())
			{
				List->push_back([Then, Said] { Then(Said); });
			}
		});
}

void Server::Deliver()
{
	const std::vector<std::function<void()>> Now = std::exchange(*Arrived, {});
	for (const std::function<void()>& One : Now)
	{
		--Running;
		One();
	}
}

Answer Server::Read(const Operation& Asked, const HttpAnswer& Said)
{
	Answer Out;
	static_cast<Outcome&>(Out) = NobodyAnswered;
	// Whoever stands between us and the server may answer too, with whatever they like.
	std::optional<Json> Body = Said.Status == 0 ? std::nullopt : Json::Read(Said.Body);
	if (!Body)
	{
		return Out;
	}
	if (Said.Status >= 200 && Said.Status < 300)
	{
		if (Asked.IsOurs(*Body))
		{
			HearTime(Said.Date);
			static_cast<Outcome&>(Out) = DoneWith;
			Out.Body = std::move(*Body);
		}
		return Out;
	}
	const Json* Error = Body->Find("error");
	const Json* Code = Error ? Error->Find("code") : nullptr;
	if (!Code || !Code->AsText() || Code->AsText()->empty())
	{
		return Out;
	}
	HearTime(Said.Date);
	Out.Code = *Code->AsText();
	Out.bAgain = Said.Status >= 500 || Said.Status == 429 || Out.Code == "idempotency_in_progress";
	Out.RetryAfterSeconds = ReadRetryAfter(Said.RetryAfter);
	return Out;
}

void Server::HearTime(const std::string& Date)
{
	const std::optional<Millis> Theirs = FromHttpDate(Date);
	if (!Theirs)
	{
		return;
	}
	const Millis Step = *Theirs - Now();
	// The header has whole seconds, and an answer takes a while. Such small steps are none.
	const bool bWrong = Step >= SmallStepMs || Step <= -SmallStepMs;
	if (bWrong)
	{
		Zero += static_cast<double>(Step);
	}
	if (!OwnAhead)
	{
		OwnAhead = bWrong ? Step : 0;
	}
}

bool Task::IsReady() const
{
	return !bRunning && Device.Uptime() >= NotBefore && Device.HasNetwork();
}

void Task::Attempt(const std::function<void(const Settle&)>& Work)
{
	if (IsReady())
	{
		bRunning = true;
		Work([this](const Outcome& Came) { Finish(Came); });
	}
}

void Task::Finish(const Outcome& Came)
{
	bRunning = false;
	if (Came.bOk || !Came.bAgain)
	{
		Failures = 0;
		if (!Came.bOk)
		{
			Rest(AfterNoSeconds);
		}
		return;
	}
	Failures = std::min(Failures + 1, 9);
	const double Longer = std::min(static_cast<double>(1 << Failures), 300.0) * (0.9 + RandomFraction() / 10);
	Rest(std::max(Longer, static_cast<double>(Came.RetryAfterSeconds)));
}

void Task::Rest(double Seconds)
{
	NotBefore = Device.Uptime() + Seconds;
}

double Task::Wait() const
{
	return std::max(NotBefore - Device.Uptime(), 0.0);
}

}
