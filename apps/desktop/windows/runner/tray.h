#pragma once

#include <optional>
#include <windows.h>
#include <shellapi.h>

namespace rovewire {

// The shell may disappear independently of the window and service. The
// caller must restore the window if a requested registration is lost.
class Tray {
 public:
  static constexpr UINT kMessage = WM_APP + 40;
  enum class Action : UINT { none, open, settings, exit };
  enum class State { absent, registered, unavailable };

  explicit Tray(HWND owner);
  ~Tray();
  Tray(const Tray&) = delete;
  Tray& operator=(const Tray&) = delete;

  State state() const { return state_; }
  bool IsRestart(UINT message) const {
    return restart_ != 0 && message == restart_;
  }
  bool Register();
  bool Recreate();
  void Remove();
  bool NotifyCompletion(bool only_unfocused, bool locked) const;
  std::optional<NOTIFYICONDATAW> CompletionNotice(
      bool only_unfocused, bool locked, HWND foreground) const;
  Action Handle(WPARAM position, LPARAM event);
  static HMENU CreateMenu();

 private:
  NOTIFYICONDATAW icon_{};
  const UINT restart_;
  State state_ = State::absent;
  bool showing_menu_ = false;
};

}  // namespace rovewire
