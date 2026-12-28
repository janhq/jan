//! Writes the sidecar tests' generated model to the given path, for a caller
//! that needs a real GGUF without a download:
//!
//!   cargo run --example tiny-gguf -- /tmp/tiny.gguf

#[path = "../tests/support/mod.rs"]
mod support;

fn main() {
    let Some(path) = std::env::args_os().nth(1) else {
        eprintln!("usage: tiny-gguf <output.gguf>");
        std::process::exit(2);
    };
    support::write_tiny_gguf(path.as_ref());
}
