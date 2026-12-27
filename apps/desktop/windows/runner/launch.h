#pragma once

#include <windows.h>

#include <array>
#include <cstdint>
#include <string>

namespace rovewire {

// The launcher passes four inherited events and a per-launch binding through
// an anonymous pipe. No command line, environment, disk or platform channel.
struct Launch {
  DWORD service = 0;
  std::wstring endpoint;
  std::array<BYTE,64> ticket{};
  HANDLE wake = nullptr;
  HANDLE ready = nullptr;
  HANDLE quit = nullptr;
  HANDLE done = nullptr;

  Launch() = default;
  ~Launch();
  Launch(const Launch&) = delete;
  Launch& operator=(const Launch&) = delete;
  bool Read();
};

}  // namespace rovewire
