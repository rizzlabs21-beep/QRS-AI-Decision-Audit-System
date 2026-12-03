//! `qrs-verify`: reads one JSON request on stdin and writes one JSON result on stdout.
//! Exit code 0 on success, 2 on unreadable input.

use std::io::{self, Read, Write};

fn main() {
    let mut buf = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut buf) {
        eprintln!("qrs-verify: cannot read input: {e}");
        std::process::exit(2);
    }
    let input: serde_json::Value = match serde_json::from_str(&buf) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("qrs-verify: input is not valid JSON: {e}");
            std::process::exit(2);
        }
    };
    let out = qrs_verifier::run(&input);
    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "{out}");
}
