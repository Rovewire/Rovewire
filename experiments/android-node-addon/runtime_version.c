#include <node_api.h>

static napi_value runtime_version(napi_env env, napi_callback_info info) {
    uint32_t version;
    napi_value result;
    (void)info;
    if (napi_get_version(env, &version) != napi_ok ||
        napi_create_uint32(env, version, &result) != napi_ok) {
        napi_throw_error(env, NULL, "Cannot read the runtime Node-API version");
        return NULL;
    }
    return result;
}

NAPI_MODULE_INIT() {
    napi_value callback;
    if (napi_create_function(env, "runtimeVersion", NAPI_AUTO_LENGTH,
                             runtime_version, NULL, &callback) != napi_ok ||
        napi_set_named_property(env, exports, "runtimeVersion", callback) != napi_ok) {
        napi_throw_error(env, NULL, "Cannot register the runtime version probe");
        return NULL;
    }
    return exports;
}
