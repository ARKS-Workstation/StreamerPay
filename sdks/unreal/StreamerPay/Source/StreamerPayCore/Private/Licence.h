#pragma once

#include "Contract.h"
#include "Crypto.h"
#include "Http.h"
#include "Store.h"
#include "StreamerPayCore/Client.h"
#include "StreamerPayCore/Config.h"
#include "Tokens.h"

#include <functional>
#include <memory>
#include <optional>
#include <string>

namespace StreamerPay
{

/**
 * The licence of this install (plan 8.3): activating it, checking its token, and renewing that in the
 * background. A token that holds is all it takes to play, so no server is asked for that.
 *
 * It ends when the server says so for good: the copy was refunded or withdrawn, or the device was
 * removed. Nobody is stopped in the middle of play for that. The game says it in a menu, forgets the
 * token on the disk, and asks for an activation once the session is over.
 */
class Licence
{
public:
	/** `InIsPlaying` says whether a session is running. */
	Licence(const GameConfig& InConfig, Engine& InDevice, Server& InApi, Store& InFiles,
		std::function<bool()> InIsPlaying);

	const std::string& InstallId() const
	{
		return OwnInstallId;
	}
	/** What the token says. It may have run out. */
	const std::optional<LicenceClaims>& Claims() const
	{
		return OwnClaims;
	}
	bool IsCreator() const
	{
		return OwnClaims && OwnClaims->Kind == "creator";
	}
	/** Whether there is a licence token that holds now, and that the server may still take. */
	bool IsHeld() const
	{
		return LeftMs() > 0 && !bOver;
	}
	/**
	 * One that has run out is enough too, while our servers are down: the player cannot help that
	 * (Buyer Terms 10.7).
	 */
	bool MayPlay() const;
	/** How long the token still holds. Below 0 once it has run out, and 0 without one. */
	Millis LeftMs() const;
	bool AsksToGoOnline() const;
	/** Whether to say, in a menu, that the game will ask for an activation when this session is over. */
	bool IsOver() const
	{
		return bOver;
	}
	EEnding Ending() const
	{
		return OwnEnding;
	}
	/** The licence agreement to accept before the user code is shown. */
	std::optional<Eula> NeededEula() const;
	/** What to type on the activation page, in two groups of four, and where that page is. */
	std::optional<UserCode> ShownCode() const;
	EActivation Activation() const;
	/** Seconds until it asks for a code again, or tries the refresh token again. */
	double Wait() const
	{
		return Activation() == EActivation::Renews ? Renewing.Wait() : Asking.Wait();
	}
	/** Whether nobody has answered the last time that it did. */
	bool HasFailed() const
	{
		return Activation() == EActivation::Renews ? Renewing.HasFailed() : Asking.HasFailed();
	}

	/** The player wants to activate the game. */
	void Activate();
	void AcceptEula();
	/** Does not wait any longer. */
	void HurryUp();

	/**
	 * Sends a request with the licence token, if there is one that holds. When the server does not take
	 * it, the same request may go out again, with the next token.
	 */
	void Send(const Operation& Asked, ApiRequest Request, Server::Reader Done);

	void Update();

private:
	struct Started
	{
		DeviceCodes Codes;
		/** One for every poll: if the answer with the tokens gets lost, the next poll gets it again. */
		std::string Key;
		/** By the engine's uptime. */
		double ExpiresAt = 0;
		int64_t Interval = 0;
		int Failures = 0;
	};

	EVerdict Check(const std::string& InToken, Millis Now, LicenceClaims& Out) const;
	void Judge();
	void ForgetToken();
	void StartAgain();
	void GetCodes();
	void Poll();
	/** Gives how long to wait for the next one, if that is longer than the interval. */
	int64_t HearPoll(Started& Asked, const Answer& Said);
	void Renew();
	Outcome HearRenewal(const Answer& Said);
	EVerdict Take(const Json& Given);

	const GameConfig& Config;
	Engine& Device;
	Server& Api;
	Store& Files;
	const std::function<bool()> IsPlaying;
	const TrustedKeys Trusted;
	Task Asking;
	Task Polling;
	Task Renewing;

	std::string OwnInstallId;
	std::optional<LicenceClaims> OwnClaims;
	std::string Token;
	std::string AcceptedEula;
	/** The key for the next device code, while the player wants one. */
	std::string Wanted;
	std::shared_ptr<Started> Current;
	EActivation LastEnd = EActivation::None;
	/** The refresh token that was sent last, and its key. */
	std::string RenewalToken;
	std::string RenewalKey;
	/** Whether there is a refresh token that nobody has refused. */
	bool bRenewable = false;
	/** The server knows that token, but gives nothing for it now. */
	EActivation NotNow = EActivation::None;
	/** Why the server did not take the licence token, though it holds. */
	std::string Doubt;
	/** The server has said that this licence is over. The session that is running may finish. */
	bool bOver = false;
	EEnding OwnEnding = EEnding::CopyEnded;
	bool bServersDown = false;
};

}
