#include "window.h"

#include <shellapi.h>
#include <utility>

namespace rovewire {

void Window::Data(const Call& call, Result result) {
  const auto args = std::get_if<Map>(call.arguments());
  const int64_t lane = Number(args,"lane"), id = Number(args,"id");
  const auto& method = call.method_name();
  if (lane<0 || lane>=static_cast<int64_t>(pipes_.size()) || id<=0 ||
      args->size() != (method=="begin" ? 3u : 2u)) return result->Error("invalid_argument");
  auto& pipe = pipes_[static_cast<size_t>(lane)];
  if (method=="cancel") {
    pipe.Cancel(id);
    return result->Success();
  }
  if (!attached_ || stopping_) return result->Error("not_connected");
  if (method!="begin" && method!="next") return result->NotImplemented();
  auto sink = std::shared_ptr<flutter::MethodResult<Value>>(std::move(result));
  auto answer = [sink](bool ok,const Pipe::Bytes& chunk) {
    if (ok) sink->Success(Value(chunk));
    else sink->Error("not_connected");
  };
  const auto bytes = std::get_if<Pipe::Bytes>(Field(args,"bytes"));
  const bool accepted = method=="next" ? pipe.Next(id,answer) :
      bytes && pipe.Begin(id,*bytes,answer);
  if (!accepted) sink->Error("invalid_request");
}

Value Window::Pending() const {
  if (pending_.empty()) return Value();
  return Value(Map{{Value("id"),Value(serial_)},{Value("source"),Value(pending_)}});
}

Map Window::State() {
  const auto tray = tray_.state();
  const auto presentation = !IsWindowVisible(owner_) ? "hidden" :
                            IsIconic(owner_) ? "minimized" : "visible";
  const auto phase = stopping_ ? "stopping" : !pending_.empty() ? "deciding" :
                     ready_ ? "ready" : "starting";
  List capabilities{Value("tray"),Value("overlay"),Value("completionNotification"),Value("pickFile"),
                    Value("pickDirectory"),Value("saveFile"),Value("openLink")};
  return {
    {Value("v"),Value(1)}, {Value("epoch"),Value(epoch_)},{Value("seq"),Value(++seq_)},
    {Value("capabilities"),Value(capabilities)},
    {Value("presentation"),Value(presentation)},{Value("locked"),Value(locked_)},
    {Value("maximized"),Value(IsZoomed(owner_)!=FALSE)},
    {Value("tray"),Value(tray==Tray::State::registered ? "registered" :
                         tray==Tray::State::unavailable ? "unavailable" : "absent")},
    {Value("phase"),Value(phase)},{Value("pending"),Pending()},
    {Value("frame"),Value(frame_.Snapshot())}
  };
}

void Window::Emit(const std::string& method, Map fields) {
  if (!attached_) return;
  fields.emplace(Value("epoch"),Value(epoch_));
  control_->InvokeMethod(method,std::make_unique<Value>(std::move(fields)));
}

void Window::Request(const std::string& source) {
  if (stopping_) return;
  if (!pending_.empty()) {
    if (IsWindowVisible(owner_)) SetForegroundWindow(owner_);
    return;
  }
  if (picker_) {
    picker_->Close(HRESULT_FROM_WIN32(ERROR_CANCELLED));
    return;
  }
  ++serial_;
  pending_ = source;
  Emit("closeRequested",{{Value("request"),Pending()}});
  Changed();
}

void Window::Resolve(const Map* args, Result result) {
  const auto action = Text(args,"action");
  if (args->size()!=3 || pending_.empty() || stopping_ || Number(args,"id")!=serial_)
    return result->Error("stale");
  if (action=="exit") {
    if (!SetEvent(launch_.quit)) return result->Error("host_unavailable");
    stopping_ = true;
  } else if (action=="tray" && pending_=="window") {
    if (!tray_.Register()) {
      Changed();
      return result->Error("tray_unavailable");
    }
    ShowWindow(owner_,SW_HIDE);
  } else if (action=="minimize" && pending_=="window" &&
             tray_.state()==Tray::State::unavailable) {
    ShowWindow(owner_,SW_MINIMIZE);
  } else if (action!="cancel") {
    return result->Error("invalid_argument");
  }
  if (!stopping_) pending_.clear();
  result->Success(Value(State()));
}

void Window::Control(const Call& call, Result result) {
  const auto& method = call.method_name();
  const auto args = std::get_if<Map>(call.arguments());
  if (!args) return result->Error("invalid_argument");
  if (method=="attach") {
    if (Number(args,"v")!=1 || args->size()!=1) return result->Error("version_mismatch");
    if (picker_) picker_->Close(HRESULT_FROM_WIN32(ERROR_CANCELLED));
    if (!stopping_ && attached_) pending_.clear();
    ++epoch_;
    attached_=true;
    return result->Success(Value(State()));
  }
  if (!attached_ || Number(args,"epoch")!=epoch_) return result->Error("stale");
  if (method=="getState" && args->size()==1) return result->Success(Value(State()));
  if (method=="detach" && args->size()==1) {
    attached_=false;
    if (picker_) picker_->Close(HRESULT_FROM_WIN32(ERROR_CANCELLED));
    return result->Success();
  }
  if (stopping_) return result->Error("busy");
  if (method=="notifyCompletion") {
    const auto mode = Text(args,"mode");
    if (args->size()!=2 || (mode!="always" && mode!="unfocused"))
      return result->Error("invalid_argument");
    return result->Success(Value(tray_.NotifyCompletion(mode=="unfocused",locked_)));
  }
  if (method=="captionAction") {
    if (args->size()!=2 || !frame_.Invoke(Text(args,"action")))
      return result->Error("invalid_argument");
    return result->Success();
  }
  if (method=="setTitleBar") {
    if (const auto error=frame_.SetTitleBar(args)) return result->Error(error);
    return result->Success(Value(State()));
  }
  if (method=="show" && args->size()==1) {
    Restore();
    return result->Success(Value(State()));
  }
  if (method=="requestExit" && args->size()==1) {
    if (picker_ || (!pending_.empty() && pending_!="settingsExit")) return result->Error("busy");
    Request("settingsExit");
    return result->Success(Pending());
  }
  if (method=="resolveClose") return Resolve(args,std::move(result));
  if (method=="pickFile" || method=="pickDirectory" || method=="saveFile")
    return Pick(method,args,std::move(result));
  if (method=="cancelPick" && args->size()==2) {
    if (!picker_ || Number(args,"id")!=picker_id_) return result->Error("stale");
    picker_->Close(HRESULT_FROM_WIN32(ERROR_CANCELLED));
    return result->Success();
  }
  if (method=="openLink" && args->size()==2) {
    const auto url = Text(args,"url");
    if ((url.rfind("https://",0)!=0 && url.rfind("http://",0)!=0) ||
        url.size()>8192 || url.find_first_not_of(
          "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
          "-._~:/?#[]@!$&'()*+,;=%")!=std::string::npos) return result->Error("denied");
    const std::wstring wide(url.begin(),url.end());
    if (reinterpret_cast<INT_PTR>(ShellExecuteW(owner_,L"open",wide.c_str(),
        nullptr,nullptr,SW_SHOWNORMAL))<=32) return result->Error("denied");
    return result->Success();
  }
  result->NotImplemented();
}

void Window::Pick(const std::string& method, const Map* args, Result result) {
  if (!pending_.empty() || picker_) return result->Error("busy");
  const auto id = Number(args,"id");
  const bool saving = method=="saveFile";
  if (id<=picker_id_ || args->size()!=(saving ? 3u : 2u)) return result->Error("invalid_argument");
  picker_id_ = id;
  const auto cls = saving ? CLSID_FileSaveDialog : CLSID_FileOpenDialog;
  if (FAILED(CoCreateInstance(cls,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&picker_))))
    return result->Error("picker_failed");
  DWORD flags = FOS_FORCEFILESYSTEM|FOS_PATHMUSTEXIST|FOS_NOCHANGEDIR|FOS_DONTADDTORECENT;
  if (method=="pickDirectory") flags|=FOS_PICKFOLDERS;
  flags |= saving ? FOS_OVERWRITEPROMPT : FOS_FILEMUSTEXIST;
  if (saving) {
    const auto name = Text(args,"name");
    if (!name.empty() && name.size()<512 && name.find_first_of("\\/:*?\"<>|")==name.npos) {
      wchar_t converted[512]{};
      if (MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,name.c_str(),-1,converted,512))
        picker_->SetFileName(converted);
    }
  }
  HRESULT hr = picker_->SetOptions(flags);
  if (SUCCEEDED(hr)) hr=picker_->Show(owner_);
  IShellItem* item = nullptr;
  PWSTR path = nullptr;
  if (SUCCEEDED(hr)) hr=picker_->GetResult(&item);
  if (SUCCEEDED(hr)) hr=item->GetDisplayName(SIGDN_FILESYSPATH,&path);
  if (item) item->Release();
  picker_->Release();
  picker_=nullptr;
  if (hr==HRESULT_FROM_WIN32(ERROR_CANCELLED)) return result->Success();
  if (FAILED(hr) || !path) return result->Error("picker_failed");
  const int size = WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,path,-1,nullptr,0,nullptr,nullptr);
  std::string out(size,'\0');
  if (size) WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,path,-1,out.data(),size,nullptr,nullptr);
  CoTaskMemFree(path);
  if (size<2) return result->Error("picker_failed");
  out.pop_back();
  result->Success(Value(std::move(out)));
}

}  // namespace rovewire
