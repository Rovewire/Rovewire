//! Desktop boot contract. OS handles and child ownership stay in the platform shell.
#![forbid(unsafe_code)]

pub mod adapters;
pub mod discovery;
pub mod ipc;
pub mod layout;
pub mod lifecycle;
pub mod platform;

#[cfg(test)]
mod tests;
