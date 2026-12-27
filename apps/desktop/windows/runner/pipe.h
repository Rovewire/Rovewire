#pragma once

#include "launch.h"

#include <functional>
#include <vector>

namespace rovewire {

// Each lane has at most one pending OVERLAPPED operation. The platform
// message pump handles completions without a blocking read or a worker per
// request. A consumer must explicitly ask for the next chunk.
class Pipe {
 public:
  using Bytes = std::vector<uint8_t>;
  using Reply = std::function<void(bool, const Bytes&)>;
  static constexpr size_t kCount = 6;
  static constexpr size_t kMaxRequest = 12 * 1024 * 1024 + 8192;

  Pipe() = default;
  ~Pipe();
  Pipe(const Pipe&) = delete;
  Pipe& operator=(const Pipe&) = delete;

  bool Open(const Launch& launch, size_t index);
  HANDLE event() const { return ov_.hEvent; }
  void Complete();
  bool Begin(int64_t id, Bytes request, Reply reply);
  bool Next(int64_t id, Reply reply);
  void Cancel(int64_t id);

 private:
  enum class Stage { connecting, idle, ticket, sending, reading, paused };
  bool Create(const std::wstring& name);
  void Connect();
  void Connected();
  void Write();
  void Read();
  void CancelIo();
  void Finish(bool eof);

  const Launch* launch_ = nullptr;
  HANDLE pipe_ = INVALID_HANDLE_VALUE;
  OVERLAPPED ov_{};
  Stage stage_ = Stage::idle;
  bool pending_ = false;
  int64_t id_ = 0;
  Bytes bytes_;
  Reply reply_;
};

}  // namespace rovewire
