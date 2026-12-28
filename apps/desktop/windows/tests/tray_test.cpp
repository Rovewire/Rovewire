#include "../runner/tray.h"

#include <cstdio>
#include <cwchar>
#include <initializer_list>

using rovewire::Tray;

#define CHECK(expr) do { if (!(expr)) { \
  std::fprintf(stderr, "check failed at %d: %s\n", __LINE__, #expr); \
  return 1; } } while (0)

int main() {
  HMENU menu = Tray::CreateMenu();
  CHECK(menu);
  CHECK(GetMenuItemCount(menu) == 4);
  CHECK(GetMenuDefaultItem(menu, FALSE, 0) == static_cast<UINT>(Tray::Action::open));
  CHECK(GetMenuState(menu, 2, MF_BYPOSITION) & MF_SEPARATOR);
  const wchar_t* names[] = {L"打开 Rovewire", L"设置", L"退出 Rovewire"};
  for (UINT i = 0; i < 3; ++i) {
    UINT pos = i == 2 ? 3 : i;
    CHECK(GetMenuItemID(menu, pos) == i + 1);
    wchar_t label[32]{};
    CHECK(GetMenuStringW(menu, pos, label, 32, MF_BYPOSITION) > 0);
    CHECK(std::wcscmp(label, names[i]) == 0);
  }
  CHECK(DestroyMenu(menu));
  std::puts("PASS native menu, order, labels, separator, default and command IDs");

  WNDCLASSW cls{};
  cls.lpfnWndProc = DefWindowProcW;
  cls.hInstance = GetModuleHandleW(nullptr);
  cls.lpszClassName = L"Rovewire.Tray.Test";
  cls.hIcon = LoadIconW(cls.hInstance, MAKEINTRESOURCEW(1));
  CHECK(cls.hIcon);
  for (int px : {16,20,24,32,40,48,64,96,128,256}) {
    auto image = static_cast<HICON>(LoadImageW(cls.hInstance, MAKEINTRESOURCEW(1),
                                               IMAGE_ICON, px, px, 0));
    ICONINFO info{};
    CHECK(image && GetIconInfo(image, &info));
    BITMAP bitmap{};
    CHECK(GetObjectW(info.hbmColor, sizeof(bitmap), &bitmap));
    CHECK(bitmap.bmWidth == px && bitmap.bmHeight == px);
    DeleteObject(info.hbmColor);
    DeleteObject(info.hbmMask);
    DestroyIcon(image);
  }
  std::puts("PASS embedded Rovewire icons from 16 to 256 px");
  CHECK(RegisterClassW(&cls));
  HWND owner = CreateWindowExW(WS_EX_TOOLWINDOW, cls.lpszClassName, L"",
      WS_OVERLAPPEDWINDOW, 0, 0, 200, 200, nullptr, nullptr, cls.hInstance, nullptr);
  CHECK(owner);
  {
    Tray tray(owner);
    CHECK(tray.state() == Tray::State::absent);
    CHECK(tray.Handle(0, MAKELPARAM(NIN_SELECT, 1)) == Tray::Action::none);
    CHECK(tray.Register());
    CHECK(tray.Register());
    CHECK(tray.state() == Tray::State::registered);
    CHECK(tray.Handle(0, MAKELPARAM(NIN_SELECT, 1)) == Tray::Action::open);
    CHECK(tray.Handle(0, MAKELPARAM(NIN_KEYSELECT, 1)) == Tray::Action::open);
    CHECK(tray.Handle(0, MAKELPARAM(NIN_SELECT, 2)) == Tray::Action::none);
    CHECK(tray.IsRestart(RegisterWindowMessageW(L"TaskbarCreated")));
    NOTIFYICONDATAW icon{sizeof(icon), owner, 1};
    CHECK(Shell_NotifyIconW(NIM_DELETE, &icon));
    CHECK(tray.Register());
    CHECK(Shell_NotifyIconW(NIM_MODIFY, &icon));
    CHECK(Shell_NotifyIconW(NIM_DELETE, &icon));
    CHECK(tray.Recreate());
    CHECK(Shell_NotifyIconW(NIM_MODIFY, &icon));
    tray.Remove();
    CHECK(!Shell_NotifyIconW(NIM_MODIFY, &icon));
    CHECK(tray.Recreate());
    CHECK(tray.state() == Tray::State::absent);
    CHECK(!IsWindowVisible(owner));
  }
  CHECK(DestroyWindow(owner));
  std::puts("PASS shell registration, duplicate show, click, keyboard, synthetic taskbar loss, removal");
  return 0;
}
