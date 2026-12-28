#pragma once

#include "Contract.h"
#include "StreamerPayCore/Engine.h"

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace StreamerPay
{

/** Time in which the game ran without a break. */
struct PlayedInterval
{
	Millis From = 0;
	Millis To = 0;
};

/** A session that the server does not know all about yet. */
struct StoredSession
{
	std::string Id;
	std::string Version;
	Millis StartedAt = 0;
	/** Nothing while it runs, and for ever if the game crashed. */
	std::optional<Millis> EndedAt;
	bool bRunning = false;
	/** Whether the server has heard of it. */
	bool bKnown = false;
	/** Time that no heartbeat has counted. */
	std::vector<PlayedInterval> Played;
	/** Of this run, and written down by the device's clock, before we knew how wrong it is. Not saved. */
	bool bGuessed = false;

	/** Whether it has ended, and none of its time waits. */
	bool IsDone() const
	{
		return !bRunning && EndedAt && Played.empty();
	}
};

/** A chapter that a streamer has reached. */
struct StoredEvent
{
	std::string Id;
	std::string ChapterId;
	Millis OccurredAt = 0;
};

/** A crash whose log the player has not refused, and that is not sent yet. */
struct StoredCrash
{
	std::string Id;
	std::string InstallId;
	std::string Version;
	Millis OccurredAt = 0;
	std::string SignatureHash;
	/** Whether the player has said yes. Nothing is sent before that. */
	bool bAgreed = false;
};

/** A run of the game, for as long as it goes on. One that is still there at the next start died. */
struct StoredRun
{
	std::string Version;
	/** When it was last known to run. */
	Millis SeenAt = 0;
};

/** What waits on the device to be sent, and what the game has to remember. */
struct Queue
{
	std::optional<StoredRun> Run;
	std::vector<StoredSession> Sessions;
	std::vector<StoredEvent> Events;
	std::optional<StoredCrash> Crash;
	/** The highest `manifest_seq` accepted so far, for each channel. */
	std::map<std::string, int64_t> ManifestSeq;
	/** The last answer about the badge, for when there is no connection. */
	std::optional<BadgeSettings> Badge;
};

/** What the file `Queue` holds. A file that is not whole, or not ours, is as good as none. */
Json WriteQueue(const Queue& Waiting);
Queue ReadQueue(const std::string& Bytes);

struct LicenceFile
{
	/** Random, and made once for each install: never from anything about the device. */
	std::string InstallId;
	/** The version of the licence agreement that the player has accepted on this install. */
	std::string Eula;
	std::string LicenceToken;
	std::string RefreshToken;
	/** Another computer has a copy of this install, so the next activation takes a new install ID. */
	bool bCopied = false;
};

/** What is on the device: the queue, and the licence. */
class Store
{
public:
	explicit Store(Engine& InDevice);

	/** What waits. Whoever changes it saves it. */
	Queue Waiting;
	void SaveQueue();

	/**
	 * Read anew each time: another window of the game may have renewed the licence. If there is none
	 * that can be read, this is a new install.
	 */
	LicenceFile ReadLicence();
	/** Reads it, changes it, and saves it. */
	template <typename Changer>
	void ChangeLicence(const Changer& Change)
	{
		LicenceFile File = ReadLicence();
		Change(File);
		SaveLicence(File);
	}

private:
	void SaveLicence(const LicenceFile& File);
	/** Also says when there is something that the device does not get at. A second try could already work. */
	bool TryLoad(EStored Name, std::string& Bytes, bool& bUnreadable);

	Engine& Device;
	/** For a device that cannot save: what it would have on its disk. */
	std::optional<LicenceFile> Unsaved;
	/** What was read or saved last, for as long as the file cannot be read. */
	std::optional<LicenceFile> LastRead;
	/** There is a licence that could not be read at the start. Only a new one may take its place. */
	bool bKeepFile = false;
};

}
