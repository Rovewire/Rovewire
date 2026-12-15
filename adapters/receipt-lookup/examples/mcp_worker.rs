//! Local stdio harness for a single enrolled project.test requester.
//! Run against the authorization fixture with one saved submission binding.

mod worker;

use rovewire_receipt_adapter::mcp;
use std::io;
use worker::Worker;

fn main() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [workspace, peer, request, digest] = args.as_slice() else {
        return Err(io::Error::other(
            "expected workspace, peer, request and digest",
        ));
    };
    let source = Worker::new(workspace, peer, request, digest);
    worker::serve(|request| mcp::reply(&source, request))
}
