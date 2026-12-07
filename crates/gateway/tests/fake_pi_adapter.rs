//! Test-only fake `pi-rovewire serve` process.
//!
//! When the supervisor spawns this target with `ROVEWIRE_FAKE_PI_ADAPTER_ADDRESS`
//! set, it records its full argv and serves the configured loopback address.
//! Cargo also runs this target directly; without the environment it is a no-op.

use std::io::Write;
use std::net::TcpListener;
use std::time::{Duration, Instant};

fn main() {
    let Ok(address) = std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_ADDRESS") else {
        return;
    };
    if let Ok(path) = std::env::var("ROVEWIRE_FAKE_PI_ADAPTER_ARGV_FILE") {
        let argv: Vec<String> = std::env::args_os()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect();
        let encoded = serde_json::to_vec(&argv).expect("encode fake adapter argv");
        std::fs::File::create(path)
            .and_then(|mut file| file.write_all(&encoded))
            .expect("record fake adapter argv");
    }
    let listener = TcpListener::bind(&address).expect("fake Pi adapter address");
    listener.set_nonblocking(true).unwrap();
    let started = Instant::now();
    loop {
        if started.elapsed() > Duration::from_secs(60) {
            return;
        }
        match listener.accept() {
            Ok((stream, _)) => drop(stream),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return,
        }
    }
}
