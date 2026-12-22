//! dts-engine: the first portable Rust execution engine, READ-ONLY.
//!
//! One program, one container image, that runs unchanged on a Cloudflare Container and on a small
//! AWS Tokyo server. It reads Paradex's live market data (best bid/ask, order book, trades, market
//! summary), keeps the book, computes the VAMP fair price and shows it all on a status page, every
//! step stamped to the millisecond. It has no key, no login and no code that could place, change or
//! cancel an order.
//!
//! Modules (the quantpylib design, our own code): sbe (decode) -> lob (book) / trades -> fair (VAMP),
//! called by engine.rs; feed.rs holds the live connection; this file wires them and serves the page.
//!
//! Settings (environment, all optional): PORT (8080), MARKET (BTC-USD-PERP), DEPTH_USD (25000),
//! HOST_KIND (a label shown on the page: cloudflare / aws / local), PARADEX_WS (the address),
//! RECORD_FILE (save every frame, for the replay check), RUN_SECONDS (stop after, for tests).
//!
//! Also: `dts-engine replay <file>` reads a recording and prints one line per book message
//! (best bid/ask and fair price), for the check against the JavaScript engine (parity.mjs).

mod engine;
mod fair;
mod feed;
mod lob;
mod rtt;
mod sbe;
mod stats;
mod trades;

use engine::Engine;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const VERSION: &str = "PR #231";

/// Our clock, in milliseconds since 1970 (with the microseconds as a fraction).
pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

fn env(k: &str, d: &str) -> String {
    std::env::var(k).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| d.to_string())
}

#[allow(deprecated)] // ring has no post-quantum key exchange yet; fine for market data, revisit before keys travel
fn main() {
    // One crypto library for every TLS connection (ring: pure, builds anywhere, no C toolchain needed).
    let _ = tokio_rustls::rustls::crypto::ring::default_provider().install_default();
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(|s| s.as_str()) == Some("replay") {
        let Some(path) = args.get(2) else { eprintln!("usage: dts-engine replay <file>"); std::process::exit(2) };
        std::process::exit(replay(path, &env("MARKET", "BTC-USD-PERP"), env("DEPTH_USD", "25000").parse().unwrap_or(25_000.0)));
    }
    // One thread: the feed, the book and the page share it, so nothing waits on a lock held elsewhere.
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
    rt.block_on(serve());
}

/// Process-wide facts for the status page.
struct Process {
    boot_id: String,
    started_ms: f64,
    started: std::time::Instant,
    host_kind: String,
    where_: Mutex<Option<String>>,
    lag_last_min_ms: Mutex<(f64, f64, f64, u64)>, // (this minute's worst, last minute's worst, worst ever, delays over 1 s)
    rtt: Arc<Mutex<rtt::Rtt>>,                     // PR #231: distance to Paradex, every 5 min
    cpu: Mutex<CpuWatch>,                          // PR #231: CPU used (what the host bills)
}

/// CPU time this program used, from Linux (/proc/self/stat), so the status page can say what share of one
/// core it takes: since the start and over the last 10 minutes (PR #231).
#[derive(Default)]
struct CpuWatch { mark: Option<(std::time::Instant, f64)>, last10: Option<f64> }

/// CPU seconds used so far (user + system), or None outside Linux.
fn cpu_secs() -> Option<f64> {
    let s = std::fs::read_to_string("/proc/self/stat").ok()?;
    // the command name can hold spaces: count the fields after its closing bracket
    let rest = &s[s.rfind(')')? + 2..];
    let f: Vec<&str> = rest.split_whitespace().collect();
    let (ut, st): (f64, f64) = (f.get(11)?.parse().ok()?, f.get(12)?.parse().ok()?);
    Some((ut + st) / 100.0) // clock ticks: 100 per second on Linux
}

