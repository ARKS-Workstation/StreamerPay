using UnrealBuildTool;

public class StreamerPaySampleEditorTarget : TargetRules
{
	public StreamerPaySampleEditorTarget(TargetInfo Target) : base(Target)
	{
		Type = TargetType.Editor;
		DefaultBuildSettings = BuildSettingsVersion.Latest;
		IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
		ExtraModuleNames.Add("StreamerPaySample");
	}
}
