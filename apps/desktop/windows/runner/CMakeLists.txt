cmake_minimum_required(VERSION 3.14)
set(PINS "${CMAKE_CURRENT_SOURCE_DIR}/../../shared/launcher/rules/catalog.json")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${PINS}")
file(READ "${PINS}" RULES)
string(REGEX MATCH "\"catalog_version\"[ \t]*:[ \t]*\"([0-9.]+)\"" VERSION_FIELD "${RULES}")
set(VERSION "${CMAKE_MATCH_1}")
if(NOT VERSION MATCHES "^([0-9]+)\\.([0-9]+)\\.([0-9]+)\\.[0-9]+\\.[0-9]+\\.[0-9]+$")
  message(FATAL_ERROR "Missing desktop release version")
endif()
set(BASE "${CMAKE_MATCH_1},${CMAKE_MATCH_2},${CMAKE_MATCH_3}")
configure_file(version.rc.in "${CMAKE_CURRENT_BINARY_DIR}/version.rc" @ONLY)

add_executable(${BINARY_NAME} WIN32
  main.cpp launch.cpp window.cpp control.cpp frame.cpp buttons.cpp pipe.cpp tray.cpp
  icon.rc "${CMAKE_CURRENT_BINARY_DIR}/version.rc"
  "${FLUTTER_MANAGED_DIR}/generated_plugin_registrant.cc"
)
apply_standard_settings(${BINARY_NAME})
target_compile_definitions(${BINARY_NAME} PRIVATE NOMINMAX WINVER=0x0A00 _WIN32_WINNT=0x0A00)
# Embed the per-monitor DPI and asInvoker manifest directly in the resources.
target_link_options(${BINARY_NAME} PRIVATE /MANIFEST:NO)
target_include_directories(${BINARY_NAME} PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}" "${CMAKE_SOURCE_DIR}" "../src/native")
target_link_libraries(${BINARY_NAME} PRIVATE flutter flutter_wrapper_app
  dwmapi shell32 comctl32 advapi32 wtsapi32 ole32)
add_dependencies(${BINARY_NAME} flutter_assemble)