async fn serve() {
    let market = env("MARKET", "BTC-USD-PERP");
    let depth: f64 = env("DEPTH_USD", "25000").parse().unwrap_or(25_000.0);
    let port = env("PORT", "8080");
    let state = Arc::new(Mutex::new(Engine::new(&market, depth)));
    let proc_ = Arc::new(Process {
        boot_id: format!("{:x}-{:x}", now_ms() as u64, std::process::id()),
        started_ms: now_ms(),
        started: std::time::Instant::now(),
        host_kind: env("HOST_KIND", "unknown"),
        where_: Mutex::new(None),
        lag_last_min_ms: Mutex::new((0.0, 0.0, 0.0, 0)),
        rtt: Arc::new(Mutex::new(rtt::Rtt::default())),
        cpu: Mutex::new(CpuWatch::default()),
    });
    // PR #231: distance to Paradex (a public clock request, read-only), and CPU use every 10 minutes.
    if std::env::var("RTT_OFF").is_err() { tokio::spawn(rtt::run(proc_.rtt.clone())); }
    {
        let p = proc_.clone();
        tokio::spawn(async move {
            loop {
                let now = std::time::Instant::now();
                if let Some(c) = cpu_secs() {
                    let mut w = p.cpu.lock().unwrap();
                    if let Some((t, c0)) = w.mark { w.last10 = Some((c - c0) / (now - t).as_secs_f64().max(1.0) * 100.0); }
                    w.mark = Some((now, c));
                }
                tokio::time::sleep(Duration::from_secs(600)).await;
            }
        });
    }

    let rec: feed::Recorder = Arc::new(Mutex::new(std::env::var("RECORD_FILE").ok().filter(|p| !p.is_empty()).map(|p| {
        std::io::BufWriter::new(std::fs::File::create(p).expect("RECORD_FILE: cannot create"))
    })));
    tokio::spawn(feed::run(env("PARADEX_WS", feed::URL), state.clone(), rec.clone()));

    // Heartbeat: a 100 ms timer; its worst delay shows a frozen or throttled host (as in the stability test).
    {
        let p = proc_.clone();
        tokio::spawn(async move {
            // Gemini review: a clock that never jumps (a wall-clock correction would look like a freeze)
            let mut tick = std::time::Instant::now();
            let mut minute = 0.0f64;
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let now = std::time::Instant::now();
                let lag = ((now - tick).as_secs_f64() * 1000.0 - 100.0).max(0.0);
                tick = now;
                minute += 100.0 + lag;
                let n = minute;
                let mut l = p.lag_last_min_ms.lock().unwrap();
                l.0 = l.0.max(lag);
                l.2 = l.2.max(lag);
                if lag > 1000.0 { l.3 += 1; }
                if n >= 60_000.0 { l.1 = l.0; l.0 = 0.0; minute = 0.0; }
            }
        });
    }
    // Where this machine is, as Cloudflare sees it (colo = nearest Cloudflare site, loc = country), every 10 min.
    {
        let p = proc_.clone();
        tokio::spawn(async move {
            loop {
                if let Some(w) = where_am_i().await { *p.where_.lock().unwrap() = Some(w); }
                tokio::time::sleep(Duration::from_secs(600)).await;
            }
        });
    }
    if let Some(secs) = std::env::var("RUN_SECONDS").ok().and_then(|s| s.parse::<u64>().ok()) {
        let (s, p, r) = (state.clone(), proc_.clone(), rec.clone());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(secs)).await;
            if let Some(w) = r.lock().unwrap().as_mut() { use std::io::Write; let _ = w.flush(); }
            println!("{}", status(&s, &p));
            std::process::exit(0);
        });
    }
    let rec_stop = rec.clone();
    tokio::spawn(async move {
        // PID 1 in a container: stop at once when asked (the stability test's lesson, PR #158).
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signal");
        tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
        // Gemini review: a test recording is saved whole before stopping
        if let Some(w) = rec_stop.lock().unwrap().as_mut() { use std::io::Write; let _ = w.flush(); }
        std::process::exit(0);
    });

    let listener = tokio::net::TcpListener::bind(format!("0.0.0.0:{port}")).await.expect("port");
    eprintln!("dts-engine {VERSION} read-only, market {market}, status on :{port}/status");
    loop {
        let Ok((mut sock, _)) = listener.accept().await else { continue };
        let (s, p) = (state.clone(), proc_.clone());
        tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            let n = match tokio::time::timeout(Duration::from_secs(5), sock.read(&mut buf)).await { Ok(Ok(n)) => n, _ => return };
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req.split_whitespace().nth(1).unwrap_or("/");
            let (ctype, body) = if path.starts_with("/status") {
                ("application/json", status(&s, &p))
            } else {
                ("text/plain", format!("dts-engine {VERSION}: read-only. See /status.\n"))
            };
            let head = format!("HTTP/1.1 200 OK\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
            // Gemini review: a visitor that stops reading cannot keep this task alive: 5 s at most.
            let _ = tokio::time::timeout(Duration::from_secs(5), async {
                sock.write_all(head.as_bytes()).await?;
                sock.write_all(body.as_bytes()).await
            }).await;
        });
    }
}

