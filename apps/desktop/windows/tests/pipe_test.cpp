#include "../runner/pipe.h"

#include <algorithm>
#include <cstdio>
#include <future>

using namespace rovewire;

#define CHECK(expr) do { if (!(expr)) { \
  std::fprintf(stderr, "check failed at %d: %s (%lu)\n", __LINE__, #expr, GetLastError()); \
  return 1; } } while (0)

static std::wstring Name(const Launch& launch, int i = 0) {
  return L"\\\\.\\pipe\\Rovewire.Data." + launch.endpoint + L"." + std::to_wstring(i);
}

static HANDLE Peer(const Launch& launch, int i = 0) {
  return CreateFileW(Name(launch,i).c_str(), GENERIC_READ | GENERIC_WRITE, 0,
                     nullptr, OPEN_EXISTING, 0, nullptr);
}

static bool Pump(Pipe& pipe) {
  if (WaitForSingleObject(pipe.event(), 3000) != WAIT_OBJECT_0) return false;
  pipe.Complete();
  return true;
}

int main() {
  Launch launch;
  std::string header = "RW2 " + std::to_string(GetCurrentProcessId()) + " " +
      std::string(64,'b') + " " + std::string(64,'c');
  SECURITY_ATTRIBUTES attr{sizeof(attr),nullptr,TRUE};
  for (int i=0; i<4; ++i) {
    HANDLE h = CreateEventW(&attr,FALSE,FALSE,nullptr);
    CHECK(h);
    header += " " + std::to_string(reinterpret_cast<uintptr_t>(h));
  }
  HANDLE r,w;
  CHECK(CreatePipe(&r,&w,&attr,0));
  DWORD count;
  CHECK(WriteFile(w, header.data(), static_cast<DWORD>(header.size()), &count, nullptr));
  CHECK(CloseHandle(w));
  CHECK(SetStdHandle(STD_INPUT_HANDLE,r));
  CHECK(launch.Read());
  CHECK(launch.service == GetCurrentProcessId());
  for (auto h : {launch.wake,launch.ready,launch.quit,launch.done}) {
    DWORD flags;
    CHECK(GetHandleInformation(h,&flags) && !(flags & HANDLE_FLAG_INHERIT));
  }
  std::puts("PASS launch via anonymous input and non-inheritable events");

  Pipe pipe, duplicate;
  CHECK(pipe.Open(launch,0));
  CHECK(!duplicate.Open(launch,0));
  bool cancelled = false;
  CHECK(pipe.Begin(1, {1}, [&](bool ok,const auto&){cancelled = !ok;}));
  pipe.Cancel(1);
  CHECK(cancelled);

  const Pipe::Bytes request(1250000,'x');
  const Pipe::Bytes response(1400000,'z');
  Pipe::Bytes result;
  int state = 0;
  Pipe::Reply reply = [&](bool ok, const auto& chunk) {
    if (!ok) state = -1;
    else if (chunk.empty()) state = 1;
    else {
      result.insert(result.end(),chunk.begin(),chunk.end());
      if (!pipe.Next(2,reply)) state = -2;
    }
  };
  CHECK(pipe.Begin(2,request,reply));
  pipe.Cancel(1);
  CHECK(!pipe.Begin(3,request,reply));
  auto peer = std::async(std::launch::async,[&] {
    HANDLE handle = Peer(launch);
    CHECK(handle != INVALID_HANDLE_VALUE);
    Pipe::Bytes data(64+request.size());
    DWORD offset = 0;
    while (offset < data.size()) {
      DWORD n = 0;
      CHECK(ReadFile(handle, data.data()+offset, static_cast<DWORD>(data.size()-offset), &n, nullptr));
      CHECK(n > 0);
      offset += n;
    }
    CHECK(std::equal(launch.ticket.begin(),launch.ticket.end(),data.begin()));
    CHECK(std::equal(request.begin(),request.end(),data.begin()+64));
    DWORD n = 0;
    CHECK(WriteFile(handle,response.data(),static_cast<DWORD>(response.size()),&n,nullptr));
    CHECK(n == response.size());
    CHECK(CloseHandle(handle));
    return 0;
  });
  for (int i=0; !state && i<128; ++i) CHECK(Pump(pipe));
  CHECK(peer.get()==0 && state==1 && response == result);
  std::puts("PASS multi-chunk 1.25 MB write and 1.4 MB read, stale cancellation ignored");

  HANDLE second = Peer(launch);
  CHECK(second != INVALID_HANDLE_VALUE && Pump(pipe));
  cancelled = false;
  CHECK(pipe.Begin(3,request,[&](bool ok,const auto&){cancelled = !ok;}));
  CHECK(Pump(pipe));
  pipe.Cancel(3);
  CHECK(cancelled && CloseHandle(second));
  std::puts("PASS in-flight cancellation while peer is not draining the request");

  launch.service = GetCurrentProcessId()+1;
  HANDLE other = Peer(launch);
  CHECK(other != INVALID_HANDLE_VALUE);
  state = 0;
  CHECK(pipe.Begin(4,{1},reply));
  CHECK(Pump(pipe));
  CHECK(state==-1);
  BYTE byte = 0;
  CHECK(!ReadFile(other,&byte,1,&count,nullptr) && count == 0);
  CHECK(CloseHandle(other));
  std::puts("PASS unexpected service identity receives no binding or payload");
  return 0;
}
