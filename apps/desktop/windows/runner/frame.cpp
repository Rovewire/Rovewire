#include "frame.h"

#include <commctrl.h>
#include <dwmapi.h>
#include <windowsx.h>

#include <algorithm>
#include <cmath>

namespace rovewire {
namespace {
int Border(UINT dpi) {
  return GetSystemMetricsForDpi(SM_CYSIZEFRAME, dpi) +
         GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
}

LRESULT CALLBACK ViewProc(HWND view, UINT message, WPARAM w, LPARAM l,
                          UINT_PTR, DWORD_PTR ref) {
  if (message == WM_NCHITTEST &&
      reinterpret_cast<Frame*>(ref)->Reserved({GET_X_LPARAM(l),GET_Y_LPARAM(l)})) {
    return HTTRANSPARENT;
  }
  return DefSubclassProc(view,message,w,l);
}

}  // namespace

void Frame::Attach(HWND view) {
  view_ = view;
  SetParent(view_,owner_);
  SetWindowSubclass(view_, ViewProc, 1, reinterpret_cast<DWORD_PTR>(this));
  Measure();
  FitView();
}

void Frame::Detach() {
  if (view_) RemoveWindowSubclass(view_,ViewProc,1);
  view_ = nullptr;
}

void Frame::Measure() {
  if (IsIconic(owner_)) return;
  HIGHCONTRASTW contrast{sizeof(contrast)};
  const bool high = SystemParametersInfoW(SPI_GETHIGHCONTRAST,sizeof(contrast),
        &contrast,0) && (contrast.dwFlags & HCF_HIGHCONTRASTON);
  const UINT dpi = GetDpiForWindow(owner_);
  const bool zoomed = IsZoomed(owner_) != FALSE;
  RECT client{};
  GetClientRect(owner_,&client);
  bool changed = dpi != dpi_ || maximized_ != zoomed || high != high_contrast_ ||
                 !EqualRect(&client_,&client);
  dpi_ = dpi;
  maximized_ = zoomed;
  high_contrast_ = high;
  client_ = client;
  if (!changed) return;
  drag_ = {};
  ++geometry_;
  FitView();
}

void Frame::FitView() {
  if (!view_ || !client_.right || !client_.bottom) return;
  // Keep one uninterrupted surface. The old cutout could expose a different
  // compositor rectangle from the clickable one after maximizing.
  MoveWindow(view_,0,0,client_.right,client_.bottom,TRUE);
  FitButtons();
}

void Frame::FitButtons() {
  const double scale = dpi_ / 96.0;
  buttons_.Layout(client_.right,
      overlay_ ? static_cast<int>(std::lround(strip_width_ * scale)) : 0,
      overlay_ ? static_cast<int>(std::lround(bar_height_ * scale)) : 0);
}

Map Frame::Snapshot() const {
  const double unit = 96.0 / dpi_;
  Value safe;
  if (!high_contrast_ && client_.right > 0) {
    safe = Value(Map{
      {Value("left"),Value(0.0)},
      {Value("right"),Value(client_.right * unit)},
      {Value("top"),Value(maximized_ ? 0.0 : std::ceil(Border(dpi_) * unit))},
      {Value("minHeight"),Value(32.0)},
    });
  }
  return {
    {Value("geometry"),Value(geometry_)},
    {Value("mode"),Value(overlay_ ? "overlay" : "native")},
    {Value("dpi"),Value(static_cast<int>(dpi_))},
    {Value("width"),Value(client_.right * unit)},
    {Value("height"),Value(client_.bottom * unit)},
    {Value("safe"),safe},
    {Value("highContrast"),Value(high_contrast_)},
  };
}

const char* Frame::SetTitleBar(const Map* args) {
  const auto layout = Number(args,"layoutId");
  const auto mode = Text(args,"mode");
  const auto appearance = Text(args,"appearance");
  const auto height = Coordinate(args,"height");
  const auto area = Field(args,"drag");
  const int64_t color = Number(args,"background");
  if (args->size()!=8 || color<0 || color>0xffffff || !area || layout <= 0 ||
      (mode!="native" && mode!="overlay") ||
      (appearance!="system" && appearance!="dark" && appearance!="light"))
    return "invalid_argument";
  if (layout<=layout_ || Number(args,"geometry")!=geometry_) return "stale";
  const bool overlay = mode=="overlay";
  const double scale = dpi_/96.0;
  RECT drag{};
  double strip = 0;
  if (overlay) {
    const Map* rect = std::get_if<Map>(area);
    if (!rect || rect->size()!=4 || high_contrast_ ||
        height<=0 || height>client_.bottom/scale) return "invalid_argument";
    const double left=Coordinate(rect,"left"), right=Coordinate(rect,"right");
    const double top=Coordinate(rect,"top"), bottom=Coordinate(rect,"bottom");
    strip = client_.right / scale - right;
    if (left<0 || right<=left || strip<96 || strip>216 ||
        top<0 || bottom<=top || bottom>height || height<31 || height>128)
      return "invalid_argument";
    drag = {static_cast<LONG>(std::ceil(left*scale)),
            static_cast<LONG>(std::ceil(top*scale)),
            static_cast<LONG>(std::floor(right*scale)),
            static_cast<LONG>(std::floor(bottom*scale))};
  } else if (!area->IsNull() || height!=0) {
    return "invalid_argument";
  }
  layout_ = layout;
  const bool dark = appearance=="dark";
  if (dark_ != dark) {
    dark_ = dark;
    const BOOL value = dark;
    if (FAILED(DwmSetWindowAttribute(owner_,20,&value,sizeof(value)))) {
      DwmSetWindowAttribute(owner_,19,&value,sizeof(value));
    }
  }
  const COLORREF caption = high_contrast_ ? 0xffffffffu : RGB(color >> 16,color >> 8,color);
  if (caption_ != caption) {
    caption_ = caption;
    // Older systems retain the system caption palette.
    DwmSetWindowAttribute(owner_,35,&caption_,sizeof(caption_));
    RedrawWindow(owner_,nullptr,nullptr,RDW_FRAME|RDW_INVALIDATE|RDW_ERASE|RDW_NOCHILDREN);
  }
  drag_ = drag;
  bar_height_ = height;
  strip_width_ = strip;
  if (overlay_ != overlay) {
    overlay_ = overlay;
    ++geometry_;
    SetWindowPos(owner_,nullptr,0,0,0,0,
                 SWP_FRAMECHANGED|SWP_NOACTIVATE|SWP_NOMOVE|SWP_NOSIZE|SWP_NOZORDER);
    Measure();
    FitView();
  } else {
    FitButtons();
  }
  return nullptr;
}

bool Frame::Reserved(POINT screen) const {
  if (!overlay_ || !ScreenToClient(owner_,&screen)) return false;
  return buttons_.Hit(screen) || PtInRect(&drag_,screen) ||
         (!maximized_ && screen.y<Border(dpi_));
}

std::optional<LRESULT> Frame::Handle(UINT message, WPARAM w, LPARAM l) {
  if (message==WM_GETMINMAXINFO) {
    auto* bounds = reinterpret_cast<MINMAXINFO*>(l);
    const int dpi = GetDpiForWindow(owner_);
    bounds->ptMinTrackSize = {MulDiv(388,dpi,96),MulDiv(338,dpi,96)};
    return 0;
  }
  if (!overlay_) return {};
  if (message == WM_NCCALCSIZE && w) {
    auto& rect = reinterpret_cast<NCCALCSIZE_PARAMS*>(l)->rgrc[0];
    const auto top = rect.top;
    DefWindowProcW(owner_,message,w,l);
    rect.top = top + (IsZoomed(owner_) ? Border(GetDpiForWindow(owner_)) : 0);
    return 0;
  }
  if (auto action = buttons_.Handle(message,w,l)) return action;
  if (message==WM_NCHITTEST) {
    POINT pt{GET_X_LPARAM(l),GET_Y_LPARAM(l)};
    ScreenToClient(owner_,&pt);
    if (!maximized_ && pt.y<Border(dpi_)) {
      if (pt.x<Border(dpi_)) return HTTOPLEFT;
      if (pt.x>=client_.right-Border(dpi_)) return HTTOPRIGHT;
      return HTTOP;
    }
    if (const int hit = buttons_.Hit(pt)) return hit;
    if (PtInRect(&drag_,pt)) return HTCAPTION;
    if (PtInRect(&client_,pt)) return HTCLIENT;
  }
  return {};
}

}  // namespace rovewire
