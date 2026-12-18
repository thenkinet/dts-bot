// Deploy-button demo (harmless): a tiny Rust program that answers "I am alive" on port 8080.
// No trading code, no exchange connection, no key. It only says whether the deploy step handed it a
// secret (yes/no), never the secret itself. Its job is to prove that one click can build and start a
// Rust container in the client's own Cloudflare account.
use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::{SystemTime, UNIX_EPOCH};

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

fn main() {
    let started = now_ms();
    let key_set = std::env::var("DEMO_KEY_SET").unwrap_or_else(|_| "no".into());
    let listener = TcpListener::bind("0.0.0.0:8080").expect("port 8080");
    for stream in listener.incoming() {
        let Ok(mut s) = stream else { continue };
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf);
        let body = format!(
            "{{\"ok\":true,\"program\":\"demo-engine (Rust)\",\"up_ms\":{},\"secret_received\":\"{}\",\"trading\":false}}",
            now_ms() - started,
            if key_set == "yes" { "yes" } else { "no" }
        );
        let resp = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = s.write_all(resp.as_bytes());
    }
}
