#pragma once

#include <flutter/method_channel.h>
#include <flutter/standard_method_codec.h>

#include <cmath>

namespace rovewire {
using Value = flutter::EncodableValue;
using Map = flutter::EncodableMap;
using List = flutter::EncodableList;
using Call = flutter::MethodCall<Value>;
using Channel = flutter::MethodChannel<Value>;
using Result = std::unique_ptr<flutter::MethodResult<Value>>;

inline const Value* Field(const Map* args, const char* key) {
  if (!args) return nullptr;
  const auto it = args->find(Value(key));
  return it == args->end() ? nullptr : &it->second;
}

inline int64_t Number(const Map* args, const char* key) {
  const auto v = Field(args,key);
  if (!v) return -1;
  if (const auto n = std::get_if<int32_t>(v)) return *n;
  if (const auto n = std::get_if<int64_t>(v)) return *n;
  return -1;
}

inline double Coordinate(const Map* args, const char* key) {
  const auto v = std::get_if<double>(Field(args,key));
  return (v && std::isfinite(*v)) ? *v : -1;
}

inline std::string Text(const Map* args, const char* key) {
  const auto s = std::get_if<std::string>(Field(args,key));
  return s ? *s : "";
}
}  // namespace rovewire
