using UnrealBuildTool;

public class StreamerPaySample : ModuleRules
{
	public StreamerPaySample(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;

		// A game needs `StreamerPay` only. The core is here for the conformance runner.
		PublicDependencyModuleNames.AddRange(new string[] { "Core", "CoreUObject", "Engine", "InputCore", "StreamerPay" });
		PrivateDependencyModuleNames.AddRange(new string[] { "Slate", "SlateCore", "StreamerPayCore" });
	}
}
