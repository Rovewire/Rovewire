#include "pipe.h"

#include <aclapi.h>
#include <utility>

namespace rovewire {

Pipe::~Pipe() {
  CancelIo();
  if (pipe_ != INVALID_HANDLE_VALUE) CloseHandle(pipe_);
  if (event()) CloseHandle(event());
}

bool Pipe::Create(const std::wstring& name) {
  HANDLE token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  DWORD size = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  Bytes buffer(size);
  const BOOL ok = GetTokenInformation(token, TokenUser, buffer.data(), size, &size);
  CloseHandle(token);
  if (!ok) return false;
  const auto user = reinterpret_cast<TOKEN_USER*>(buffer.data());
  EXPLICIT_ACCESSW access{};
  access.grfAccessPermissions = GENERIC_READ | GENERIC_WRITE | SYNCHRONIZE;
  access.grfAccessMode = SET_ACCESS;
  BuildTrusteeWithSidW(&access.Trustee, user->User.Sid);
  PACL acl = nullptr;
  if (SetEntriesInAclW(1, &access, nullptr, &acl) != ERROR_SUCCESS) return false;
  SECURITY_DESCRIPTOR descriptor{};
  if (InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) &&
      SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE)) {
    SECURITY_ATTRIBUTES security{sizeof(security), &descriptor, FALSE};
    pipe_ = CreateNamedPipeW(name.c_str(),
        PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
        PIPE_REJECT_REMOTE_CLIENTS | PIPE_TYPE_BYTE, 1, 65536, 65536, 0, &security);
  }
  LocalFree(acl);
  return pipe_ != INVALID_HANDLE_VALUE;
}

bool Pipe::Open(const Launch& launch, size_t index) {
  if (launch_ || index >= kCount || launch.endpoint.size() != 64 || !launch.service)
    return false;
  launch_ = &launch;
  ov_.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!event() || !Create(L"\\\\.\\pipe\\Rovewire.Data." + launch.endpoint +
                          L"." + std::to_wstring(index))) return false;
  Connect();
  return true;
}

void Pipe::Connect() {
  ResetEvent(event());
  stage_ = Stage::connecting;
  if (ConnectNamedPipe(pipe_, &ov_) || GetLastError() == ERROR_IO_PENDING) {
    pending_ = true;
    return;
  }
  // The client may have already opened this instance. Defer validation
  // to the pump, including a peer which closed before we could check it.
  SetEvent(event());
}

void Pipe::Connected() {
  ULONG pid = 0;
  if (!GetNamedPipeClientProcessId(pipe_, &pid) || pid != launch_->service) {
    Finish(false);
    return;
  }
  stage_ = Stage::idle;
  if (id_) Write();
}

bool Pipe::Begin(int64_t id, Bytes request, Reply reply) {
  if (!launch_ || id_ || id <= 0 || request.empty() ||
      request.size() > kMaxRequest || !reply) return false;
  id_ = id;
  reply_ = std::move(reply);
  bytes_ = std::move(request);
  if (stage_ == Stage::idle) Write();
  return true;
}

bool Pipe::Next(int64_t id, Reply reply) {
  if (id_ != id || !id || stage_ != Stage::paused || !reply) return false;
  reply_ = std::move(reply);
  Read();
  return true;
}

void Pipe::Write() {
  const bool ticket = stage_ == Stage::idle;
  stage_ = ticket ? Stage::ticket : Stage::sending;
  const BYTE* data = ticket ? launch_->ticket.data() : bytes_.data();
  const size_t size = ticket ? launch_->ticket.size() : bytes_.size();
  pending_ = WriteFile(pipe_, data, static_cast<DWORD>(size), nullptr, &ov_) ||
             GetLastError() == ERROR_IO_PENDING;
  if (!pending_) Finish(false);
}

void Pipe::Read() {
  stage_ = Stage::reading;
  bytes_.resize(128 * 1024);
  if (ReadFile(pipe_, bytes_.data(), static_cast<DWORD>(bytes_.size()), nullptr, &ov_)) {
    pending_ = true;
    return;
  }
  const auto err = GetLastError();
  pending_ = err == ERROR_IO_PENDING;
  if (!pending_) Finish(err == ERROR_BROKEN_PIPE);
}

void Pipe::Complete() {
  ResetEvent(event());
  DWORD count = 0;
  if (pending_) {
    pending_ = false;
    if (!GetOverlappedResult(pipe_, &ov_, &count, FALSE)) {
      Finish(stage_ == Stage::reading && GetLastError() == ERROR_BROKEN_PIPE);
      return;
    }
  }
  switch (stage_) {
    case Stage::connecting:
      Connected();
      break;
    case Stage::ticket:
      if (count != launch_->ticket.size()) return Finish(false);
      Write();
      break;
    case Stage::sending:
      if (count != bytes_.size()) return Finish(false);
      if (bytes_.size() > 128 * 1024) Bytes().swap(bytes_);
      Read();
      break;
    case Stage::reading: {
      if (!count) return Finish(true);
      bytes_.resize(count);
      stage_ = Stage::paused;
      auto reply = std::exchange(reply_, {});
      reply(true, bytes_);
      break;
    }
    default:
      break;
  }
}

void Pipe::CancelIo() {
  if (!pending_) return;
  CancelIoEx(pipe_, &ov_);
  DWORD ignored;
  GetOverlappedResult(pipe_, &ov_, &ignored, TRUE);
  pending_ = false;
}

void Pipe::Finish(bool eof) {
  auto reply = std::exchange(reply_, {});
  id_ = 0;
  Bytes().swap(bytes_);
  DisconnectNamedPipe(pipe_);
  Connect();
  if (reply) reply(eof, {});
}

void Pipe::Cancel(int64_t id) {
  if (!id || id != id_) return;
  CancelIo();
  Finish(false);
}

}  // namespace rovewire
