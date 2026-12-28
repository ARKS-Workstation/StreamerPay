// The only file of the core that knows Unreal, and all it does is to make a module of the others. The
// macro also gives the module the engine's allocator, which it has to have in common with whoever
// takes a text from it.
#include "Modules/ModuleManager.h"

IMPLEMENT_MODULE(FDefaultModuleImpl, StreamerPayCore);
