#include "../runner/buttons.h"

#include <cstdio>
#include <initializer_list>

using rovewire::Buttons;

#define CHECK(expr) do { if (!(expr)) { \
  std::fprintf(stderr, "check failed at %d: %s\n", __LINE__, #expr); \
  return 1; } } while (0)

int main() {
  HWND owner = CreateWindowExW(WS_EX_TOOLWINDOW, L"STATIC", L"", WS_POPUP,
                               40, 60, 1920, 900, nullptr, nullptr,
                               GetModuleHandleW(nullptr), nullptr);
  CHECK(owner);
  Buttons buttons(owner);
  auto next = [&]() -> int {
    MSG message{};
    return PeekMessageW(&message, owner, WM_SYSCOMMAND, WM_SYSCOMMAND, PM_REMOVE)
        ? static_cast<int>(message.wParam) : 0;
  };
  for (int size : {120, 138, 173, 207, 276}) {
    const LONG start = 1920 - size;
    buttons.Layout(1920, size, 50);
    CHECK(!buttons.Hit({start - 1, 0}));
    CHECK(!buttons.Hit({1920, 0}));
    CHECK(!buttons.Hit({1919, 50}));
    for (LONG x = start; x != 1920; ++x) {
      const int hit = buttons.Hit({x, 0});
      CHECK(buttons.Hit({x, 49}) == hit);
      CHECK(hit == (x < start + (size + 2) / 3 ? HTMINBUTTON :
                    x < start + (2 * size + 2) / 3 ? HTMAXBUTTON : HTCLOSE));
    }
  }
  std::puts("PASS full caption strip at five scales, including top right");

  buttons.Layout(1920, 138, 40);
  for (int hit : {HTCLOSE, HTMAXBUTTON, HTMINBUTTON}) {
    const int x = hit == HTCLOSE ? 1919 : hit == HTMAXBUTTON ? 1860 : 1800;
    const int expected = hit == HTCLOSE ? SC_CLOSE :
                         hit == HTMAXBUTTON ? SC_MAXIMIZE : SC_MINIMIZE;
    buttons.Handle(WM_NCMOUSEMOVE, hit, 0);
    CHECK(buttons.Handle(WM_NCLBUTTONDOWN, hit, 0).has_value());
    CHECK(GetCapture() == owner);
    CHECK(buttons.Handle(WM_LBUTTONUP, 0, MAKELPARAM(x, 0)).has_value());
    CHECK(next() == expected && !next() && GetCapture() != owner);
    CHECK(buttons.Invoke(Buttons::Name(hit)));
    CHECK(next() == expected);
    buttons.Handle(WM_NCLBUTTONDOWN, hit, 0);
    buttons.Handle(WM_MOUSEMOVE, MK_LBUTTON, MAKELPARAM(40, 80));
    buttons.Handle(WM_LBUTTONUP, 0, MAKELPARAM(40, 80));
    CHECK(!next() && GetCapture() != owner);
    for (UINT reason : {WM_CANCELMODE, WM_CAPTURECHANGED, WM_ACTIVATE}) {
      buttons.Handle(WM_NCLBUTTONDOWN, hit, 0);
      buttons.Handle(reason, 0, 0);
      buttons.Handle(WM_LBUTTONUP, 0, MAKELPARAM(x, 0));
      CHECK(!next() && GetCapture() != owner);
    }
  }
  buttons.Handle(WM_NCLBUTTONDOWN, HTCLOSE, 0);
  buttons.Layout(1280, 0, 0);
  CHECK(GetCapture() != owner && !buttons.Hit({1279, 0}));
  CHECK(!buttons.Invoke("other") && !next());
  CHECK(DestroyWindow(owner));
  std::puts("PASS command dispatch, pointer release, blur, cancellation, resize and fallback");
  return 0;
}
