using UnrealBuildTool;

public class StreamerPaySampleTarget : TargetRules
{
	public StreamerPaySampleTarget(TargetInfo Target) : base(Target)
	{
		Type = TargetType.Game;
		DefaultBuildSettings = BuildSettingsVersion.Latest;
		IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
		ExtraModuleNames.Add("StreamerPaySample");
	}
}
