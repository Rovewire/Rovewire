#include "buttons.h"

#include <windowsx.h>

namespace rovewire {

void Buttons::Layout(int right, int width, int height) {
  RECT bounds{right - width, 0, right, height};
  if (!EqualRect(&bounds, &bounds_)) {
    Reset();
    bounds_ = bounds;
  }
}

int Buttons::Hit(POINT point) const {
  if (!PtInRect(&bounds_, point)) return HTNOWHERE;
  const auto part = 3 * (point.x - bounds_.left) / (bounds_.right - bounds_.left);
  return part == 0 ? HTMINBUTTON : part == 1 ? HTMAXBUTTON : HTCLOSE;
}

const char* Buttons::Name(int hit) {
  switch (hit) {
    case HTMINBUTTON: return "minimize";
    case HTMAXBUTTON: return "maximize";
    case HTCLOSE: return "close";
    default: return "";
  }
}

bool Buttons::Invoke(const std::string& action) {
  if (action == "minimize") return Invoke(HTMINBUTTON);
  if (action == "maximize") return Invoke(HTMAXBUTTON);
  if (action == "close") return Invoke(HTCLOSE);
  return false;
}

bool Buttons::Invoke(int hit) {
  WPARAM command;
  switch (hit) {
    case HTMINBUTTON: command = SC_MINIMIZE; break;
    case HTMAXBUTTON: command = IsZoomed(owner_) ? SC_RESTORE : SC_MAXIMIZE; break;
    case HTCLOSE: command = SC_CLOSE; break;
    default: return false;
  }
  return PostMessageW(owner_, WM_SYSCOMMAND, command, 0) != FALSE;
}

void Buttons::Feedback(int hot, int pressed) {
  if (hot == hot_ && pressed == pressed_) return;
  hot_ = hot;
  pressed_ = pressed;
  PostMessageW(owner_, kChanged, hot, pressed);
}

void Buttons::Reset() {
  const bool captured = pressed_ && GetCapture() == owner_;
  Feedback(0, 0);
  if (captured) ReleaseCapture();
}

std::optional<LRESULT> Buttons::Handle(UINT message, WPARAM w, LPARAM l) {
  switch (message) {
    case WM_NCMOUSEMOVE: {
      const int hit = static_cast<int>(w);
      const bool button = Name(hit)[0] != 0;
      if (button && !hot_) {
        TRACKMOUSEEVENT track{sizeof(track), TME_NONCLIENT | TME_LEAVE, owner_, 0};
        TrackMouseEvent(&track);
      }
      if (!pressed_) Feedback(button ? hit : 0, 0);
      // Let Windows observe HTMAXBUTTON for the system snap flyout.
      break;
    }
    case WM_NCMOUSELEAVE:
      if (!pressed_) Feedback(0, 0);
      break;
    case WM_NCLBUTTONDOWN:
    case WM_NCLBUTTONDBLCLK: {
      const int hit = static_cast<int>(w);
      if (!Name(hit)[0]) break;
      SetCapture(owner_);
      if (GetCapture() == owner_) Feedback(hit, hit);
      return 0;
    }
    case WM_MOUSEMOVE:
      if (pressed_) {
        const int hit = Hit({GET_X_LPARAM(l), GET_Y_LPARAM(l)});
        Feedback(hit == pressed_ ? hit : 0, pressed_);
        return 0;
      }
      break;
    case WM_NCLBUTTONUP:
    case WM_LBUTTONUP:
      if (pressed_) {
        POINT point{GET_X_LPARAM(l), GET_Y_LPARAM(l)};
        if (message == WM_NCLBUTTONUP) ScreenToClient(owner_, &point);
        const int hit = Hit(point);
        const bool activate = hit == pressed_ && GetCapture() == owner_;
        Reset();
        if (activate) Invoke(hit);
        return 0;
      }
      break;
    case WM_CAPTURECHANGED:
    case WM_CANCELMODE:
      Reset();
      break;
    case WM_ACTIVATE:
      if (LOWORD(w) == WA_INACTIVE) Reset();
      break;
  }
  return {};
}

}  // namespace rovewire
