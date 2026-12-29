#include "window.h"

#include <wtsapi32.h>

#include <algorithm>

#include "flutter/generated_plugin_registrant.h"

namespace rovewire {
namespace {
constexpr UINT kFirstFrame = WM_APP+41;
constexpr UINT kChange = WM_APP+42;
}  // namespace

Window::Window(HWND owner, Launch& launch)
    : owner_(owner),launch_(launch),frame_(owner),tray_(owner) {}

Window::~Window() {
  WTSUnRegisterSessionNotification(owner_);
  tray_.Remove();
  frame_.Detach();
  if (control_) control_->SetMethodCallHandler(nullptr);
  if (data_) data_->SetMethodCallHandler(nullptr);
  SetWindowLongPtrW(owner_,GWLP_USERDATA,0);
}

bool Window::Start(const std::wstring& resources) {
  SetWindowLongPtrW(owner_,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(this));
  for (size_t i=0;i<pipes_.size();++i) {
    if (!pipes_[i].Open(launch_,i)) return false;
  }
  WTSRegisterSessionNotification(owner_,NOTIFY_FOR_THIS_SESSION);
  RECT rect{};
  GetClientRect(owner_,&rect);
  flutter::DartProject project(resources);
  // Use GPU-backed Skia to keep the Windows first-frame and idle
  // memory footprint stable on integrated graphics.
  project.set_impeller_switch(flutter::ImpellerSwitch::Disabled);
  flutter_ = std::make_unique<flutter::FlutterViewController>(
      rect.right,rect.bottom,project);
  auto* engine = flutter_->engine();
  if (!engine || !flutter_->view()) return false;
  RegisterPlugins(engine);
  auto codec = &flutter::StandardMethodCodec::GetInstance();
  control_ = std::make_unique<Channel>(engine->messenger(),"rovewire/window.v1",codec);
  data_ = std::make_unique<Channel>(engine->messenger(),"rovewire/data.v1",codec);
  control_->SetMethodCallHandler([this](const Call& call,Result result) {
    Control(call,std::move(result));
  });
  data_->SetMethodCallHandler([this](const Call& call,Result result) {
    Data(call,std::move(result));
  });
  frame_.Attach(flutter_->view()->GetNativeWindow());
  engine->SetNextFrameCallback([owner=owner_] { PostMessageW(owner,kFirstFrame,0,0); });
  flutter_->ForceRedraw();
  return true;
}

void Window::Changed() {
  if (change_queued_ || !attached_) return;
  change_queued_ = PostMessageW(owner_,kChange,0,0)!=0;
}

void Window::Restore() {
  if (!ready_) {
    focus_after_show_ = true;
    return;
  }
  if (stopping_) return;
  if (!MonitorFromWindow(owner_,MONITOR_DEFAULTTONULL)) {
    RECT area{};
    if (SystemParametersInfoW(SPI_GETWORKAREA,0,&area,0))
      SetWindowPos(owner_,nullptr,area.left,area.top,0,0,SWP_NOZORDER|SWP_NOSIZE);
  }
  ShowWindow(owner_, IsIconic(owner_) ? SW_RESTORE : SW_SHOW);
  if (tray_.state() == Tray::State::unavailable) tray_.Register();
  SetForegroundWindow(owner_);
  if (flutter_ && flutter_->view()) SetFocus(flutter_->view()->GetNativeWindow());
  frame_.Measure();
  Changed();
}

LRESULT Window::Message(UINT message, WPARAM w, LPARAM l) {
  if (tray_.IsRestart(message)) {
    if (!tray_.Recreate() && !IsWindowVisible(owner_)) Restore();
    Changed();
    return 0;
  }
  switch (message) {
    case kFirstFrame:
      if (!ready_) {
        ready_ = true;
        tray_.Register();
        ShowWindow(owner_,SW_SHOWNORMAL);
        if (focus_after_show_) Restore();
        frame_.Measure();
        Changed();
        SetEvent(launch_.ready);
      }
      return 0;
    case kChange:
      change_queued_ = false;
      Emit("stateChanged",{{Value("state"),Value(State())}});
      return 0;
    case Buttons::kChanged:
      Emit("captionChanged",{{Value("hover"),Value(Buttons::Name(static_cast<int>(w)))},
                             {Value("pressed"),Value(Buttons::Name(static_cast<int>(l)))}});
      return 0;
    case WM_CLOSE:
      Request("window");
      return 0;
    case Tray::kMessage:
      switch (tray_.Handle(w,l)) {
        case Tray::Action::open: Restore(); break;
        case Tray::Action::settings:
          Restore();
          Emit("openSettings");
          break;
        case Tray::Action::exit:
          Request("trayExit");
          break;
        default:
          break;
      }
      return 0;
    case WM_WTSSESSION_CHANGE:
      if (w == WTS_SESSION_LOCK || w == WTS_SESSION_UNLOCK) {
        locked_ = w == WTS_SESSION_LOCK;
        Changed();
      }
      return 0;
    case WM_QUERYENDSESSION:
      Emit("sessionEnding",{{Value("phase"),Value("query")}});
      return TRUE;
    case WM_ENDSESSION:
      Emit("sessionEnding",{{Value("phase"),Value(w?"ending":"cancelled")}});
      if (w && !stopping_) {
        stopping_=true;
        SetEvent(launch_.quit);
      }
      return 0;
    case WM_DPICHANGED: {
      const auto r = reinterpret_cast<RECT*>(l);
      SetWindowPos(owner_,nullptr,r->left,r->top,r->right-r->left,r->bottom-r->top,
                   SWP_NOZORDER|SWP_NOACTIVATE);
      frame_.Measure();
      Changed();
      break;
    }
    case WM_SIZE:
    case WM_SHOWWINDOW:
    case WM_SETTINGCHANGE:
    case WM_DWMCOMPOSITIONCHANGED:
    case WM_DISPLAYCHANGE:
    case WM_THEMECHANGED:
    case WM_EXITSIZEMOVE:
      frame_.Measure();
      Changed();
      break;
    case WM_SETFOCUS:
      if (flutter_ && flutter_->view()) SetFocus(flutter_->view()->GetNativeWindow());
      break;
    case WM_FONTCHANGE:
      if (flutter_ && flutter_->engine()) flutter_->engine()->ReloadSystemFonts();
      break;
    case WM_DESTROY:
      PostQuitMessage(1);
      return 0;
    default:
      break;
  }
  if (auto result=frame_.Handle(message,w,l)) return *result;
  if (flutter_ && flutter_->engine()) {
    const auto result=flutter_->HandleTopLevelWindowProc(owner_,message,w,l);
    if (result) return *result;
  }
  return DefWindowProcW(owner_,message,w,l);
}

int Window::Run() {
  std::array<HANDLE,Pipe::kCount+2> handles{launch_.done,launch_.wake};
  for (size_t i=0;i<pipes_.size();++i) handles[i+2]=pipes_[i].event();
  constexpr auto count = static_cast<DWORD>(Pipe::kCount+2);
  while (true) {
    const auto event = MsgWaitForMultipleObjectsEx(count,handles.data(),INFINITE,
                                                  QS_ALLINPUT,MWMO_INPUTAVAILABLE);
    if (event==WAIT_FAILED) return 1;
    if (event==WAIT_OBJECT_0) {
      if (stopping_) {
        Emit("exitResult",{{Value("id"),Value(serial_)},{Value("status"),Value("completed")}});
      }
      return 0;
    }
    if (event==1) Restore();
    if (event>=2 && event<count) pipes_[event-2].Complete();
    // Give both the render loop and pipe completions a turn under load.
    MSG msg{};
    for (int i=0;i<32 && PeekMessageW(&msg,nullptr,0,0,PM_REMOVE);++i) {
      if (msg.message==WM_QUIT) return static_cast<int>(msg.wParam);
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
  }
}

}  // namespace rovewire
