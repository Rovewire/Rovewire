# Android Node-API loading probe

The addon registers a JavaScript callback that reads the runtime Node-API
version through the native interface. The x86_64 fixture uses no C library
functions. On an x86_64 Linux build host with Node development headers:

```sh
cc -Wall -Wextra -Werror -fPIC -shared -nostdlib -I/usr/include/node runtime_version.c -o runtime_version.node
readelf -d runtime_version.node
nm -D --undefined-only runtime_version.node
```

The tested ELF had no shared-library dependencies and five imported Node-API
symbols. In the DSH app's private cache on an x86_64 Android emulator, the
bundled Node v24.18.0 loaded it with CommonJS require. Calling
`runtimeVersion()` returned the integer 10, matching `process.versions.napi`.
The process ran under the app UID with the engine library search path.

This establishes the native module loading boundary for that runtime and ABI.
A network core adds native dependencies, asynchronous work and plugin disposal
requirements. Loading from an installed plugin package, releasing resources on
disable, and ARM64 execution require their own measurements.

## Native socket ownership

The socket fixture binds an IPv4 loopback UDP descriptor in native code.
The Cordis plugin adopts it into a Node UDP handle and registers its close
callback with the plugin fiber. Run the host Node with `cordis-socket.mjs`,
the installed Cordis module entry as its argument, and `loopback_socket.node`
in the same directory as the script.

On the x86_64 emulator the dependency-free link failed at load time with an
unresolved socket symbol. Linking against the emulator's Bionic libc added
a DT_NEEDED entry for libc.so. The resulting addon loaded under the app UID.
Cordis 4.1.0 returned a datagram, a competing bind reported EADDRINUSE, and
the same process rebound the original port after awaiting fiber disposal.
This run used an isolated Cordis context in the installed Node runtime.
