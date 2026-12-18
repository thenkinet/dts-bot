//! feed.rs: Paradex's live WebSocket, read-only. Subscribing is the only thing ever sent: there is no
//! login, no key and no order message anywhere in this program.
//!
//! The same connection rules as src/paradex-ws.js and the stability container: public channels come
//! only in Paradex's binary format (SBE); an open socket silent for 15 s is treated as dead and
//! reopened; a socket still connecting after 10 s is dropped and tried again, with a growing pause.

use crate::engine::Engine;
use crate::now_ms;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

pub const URL: &str = "wss://ws.api.prod.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=1";
const QUIET: Duration = Duration::from_secs(15);
const HANDSHAKE: Duration = Duration::from_secs(10);
const RETRY_MS: [u64; 5] = [250, 1000, 2000, 4000, 8000];

/// The channels for one market. book "snapshot@15@50ms" = the top 15 levels, at most every 50 ms
/// (Paradex's fastest); BBO on every change.
pub fn channels(market: &str) -> Vec<String> {
    vec![
        format!("bbo.{market}"),
        format!("order_book.{market}.snapshot@15@50ms"),
        format!("trades.{market}"),
        format!("markets_summary.{market}"),
    ]
}

/// Optional recording of every binary frame (for the replay check): 8 bytes arrival time (f64 ms,
/// little-endian), 4 bytes length, then the frame.
pub type Recorder = Arc<Mutex<Option<std::io::BufWriter<std::fs::File>>>>;

pub async fn run(url: String, state: Arc<Mutex<Engine>>, rec: Recorder) {
    let mut tries = 0usize;
    loop {
        let why = once(&url, &state, &rec, &mut tries).await;
        {
            let mut e = state.lock().unwrap();
            e.feed.connected = false;
            e.feed.last_error = Some(why);
        }
        let wait = RETRY_MS[tries.min(RETRY_MS.len() - 1)];
        tries += 1;
        tokio::time::sleep(Duration::from_millis(wait)).await;
    }
}

/// One connection, from opening to its end. Returns why it ended.
async fn once(url: &str, state: &Arc<Mutex<Engine>>, rec: &Recorder, tries: &mut usize) -> String {
    let ws = match tokio::time::timeout(HANDSHAKE, tokio_tungstenite::connect_async(url)).await {
        Err(_) => return "no handshake in 10 s".into(),
        Ok(Err(e)) => return format!("connect: {}", short(&e.to_string())),
        Ok(Ok((ws, _))) => ws,
    };
    let (mut tx, mut rx) = ws.split();
    let market = state.lock().unwrap().market.clone();
    let chans = channels(&market);
    {
        let mut e = state.lock().unwrap();
        e.feed.open();
        e.feed.subs = chans.iter().map(|c| (c.clone(), "no answer yet".to_string())).collect();
    }
    for (i, ch) in chans.iter().enumerate() {
        let m = json!({ "jsonrpc": "2.0", "method": "subscribe", "params": { "channel": ch }, "id": i + 1 });
        if let Err(e) = tx.send(Message::Text(m.to_string().into())).await {
            return format!("send failed: {}", short(&e.to_string()));
        }
    }
    // Gemini review: only market data (binary frames) and Paradex's answers (text) count as "alive"; pings
    // alone do not, so a feed whose data stopped while pings go on is still reopened after 15 s.
    let mut last_data = tokio::time::Instant::now();
    let mut got_data = false;
    loop {
        let msg = match tokio::time::timeout_at(last_data + QUIET, rx.next()).await {
            Err(_) => return "silent 15 s".into(),
            Ok(None) => return "closed".into(),
            Ok(Some(Err(e))) => return format!("socket: {}", short(&e.to_string())),
            Ok(Some(Ok(m))) => m,
        };
        let at = now_ms();
        if matches!(msg, Message::Binary(_) | Message::Text(_)) {
            last_data = tokio::time::Instant::now();
            if !got_data {
                // Gemini review: the pause between tries starts again from 0.25 s only once data really flows,
                // so a server that accepts and drops us at once is retried slower and slower (up to 8 s).
                got_data = true;
                *tries = 0;
            }
        }
        match msg {
            Message::Binary(b) => {
                state.lock().unwrap().on_frame(&b, at);
                if let Some(w) = rec.lock().unwrap().as_mut() {
                    let _ = w.write_all(&at.to_le_bytes()).and_then(|_| w.write_all(&(b.len() as u32).to_le_bytes())).and_then(|_| w.write_all(&b));
                }
            }
            Message::Text(t) => {
                let mut e = state.lock().unwrap();
                e.feed.message(at);
                if let Ok(v) = serde_json::from_str::<Value>(&t) {
                    if let Some(id) = v.get("id").and_then(|x| x.as_u64()) {
                        if let Some(ch) = (id as usize).checked_sub(1).and_then(|i| chans.get(i)) {
                            let answer = match v.get("error") {
                                Some(err) => format!("refused: {}", short(&err.to_string())),
                                None => "ok".into(),
                            };
                            e.feed.subs.insert(ch.clone(), answer);
                        }
                    }
                }
            }
            // Gemini review: the library queues the answer to a ping; push it out now rather than with the next send.
            Message::Ping(_) => {
                if let Err(e) = tx.flush().await {
                    return format!("pong failed: {}", short(&e.to_string()));
                }
            }
            Message::Close(c) => return format!("closed {}", c.map(|c| u16::from(c.code)).unwrap_or(0)),
            _ => {}
        }
    }
}

fn short(s: &str) -> String {
    s.chars().take(120).collect()
}
