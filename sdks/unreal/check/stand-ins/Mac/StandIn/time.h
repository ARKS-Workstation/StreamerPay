#pragma once

#include <cstdint>

using clockid_t = int;
#define CLOCK_MONOTONIC_RAW 4
extern "C" std::uint64_t clock_gettime_nsec_np(clockid_t Clock);
