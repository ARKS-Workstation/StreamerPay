#include "Store.h"

#include "Crypto.h"

#include <utility>

namespace StreamerPay
{

namespace
{

/** Both files say so. An SDK that does not know a format takes the file for none. */
constexpr int64_t StoredFormat = 1;
/** Far more than a month can fill. */
constexpr size_t MostQueueBytes = 8 * 1024 * 1024;

std::string TextIn(const Json& From, std::string_view Name)
{
	const Json* Found = From.Find(Name);
	return Found && Found->AsText() ? *Found->AsText() : std::string();
}

bool FlagIn(const Json& From, std::string_view Name)
{
	const Json* Found = From.Find(Name);
	return Found && Found->AsFlag().value_or(false);
}

std::optional<int64_t> WholeIn(const Json& From, std::string_view Name)
{
	const Json* Found = From.Find(Name);
	return Found ? Found->AsWhole() : std::nullopt;
}

const std::vector<Json>& ItemsIn(const Json& From, std::string_view Name, const Json& Nothing)
{
	const Json* Found = From.Find(Name);
	return Found ? Found->Items() : Nothing.Items();
}

Json OrNull(const std::string& Value)
{
	return Value.empty() ? Json() : Json::Text(Value);
}

std::optional<Json> ReadFile(const std::string& Bytes, size_t Most)
{
	std::optional<Json> Read = Json::Read(Bytes, Most);
	return Read && WholeIn(*Read, "format") == StoredFormat ? std::move(Read) : std::nullopt;
}

Json WriteSession(const StoredSession& Session)
{
	Json Played = Json::List();
	for (const PlayedInterval& One : Session.Played)
	{
		Played.Add(Json::Number(One.From)).Add(Json::Number(One.To));
	}
	Json Out = Json::Object();
	Out.Set("id", Session.Id);
	Out.Set("version", Session.Version);
	Out.Set("started_at", Json::Number(Session.StartedAt));
	Out.Set("ended_at", Session.EndedAt ? Json::Number(*Session.EndedAt) : Json());
	Out.Set("known", Json::Flag(Session.bKnown));
	Out.Set("played", std::move(Played));
	return Out;
}

std::optional<StoredSession> ReadSession(const Json& From, const Json& Nothing)
{
	StoredSession Session;
	Session.Id = TextIn(From, "id");
	Session.Version = TextIn(From, "version");
	Session.StartedAt = WholeIn(From, "started_at").value_or(0);
	Session.EndedAt = WholeIn(From, "ended_at");
	Session.bKnown = FlagIn(From, "known");
	const std::vector<Json>& Played = ItemsIn(From, "played", Nothing);
	for (size_t At = 0; At + 1 < Played.size(); At += 2)
	{
		const PlayedInterval One = {Played[At].AsWhole().value_or(0), Played[At + 1].AsWhole().value_or(0)};
		if (One.From > 0 && One.To > One.From)
		{
			Session.Played.push_back(One);
		}
	}
	const bool bGood = IsUuid(Session.Id) && IsVersion(Session.Version) && Session.StartedAt > 0;
	return bGood ? std::optional<StoredSession>(std::move(Session)) : std::nullopt;
}

Json WriteLicence(const LicenceFile& File)
{
	Json Out = Json::Object();
	Out.Set("format", Json::Number(StoredFormat));
	Out.Set("install_id", File.InstallId);
	Out.Set("eula", OrNull(File.Eula));
	Out.Set("licence_token", OrNull(File.LicenceToken));
	Out.Set("refresh_token", OrNull(File.RefreshToken));
	Out.Set("copied", Json::Flag(File.bCopied));
	return Out;
}

std::optional<LicenceFile> ReadLicenceFile(const std::string& Bytes)
{
	const std::optional<Json> From = ReadFile(Bytes, Json::MostBytes);
	if (!From || !IsUuid(TextIn(*From, "install_id")))
	{
		return std::nullopt;
	}
	LicenceFile File;
	File.InstallId = TextIn(*From, "install_id");
	File.Eula = TextIn(*From, "eula");
	File.LicenceToken = TextIn(*From, "licence_token");
	File.RefreshToken = TextIn(*From, "refresh_token");
	File.bCopied = FlagIn(*From, "copied");
	return File;
}

}

Json WriteQueue(const Queue& Waiting)
{
	Json Out = Json::Object();
	Out.Set("format", Json::Number(StoredFormat));
	if (Waiting.Run)
	{
		Json Run = Json::Object();
		Run.Set("version", Waiting.Run->Version);
		Run.Set("seen_at", Json::Number(Waiting.Run->SeenAt));
		Out.Set("run", std::move(Run));
	}
	Json Sessions = Json::List();
	for (const StoredSession& Session : Waiting.Sessions)
	{
		Sessions.Add(WriteSession(Session));
	}
	Out.Set("sessions", std::move(Sessions));
	Json Events = Json::List();
	for (const StoredEvent& Event : Waiting.Events)
	{
		Json One = Json::Object();
		One.Set("id", Event.Id);
		One.Set("chapter_id", Event.ChapterId);
		One.Set("occurred_at", Json::Number(Event.OccurredAt));
		Events.Add(std::move(One));
	}
	Out.Set("events", std::move(Events));
	if (Waiting.Crash)
	{
		Json Crash = Json::Object();
		Crash.Set("id", Waiting.Crash->Id);
		Crash.Set("install_id", Waiting.Crash->InstallId);
		Crash.Set("version", Waiting.Crash->Version);
		Crash.Set("occurred_at", Json::Number(Waiting.Crash->OccurredAt));
		Crash.Set("signature_hash", Waiting.Crash->SignatureHash);
		Crash.Set("agreed", Json::Flag(Waiting.Crash->bAgreed));
		Out.Set("crash", std::move(Crash));
	}
	Json Sequences = Json::Object();
	for (const auto& [Channel, Sequence] : Waiting.ManifestSeq)
	{
		Sequences.Set(Channel, Json::Number(Sequence));
	}
	Out.Set("manifest_seq", std::move(Sequences));
	if (Waiting.Badge)
	{
		Out.Set("badge", WriteBadgeSettings(*Waiting.Badge));
	}
	return Out;
}

Queue ReadQueue(const std::string& Bytes)
{
	Queue Out;
	const Json Nothing;
	const std::optional<Json> From = ReadFile(Bytes, MostQueueBytes);
	if (!From)
	{
		return Out;
	}
	if (const Json* Run = From->Find("run"); Run && IsVersion(TextIn(*Run, "version")))
	{
		Out.Run = StoredRun{TextIn(*Run, "version"), WholeIn(*Run, "seen_at").value_or(0)};
	}
	for (const Json& One : ItemsIn(*From, "sessions", Nothing))
	{
		if (std::optional<StoredSession> Session = ReadSession(One, Nothing))
		{
			Out.Sessions.push_back(std::move(*Session));
		}
	}
	for (const Json& One : ItemsIn(*From, "events", Nothing))
	{
		StoredEvent Event = {
			TextIn(One, "id"), TextIn(One, "chapter_id"), WholeIn(One, "occurred_at").value_or(0)};
		if (IsUuid(Event.Id) && IsShortName(Event.ChapterId))
		{
			Out.Events.push_back(std::move(Event));
		}
	}
	if (const Json* Crash = From->Find("crash"))
	{
		StoredCrash One;
		One.Id = TextIn(*Crash, "id");
		One.InstallId = TextIn(*Crash, "install_id");
		One.Version = TextIn(*Crash, "version");
		One.OccurredAt = WholeIn(*Crash, "occurred_at").value_or(0);
		One.SignatureHash = TextIn(*Crash, "signature_hash");
		One.bAgreed = FlagIn(*Crash, "agreed");
		if (IsUuid(One.Id) && IsUuid(One.InstallId) && IsVersion(One.Version) && IsSha256(One.SignatureHash))
		{
			Out.Crash = std::move(One);
		}
	}
	if (const Json* Sequences = From->Find("manifest_seq"); Sequences && Sequences->IsObject())
	{
		for (size_t At = 0; At < Sequences->Items().size(); ++At)
		{
			const std::optional<int64_t> Sequence = Sequences->Items()[At].AsWhole();
			if (Sequence && IsChannel(Sequences->Names()[At]))
			{
				Out.ManifestSeq[Sequences->Names()[At]] = *Sequence;
			}
		}
	}
	if (const Json* Badge = From->Find("badge"))
	{
		Out.Badge = ReadBadgeSettings(*Badge);
	}
	return Out;
}

Store::Store(Engine& InDevice)
	: Device(InDevice)
{
	std::string Bytes;
	if (Device.Load(EStored::Queue, Bytes))
	{
		Waiting = ReadQueue(Bytes);
	}
}

void Store::SaveQueue()
{
	Device.Save(EStored::Queue, WriteQueue(Waiting).Write());
}

LicenceFile Store::ReadLicence()
{
	if (Unsaved)
	{
		return *Unsaved;
	}
	std::string Bytes;
	std::string InstallId;
	std::optional<LicenceFile> Found;
	bool bUnreadable = false;
	const bool bThere = TryLoad(EStored::Licence, Bytes, bUnreadable);
	if (Device.ProtectsLicence())
	{
		Found = bThere ? ReadLicenceFile(Bytes) : std::nullopt;
	}
	else if (TryLoad(EStored::Install, InstallId, bUnreadable) && IsUuid(InstallId))
	{
		const std::optional<std::string> Plain = bThere ? Unseal(InstallId, Bytes) : std::nullopt;
		Found = Plain ? ReadLicenceFile(*Plain) : std::nullopt;
	}
	if (Found)
	{
		LastRead = Found;
		return *Found;
	}
	if (LastRead && bUnreadable)
	{
		return *LastRead;
	}
	// The licence is lost, but this is the same install as before, if it still knows its ID.
	LicenceFile Fresh;
	Fresh.InstallId = IsUuid(InstallId) ? InstallId : RandomUuid();
	bKeepFile = bUnreadable;
	SaveLicence(Fresh);
	return Fresh;
}

bool Store::TryLoad(EStored Name, std::string& Bytes, bool& bUnreadable)
{
	const bool bLoaded = Device.Load(Name, Bytes);
	bUnreadable = bUnreadable || (!bLoaded && Device.Exists(Name));
	return bLoaded;
}

void Store::SaveLicence(const LicenceFile& File)
{
	// Never put an empty licence over one that nobody could read. A new licence may take its place: whoever
	// has moved to another computer has one that will never be readable there.
	if (File.LicenceToken.empty() && bKeepFile)
	{
		Unsaved = File;
		return;
	}
	std::optional<std::string> Bytes = WriteLicence(File).Write();
	bool bSaved = true;
	if (!Device.ProtectsLicence())
	{
		std::string InstallId;
		if (!Device.Load(EStored::Install, InstallId) || InstallId != File.InstallId)
		{
			bSaved = Device.Save(EStored::Install, File.InstallId);
		}
		Bytes = Seal(File.InstallId, *Bytes);
	}
	bSaved = Bytes && bSaved && Device.Save(EStored::Licence, *Bytes);
	Unsaved = bSaved ? std::nullopt : std::optional<LicenceFile>(File);
	LastRead = File;
	bKeepFile = false;
}

}
