#pragma once

#include <flutter/flutter_view_controller.h>
#include <shobjidl.h>

#include "frame.h"
#include "pipe.h"
#include "tray.h"

namespace rovewire {
class Window {
 public:
  Window(HWND owner, Launch& launch);
  ~Window();
  Window(const Window&) = delete;
  Window& operator=(const Window&) = delete;

  bool Start(const std::wstring& resources);
  int Run();
  LRESULT Message(UINT message, WPARAM w, LPARAM l);

 private:
  void Data(const Call& call, Result result);
  void Control(const Call& call, Result result);
  void Pick(const std::string& method, const Map* args, Result result);
  void Restore();
  void Request(const std::string& source);
  void Resolve(const Map* args, Result result);
  void Emit(const std::string& method, Map fields = {});
  void Changed();
  Map State();
  Value Pending() const;

  HWND owner_;
  Launch& launch_;
  Frame frame_;
  Tray tray_;
  std::unique_ptr<flutter::FlutterViewController> flutter_;
  std::unique_ptr<Channel> control_, data_;
  std::array<Pipe,Pipe::kCount> pipes_;
  int64_t epoch_ = 0, seq_ = 0, serial_ = 0, picker_id_ = 0;
  std::string pending_;
  IFileDialog* picker_ = nullptr;
  bool ready_ = false, attached_ = false, stopping_ = false, locked_ = false;
  bool change_queued_ = false, showed_hint_ = false, focus_after_show_ = false;
};
}  // namespace rovewire
