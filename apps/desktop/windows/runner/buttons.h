#pragma once

#include <windows.h>
#include <optional>
#include <string>

namespace rovewire {

// The view paints the buttons. Win32 owns non-client pointer capture,
// native sizing, snap layouts and SC_* dispatch.
class Buttons {
 public:
  static constexpr UINT kChanged = WM_APP + 43;
  explicit Buttons(HWND owner) : owner_(owner) {}
  void Layout(int right, int width, int height);
  int Hit(POINT client) const;
  std::optional<LRESULT> Handle(UINT message, WPARAM w, LPARAM l);
  bool Invoke(const std::string& action);
  static const char* Name(int hit);

 private:
  void Feedback(int hot, int pressed);
  void Reset();
  bool Invoke(int hit);
  HWND owner_;
  RECT bounds_{};
  int hot_ = 0, pressed_ = 0;
};

}  // namespace rovewire