fn status(state: &Arc<Mutex<Engine>>, p: &Arc<Process>) -> String {
    let now = now_ms();
    let mut v = state.lock().unwrap().status(now);
    let l = *p.lag_last_min_ms.lock().unwrap();
    let o = v.as_object_mut().unwrap();
    o.insert("engine".into(), json!({
        "name": "dts-engine (Rust)", "version": VERSION, "readOnly": true, "bootId": p.boot_id,
        "startedAt": p.started_ms as u64, "upMs": p.started.elapsed().as_millis() as u64, "host": p.host_kind,
        "where": *p.where_.lock().unwrap(), "arch": std::env::consts::ARCH, "memMb": mem_mb(),
        "timerLagMs": { "lastMinute": l.1.round(), "thisMinute": l.0.round(), "worstEver": l.2.round(), "over1s": l.3 },
        "cpu": cpu_view(p),
    }));
    o.insert("paradexRtt".into(), p.rtt.lock().unwrap().view());
    v.to_string()
}

/// Share of one CPU core used: since the start, and over the last 10 minutes (percent).
fn cpu_view(p: &Process) -> serde_json::Value {
    let up = p.started.elapsed().as_secs_f64().max(1.0);
    let r = |x: f64| (x * 100.0).round() / 100.0;
    json!({ "secondsUsed": cpu_secs().map(r), "pctSinceStart": cpu_secs().map(|c| r(c / up * 100.0)),
            "pctLast10Min": p.cpu.lock().unwrap().last10.map(r) })
}

/// Resident memory in MB (Linux), or None elsewhere.
fn mem_mb() -> Option<f64> {
    let s = std::fs::read_to_string("/proc/self/statm").ok()?;
    let pages: f64 = s.split_whitespace().nth(1)?.parse().ok()?;
    Some((pages * 4096.0 / 1e6 * 10.0).round() / 10.0)
}

/// GET https://www.cloudflare.com/cdn-cgi/trace and keep its colo= and loc= lines.
#[allow(deprecated)]
async fn where_am_i() -> Option<String> {
    use std::sync::Arc as A;
    let roots = tokio_rustls::rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let provider = A::new(tokio_rustls::rustls::crypto::ring::default_provider());
    let cfg = tokio_rustls::rustls::ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().ok()?
        .with_root_certificates(roots).with_no_client_auth();
    let conn = tokio_rustls::TlsConnector::from(A::new(cfg));
    let go = async {
        let tcp = tokio::net::TcpStream::connect("www.cloudflare.com:443").await.ok()?;
        let name = tokio_rustls::rustls::pki_types::ServerName::try_from("www.cloudflare.com").ok()?;
        let mut tls = conn.connect(name, tcp).await.ok()?;
        tls.write_all(b"GET /cdn-cgi/trace HTTP/1.1\r\nHost: www.cloudflare.com\r\nUser-Agent: dts-engine\r\nConnection: close\r\n\r\n").await.ok()?;
        let mut out = Vec::new();
        let _ = tls.read_to_end(&mut out).await;
        let text = String::from_utf8_lossy(&out);
        let w: Vec<&str> = text.lines().filter(|l| l.starts_with("colo=") || l.starts_with("loc=")).collect();
        if w.is_empty() { None } else { Some(w.join(" ")) }
    };
    tokio::time::timeout(Duration::from_secs(5), go).await.ok().flatten()
}

/// Replays a recording (see feed::Recorder) and prints one JSON line per book message.
fn replay(path: &str, market: &str, depth: f64) -> i32 {
    let Ok(bytes) = std::fs::read(path) else { eprintln!("cannot read {path}"); return 2 };
    let mut e = Engine::new(market, depth);
    let mut i = 0usize;
    let mut out = String::new();
    while i + 12 <= bytes.len() {
        let at = f64::from_le_bytes(bytes[i..i + 8].try_into().unwrap());
        let n = u32::from_le_bytes(bytes[i + 8..i + 12].try_into().unwrap()) as usize;
        if i + 12 + n > bytes.len() { break; }
        let frame = &bytes[i + 12..i + 12 + n];
        // Gemini review: only our market's book messages, as parity.mjs does
        if let Some(sbe::Event::Book(b)) = e.on_frame(frame, at) && b.market == market {
            out.push_str(&e.replay_line().to_string());
            out.push('\n');
        }
        i += 12 + n;
    }
    print!("{out}");
    0
}
