#include "tray.h"

#include <windowsx.h>

namespace rovewire {

Tray::Tray(HWND owner) : restart_(RegisterWindowMessageW(L"TaskbarCreated")) {
  icon_.cbSize = sizeof(icon_);
  icon_.hWnd = owner;
  icon_.uID = 1;
  icon_.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE | NIF_SHOWTIP;
  icon_.uCallbackMessage = kMessage;
  icon_.hIcon = reinterpret_cast<HICON>(
      GetClassLongPtrW(owner, GCLP_HICONSM));
  if (!icon_.hIcon) {
    icon_.hIcon = reinterpret_cast<HICON>(GetClassLongPtrW(owner, GCLP_HICON));
  }
  wcscpy_s(icon_.szTip, L"Rovewire");
}

Tray::~Tray() { Remove(); }

bool Tray::Register() {
  if (state_ == State::registered) {
    // Confirm the shell still owns the icon before hiding the only window.
    NOTIFYICONDATAW check{sizeof(check), icon_.hWnd, icon_.uID};
    if (Shell_NotifyIconW(NIM_MODIFY, &check)) return true;
  }
  state_ = State::unavailable;
  if (!restart_ || !icon_.hIcon || !Shell_NotifyIconW(NIM_ADD, &icon_)) {
    return false;
  }
  icon_.uVersion = NOTIFYICON_VERSION_4;
  if (!Shell_NotifyIconW(NIM_SETVERSION, &icon_)) {
    Shell_NotifyIconW(NIM_DELETE, &icon_);
    return false;
  }
  state_ = State::registered;
  return true;
}

bool Tray::Recreate() {
  if (state_ == State::absent) return true;
  Remove();
  return Register();
}

void Tray::Remove() {
  if (state_ == State::registered) Shell_NotifyIconW(NIM_DELETE, &icon_);
  state_ = State::absent;
}

void Tray::Explain() {
  if (state_ != State::registered) return;
  auto hint = icon_;
  hint.uFlags = NIF_INFO | NIF_REALTIME;
  hint.dwInfoFlags = NIIF_INFO | NIIF_NOSOUND;
  wcscpy_s(hint.szInfoTitle, L"Rovewire");
  wcscpy_s(hint.szInfo, L"仍在后台运行。单击托盘图标可恢复窗口，右键可打开设置或退出。");
  Shell_NotifyIconW(NIM_MODIFY, &hint);
}

HMENU Tray::CreateMenu() {
  HMENU menu = CreatePopupMenu();
  if (!menu) return nullptr;
  if (!AppendMenuW(menu, MF_STRING, static_cast<UINT>(Action::open),
                   L"打开 Rovewire") ||
      !AppendMenuW(menu, MF_STRING, static_cast<UINT>(Action::settings),
                   L"设置") ||
      !AppendMenuW(menu, MF_SEPARATOR, 0, nullptr) ||
      !AppendMenuW(menu, MF_STRING, static_cast<UINT>(Action::exit),
                   L"退出 Rovewire")) {
    DestroyMenu(menu);
    return nullptr;
  }
  SetMenuDefaultItem(menu, static_cast<UINT>(Action::open), FALSE);
  return menu;
}

Tray::Action Tray::Handle(WPARAM position, LPARAM event) {
  if (state_ != State::registered || HIWORD(event) != icon_.uID ||
      showing_menu_) {
    return Action::none;
  }
  switch (LOWORD(event)) {
    case NIN_SELECT:
    case NIN_KEYSELECT:
      return Action::open;
    case WM_CONTEXTMENU:
      break;
    default:
      return Action::none;
  }

  POINT point{GET_X_LPARAM(position), GET_Y_LPARAM(position)};
  if (point.x == -1 && point.y == -1) {
    NOTIFYICONIDENTIFIER id{sizeof(id), icon_.hWnd, icon_.uID, {}};
    RECT rect{};
    if (SUCCEEDED(Shell_NotifyIconGetRect(&id, &rect))) {
      point = {rect.left, rect.top};
    } else {
      GetCursorPos(&point);
    }
  }

  HMENU menu = CreateMenu();
  if (!menu) return Action::open;
  showing_menu_ = true;
  SetForegroundWindow(icon_.hWnd);
  const UINT flags = TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY |
                     (GetSystemMetrics(SM_MENUDROPALIGNMENT) ? TPM_RIGHTALIGN
                                                            : TPM_LEFTALIGN);
  const int selected = TrackPopupMenuEx(menu, flags, point.x, point.y,
                                        icon_.hWnd, nullptr);
  DestroyMenu(menu);
  PostMessageW(icon_.hWnd, WM_NULL, 0, 0);
  showing_menu_ = false;
  if (!selected && state_ == State::registered) {
    Shell_NotifyIconW(NIM_SETFOCUS, &icon_);
  }
  return static_cast<Action>(selected);
}

}  // namespace rovewire
