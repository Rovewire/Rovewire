use protocol_negotiation::frame::exchange;
use std::io;

fn main() -> io::Result<()> {
    let names: Vec<_> = std::env::args().skip(1).collect();
    let features: Vec<_> = names.iter().map(String::as_str).collect();
    exchange(io::stdin().lock(), io::stdout().lock(), &features)
}
