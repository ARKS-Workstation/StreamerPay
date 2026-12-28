# Compiles and tests what can be tested of the SDK without Unreal. `check.sh` runs it.
cmake_minimum_required(VERSION 3.22)
project(StreamerPayUnrealCheck CXX)

option(SANITIZE "Find mistakes with memory and undefined behaviour" OFF)

set(PLUGIN ${CMAKE_CURRENT_SOURCE_DIR}/../StreamerPay/Source)
set(SAMPLE ${CMAKE_CURRENT_SOURCE_DIR}/../Sample/Source/StreamerPaySample)
get_filename_component(REPOSITORY ${CMAKE_CURRENT_SOURCE_DIR}/../../.. ABSOLUTE)

set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
find_package(OpenSSL 3 REQUIRED)
find_package(CURL 7.84 REQUIRED)

if(SANITIZE)
  add_compile_options(-fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer)
  add_link_options(-fsanitize=address,undefined)
endif()

# As strict as Unreal's own compilers are, on any of them, and stricter where that costs nothing.
set(STRICT -Wall -Wextra -Werror -Wshadow-all -Wconversion -Wsign-conversion -Wold-style-cast
    -Wnon-virtual-dtor -Woverloaded-virtual -Wmissing-prototypes -Wundef -Wunused -Wcast-qual
    -Wimplicit-fallthrough -Wunreachable-code -Wextra-semi -Wrange-loop-analysis)
# The limits that Unreal sets for its modules. Nothing in the core may run before `main`.
set(LIMITS -fno-exceptions -fno-rtti -Wglobal-constructors -Wexit-time-destructors)

file(GLOB CORE_FILES CONFIGURE_DEPENDS ${PLUGIN}/StreamerPayCore/Private/*.cpp)
list(FILTER CORE_FILES EXCLUDE REGEX "StreamerPayCoreModule\\.cpp$")

# The game's engine compiles it as C++20, and older projects as C++17.
foreach(STANDARD 17 20)
  add_library(core${STANDARD} STATIC ${CORE_FILES})
  set_target_properties(core${STANDARD} PROPERTIES CXX_STANDARD ${STANDARD})
  target_include_directories(core${STANDARD} PUBLIC ${PLUGIN}/StreamerPayCore/Public)
  target_include_directories(core${STANDARD} PRIVATE ${PLUGIN}/StreamerPayCore/Private)
  target_compile_options(core${STANDARD} PRIVATE ${STRICT} ${LIMITS})
  target_link_libraries(core${STANDARD} PUBLIC OpenSSL::Crypto)
endforeach()

# All of it as one file, as Unreal likes to compile a module: no two files may use one name for two things.
set(ONE_FILE ${CMAKE_CURRENT_BINARY_DIR}/core-in-one.cpp)
set(INCLUDES "")
foreach(FILE ${CORE_FILES})
  string(APPEND INCLUDES "#include \"${FILE}\"\n")
endforeach()
file(GENERATE OUTPUT ${ONE_FILE} CONTENT "${INCLUDES}")
add_library(core-in-one OBJECT ${ONE_FILE})
set_target_properties(core-in-one PROPERTIES CXX_STANDARD 17)
target_include_directories(core-in-one PRIVATE ${PLUGIN}/StreamerPayCore/Public ${PLUGIN}/StreamerPayCore/Private)
target_compile_options(core-in-one PRIVATE ${STRICT} ${LIMITS})
target_link_libraries(core-in-one PRIVATE OpenSSL::Crypto)

file(GLOB TEST_FILES CONFIGURE_DEPENDS tests/*.cpp)
add_executable(core-tests ${TEST_FILES})
set_target_properties(core-tests PROPERTIES CXX_STANDARD 17)
target_include_directories(core-tests PRIVATE ${PLUGIN}/StreamerPayCore/Private)
target_compile_definitions(core-tests PRIVATE REPOSITORY="${REPOSITORY}")
target_compile_options(core-tests PRIVATE -Wall -Wextra -Werror -Wshadow)
target_link_libraries(core-tests PRIVATE core17)

# The game that the conformance runner plays. It is the one of the sample project, with curl for the engine.
add_executable(conformance-sample sample/main.cpp ${SAMPLE}/RunnerGame.cpp)
set_target_properties(conformance-sample PROPERTIES CXX_STANDARD 20)
target_include_directories(conformance-sample PRIVATE ${SAMPLE})
target_compile_options(conformance-sample PRIVATE ${STRICT})
target_link_libraries(conformance-sample PRIVATE core20 CURL::libcurl)

# The engine layer, against stand-ins for Unreal's types (`stand-ins/CoreMinimal.h` says what that is worth):
# once for each system, with the parts that only that system has, and as one file.
set(ENGINE ${PLUGIN}/StreamerPay)
file(GLOB ENGINE_FILES CONFIGURE_DEPENDS ${ENGINE}/Private/*.cpp)
set(STAND_INS ${CMAKE_CURRENT_SOURCE_DIR}/stand-ins)
set(ENGINE_IN_ONE ${CMAKE_CURRENT_BINARY_DIR}/engine-in-one.cpp)
set(INCLUDES "")
foreach(FILE ${ENGINE_FILES})
  string(APPEND INCLUDES "#include \"${FILE}\"\n")
endforeach()
file(GENERATE OUTPUT ${ENGINE_IN_ONE} CONTENT "${INCLUDES}")

function(add_engine_check NAME)
  add_library(${NAME} OBJECT ${ARGN})
  set_target_properties(${NAME} PROPERTIES CXX_STANDARD 20)
  target_include_directories(${NAME} PRIVATE ${STAND_INS} ${ENGINE}/Public ${ENGINE}/Private
                                             ${PLUGIN}/StreamerPayCore/Public)
  target_compile_definitions(${NAME} PRIVATE STREAMERPAY_API= STREAMERPAYCORE_API=)
  # The stand-ins declare what nobody defines.
  target_compile_options(${NAME} PRIVATE -Wall -Wextra -Werror -Wshadow -Wno-undefined-inline
                                         -Wno-undefined-internal -Wno-undefined-var-template -fno-exceptions -fno-rtti)
endfunction()
add_engine_check(engine-windows ${ENGINE_FILES} ${PLUGIN}/StreamerPayCore/Private/StreamerPayCoreModule.cpp)
target_compile_definitions(engine-windows PRIVATE PLATFORM_WINDOWS=1 UE_BUILD_SHIPPING=1)
target_include_directories(engine-windows SYSTEM PRIVATE ${STAND_INS}/Windows/StandIn)
add_engine_check(engine-mac ${ENGINE_FILES})
target_compile_definitions(engine-mac PRIVATE PLATFORM_MAC=1 SP_NEWER_DELEGATES)
target_include_directories(engine-mac SYSTEM PRIVATE ${STAND_INS}/Mac/StandIn)
add_engine_check(engine-linux ${ENGINE_FILES})
target_compile_definitions(engine-linux PRIVATE PLATFORM_LINUX=1)
add_engine_check(engine-in-one ${ENGINE_IN_ONE})
target_compile_definitions(engine-in-one PRIVATE PLATFORM_LINUX=1)
file(GLOB SAMPLE_FILES CONFIGURE_DEPENDS ${SAMPLE}/*.cpp)
add_engine_check(engine-sample ${SAMPLE_FILES})
target_compile_definitions(engine-sample PRIVATE PLATFORM_WINDOWS=1)
