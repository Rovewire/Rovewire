//! Desktop boot contract. OS handles and child ownership stay in the platform shell.
#![forbid(unsafe_code)]

pub const WINDOWS_ARM64: bool = cfg!(all(windows, target_arch = "aarch64"));
pub const WINDOWS_ARCH: &str = if crate::WINDOWS_ARM64 { "arm64" } else { "x64" };
pub const WINDOWS_MACHINE: u16 = if crate::WINDOWS_ARM64 { 0xaa64 } else { 0x8664 };
pub const INDEX_NAME: &str = if crate::WINDOWS_ARM64 {
    "index-arm64.json"
} else {
    "index.json"
};

// Each architecture has its own immutable catalog, discovery rules and signed updates.
macro_rules! rule {
    ($name:literal) => {{
        #[cfg(all(windows, target_arch = "aarch64"))]
        const RAW: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/rules/arm64/", $name));
        #[cfg(not(all(windows, target_arch = "aarch64")))]
        const RAW: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/rules/", $name));
        RAW
    }};
}
pub const CATALOG: &str = rule!("catalog.json");
#[cfg(all(windows, target_arch = "aarch64"))]
const ADAPTER_LOCK: &str = rule!("adapter-assets.lock.json");
#[cfg(not(all(windows, target_arch = "aarch64")))]
const ADAPTER_LOCK: &str = include_str!("../../adapter-assets.lock.json");

pub mod adapters;
pub mod discovery;
pub mod ipc;
pub mod layout;
pub mod lifecycle;
pub mod platform;

#[cfg(test)]
mod tests;
