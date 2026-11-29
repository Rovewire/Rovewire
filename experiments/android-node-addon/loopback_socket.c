#include <arpa/inet.h>
#include <node_api.h>
#include <sys/socket.h>
#include <unistd.h>

// Ownership passes to the caller, which adopts the descriptor into a UDP handle.
static napi_value bind_loopback(napi_env env, napi_callback_info info) {
    (void)info;
    struct sockaddr_in address = {
        .sin_family = AF_INET,
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0 || bind(fd, (struct sockaddr *)&address, sizeof(address)) != 0) {
        if (fd >= 0) close(fd);
        napi_throw_error(env, NULL, "Cannot bind the loopback socket");
        return NULL;
    }
    napi_value result;
    if (napi_create_int32(env, fd, &result) != napi_ok) {
        close(fd);
        napi_throw_error(env, NULL, "Cannot return the socket descriptor");
        return NULL;
    }
    return result;
}

NAPI_MODULE_INIT() {
    napi_value function;
    (void)exports;
    if (napi_create_function(env, "bindLoopback", NAPI_AUTO_LENGTH,
                             bind_loopback, NULL, &function) != napi_ok) {
        napi_throw_error(env, NULL, "Cannot register the UDP probe");
        return NULL;
    }
    return function;
}
