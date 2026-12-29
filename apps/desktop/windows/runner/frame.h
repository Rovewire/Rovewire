#pragma once

#include <windows.h>
#include <optional>

#include "buttons.h"
#include "codec.h"

namespace rovewire {

class Frame {
 public:
  explicit Frame(HWND owner) : owner_(owner), buttons_(owner) {}
  void Attach(HWND view);
  void Detach();
  void Measure();
  Map Snapshot() const;
  const char* SetTitleBar(const Map* args);
  std::optional<LRESULT> Handle(UINT message, WPARAM w, LPARAM l);
  bool Reserved(POINT screen) const;
  bool Invoke(const std::string& action) { return overlay_ && buttons_.Invoke(action); }

 private:
  void FitView();
  void FitButtons();
  HWND owner_;
  HWND view_ = nullptr;
  UINT dpi_ = 96;
  int64_t geometry_ = 0;
  int64_t layout_ = 0;
  bool overlay_ = false;
  bool high_contrast_ = false;
  bool maximized_ = false;
  bool dark_ = false;
  COLORREF caption_ = CLR_INVALID;
  RECT client_{}, drag_{};
  Buttons buttons_;
  double strip_width_ = 0, bar_height_ = 0;
};

}  // namespace rovewire
