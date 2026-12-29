#include "window.h"

#include <algorithm>
#include <filesystem>
#include <memory>

namespace {

LRESULT CALLBACK Proc(HWND hwnd, UINT message, WPARAM w, LPARAM l) {
  auto window = reinterpret_cast<rovewire::Window*>(GetWindowLongPtrW(hwnd,GWLP_USERDATA));
  return window ? window->Message(message,w,l) : DefWindowProcW(hwnd,message,w,l);
}

int Run(HINSTANCE instance, rovewire::Launch& launch) {
  WNDCLASSEXW cls{sizeof(cls)};
  cls.lpfnWndProc = Proc;
  cls.hInstance = instance;
  cls.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
  cls.hCursor = LoadCursorW(nullptr,IDC_ARROW);
  cls.hIcon = LoadIconW(instance,MAKEINTRESOURCEW(1));
  cls.hIconSm = static_cast<HICON>(LoadImageW(instance, MAKEINTRESOURCEW(1),
      IMAGE_ICON,GetSystemMetrics(SM_CXSMICON),GetSystemMetrics(SM_CYSMICON),LR_SHARED));
  cls.lpszClassName=L"Rovewire.Workbench";
  if (!RegisterClassExW(&cls)) return 1;

  RECT area{};
  if (!SystemParametersInfoW(SPI_GETWORKAREA,0,&area,0)) return 1;
  const UINT dpi=GetDpiForSystem();
  RECT size{0,0,MulDiv(1200,dpi,96),MulDiv(760,dpi,96)};
  AdjustWindowRectExForDpi(&size,WS_OVERLAPPEDWINDOW,FALSE,0,dpi);
  const LONG width=std::min(size.right-size.left,area.right-area.left);
  const LONG height=std::min(size.bottom-size.top,area.bottom-area.top);
  HWND owner=CreateWindowExW(0,cls.lpszClassName,L"Rovewire",
      WS_OVERLAPPEDWINDOW|WS_CLIPCHILDREN,
      area.left+(area.right-area.left-width)/2,area.top+(area.bottom-area.top-height)/2,
      width,height,nullptr,nullptr,instance,nullptr);
  if (!owner) return 1;

  std::wstring path(32768,L'\0');
  DWORD n = GetModuleFileNameW(nullptr,path.data(),static_cast<DWORD>(path.size()));
  if (n==0 || n>=path.size()) return 1;
  path.resize(n);
  const auto resources=std::filesystem::path(path).parent_path()/L"data";
  int status=1;
  {
    rovewire::Window window(owner,launch);
    if (window.Start(resources.wstring())) status=window.Run();
  }
  DestroyWindow(owner);
  UnregisterClassW(cls.lpszClassName,instance);
  return status;
}

}  // namespace

int APIENTRY wWinMain(HINSTANCE instance,HINSTANCE,wchar_t*,int) {
  rovewire::Launch launch;
  if (!launch.Read()) return 1;
  if (FAILED(CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED))) return 1;
  const int status=Run(instance,launch);
  CoUninitialize();
  return status;
}
