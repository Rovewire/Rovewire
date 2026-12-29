#include "launch.h"

#include <algorithm>
#include <charconv>
#include <string_view>

namespace rovewire {
namespace {

struct Input {
  char bytes[512]{};
  ~Input() { SecureZeroMemory(bytes, sizeof(bytes)); }
};

bool IsSecret(std::string_view field) {
  return field.size() == 64 &&
         field.find_first_not_of("0123456789abcdef") == field.npos;
}

template <typename T>
bool Number(std::string_view text, T& n) {
  const auto end = text.data() + text.size();
  const auto r = std::from_chars(text.data(), end, n);
  return r.ec == std::errc{} && r.ptr == end && n != 0;
}

}  // namespace

Launch::~Launch() {
  for (HANDLE h : {wake, ready, quit, done}) {
    if (h) CloseHandle(h);
  }
  SecureZeroMemory(ticket.data(), ticket.size());
}

bool Launch::Read() {
  HANDLE pipe = GetStdHandle(STD_INPUT_HANDLE);
  if (!pipe || pipe == INVALID_HANDLE_VALUE || GetFileType(pipe) != FILE_TYPE_PIPE)
    return false;
  SetStdHandle(STD_INPUT_HANDLE, nullptr);
  Input input;
  DWORD used = 0, n;
  bool ok = false;
  while (used < sizeof(input.bytes)) {
    if (!ReadFile(pipe, input.bytes + used, static_cast<DWORD>(sizeof(input.bytes)) - used, &n, nullptr)) {
      ok = GetLastError() == ERROR_BROKEN_PIPE;
      break;
    }
    if (!n) break;
    used += n;
  }
  CloseHandle(pipe);
  if (!ok) return false;
  std::string_view text(input.bytes, used);
  std::array<std::string_view,8> fields;
  for (auto& field : fields) {
    const size_t space = text.find(' ');
    field = text.substr(0,space);
    if (space == text.npos && &field != &fields.back()) return false;
    if (space != text.npos && &field == &fields.back()) return false;
    text.remove_prefix(field.size() + (space != text.npos));
  }
  if (fields[0] != "RW2" || !Number(fields[1], service) ||
      !IsSecret(fields[2]) || !IsSecret(fields[3]) || fields[2] == fields[3]) {
    return false;
  }
  endpoint.assign(fields[2].begin(), fields[2].end());
  std::copy(fields[3].begin(), fields[3].end(), ticket.begin());
  size_t i = 4;
  for (HANDLE* target : {&wake, &ready, &quit, &done}) {
    uintptr_t address;
    if (!Number(fields[i++],address)) return false;
    const auto h = reinterpret_cast<HANDLE>(address);
    DWORD flags;
    if (!GetHandleInformation(h,&flags) || !(flags & HANDLE_FLAG_INHERIT) ||
        !SetHandleInformation(h,HANDLE_FLAG_INHERIT,0)) return false;
    *target = h;
  }
  return true;
}

}  // namespace rovewire
