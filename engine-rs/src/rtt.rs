//! rtt.rs: how far this machine is from Paradex, measured every 5 minutes (PR #231).
//!
//! Two numbers, best of 3 each time:
//!   - `tcp`: opening a connection to Paradex's REST address (one network round trip, nothing else);
//!   - `http`: one request on that connection once it is ready (`GET /v1/system/time`), up to the first
//!     byte of the answer: the network round trip plus Paradex's own answering time. This is the number to
//!     compare with the AWS twin and the engine (they time a REST request the same way, on a warm connection).
//! Read-only: a public clock request, no key, no account. Nothing here touches the feed or the book.

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const HOST: &str = "api.prod.paradex.trade";
pub const EVERY: Duration = Duration::from_secs(300);
const KEEP: usize = 12; // one hour of 5-minute measurements, for the median

/// The measurements so far. Pure: the clock and the numbers are passed in, so the tests drive it.
#[derive(Debug, Default, Clone)]
pub struct Rtt {
    pub tcp: VecDeque<f64>,
    pub http: VecDeque<f64>,
    pub best_tcp: Option<f64>,
    pub best_http: Option<f64>,
    pub tries: u64,
    pub failures: u64,
    pub last_error: Option<String>,
}

fn push(q: &mut VecDeque<f64>, best: &mut Option<f64>, x: f64) {
    q.push_back(x);
    if q.len() > KEEP { q.pop_front(); }
    *best = Some(best.map_or(x, |b| b.min(x)));
}

pub fn median(q: &VecDeque<f64>) -> Option<f64> {
    if q.is_empty() { return None; }
    let mut v: Vec<f64> = q.iter().copied().collect();
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    Some(if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 })
}

impl Rtt {
    /// One round of 3 tries: keeps the best of each kind; a round where all 3 failed counts as one failure.
    pub fn record(&mut self, tries: &[Result<(f64, f64), String>]) {
        self.tries += 1;
        let ok: Vec<(f64, f64)> = tries.iter().filter_map(|t| t.as_ref().ok().copied()).collect();
        if ok.is_empty() {
            self.failures += 1;
            self.last_error = tries.iter().find_map(|t| t.as_ref().err().cloned());
            return;
        }
        let tcp = ok.iter().map(|x| x.0).fold(f64::INFINITY, f64::min);
        let http = ok.iter().map(|x| x.1).fold(f64::INFINITY, f64::min);
        push(&mut self.tcp, &mut self.best_tcp, tcp);
        push(&mut self.http, &mut self.best_http, http);
    }

    pub fn view(&self) -> serde_json::Value {
        let r = |x: Option<f64>| x.map(|v| (v * 10.0).round() / 10.0);
        serde_json::json!({
            "host": HOST,
            "tcpMs": { "last": r(self.tcp.back().copied()), "medianLastHour": r(median(&self.tcp)), "best": r(self.best_tcp) },
            "httpMs": { "last": r(self.http.back().copied()), "medianLastHour": r(median(&self.http)), "best": r(self.best_http) },
            "rounds": self.tries, "failedRounds": self.failures, "lastError": self.last_error,
        })
    }
}

/// One try: (tcp ms, http ms). Fresh connection each time; 5 s at most.
#[allow(deprecated)]
pub async fn once() -> Result<(f64, f64), String> {
    let go = async {
        let t0 = Instant::now();
        let tcp = tokio::net::TcpStream::connect((HOST, 443)).await.map_err(|e| format!("connect: {e}"))?;
        let tcp_ms = t0.elapsed().as_secs_f64() * 1000.0;
        tcp.set_nodelay(true).ok();
        let roots = tokio_rustls::rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
        let cfg = tokio_rustls::rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions().map_err(|e| e.to_string())?
            .with_root_certificates(roots).with_no_client_auth();
        let name = tokio_rustls::rustls::pki_types::ServerName::try_from(HOST).map_err(|e| e.to_string())?;
        let mut tls = tokio_rustls::TlsConnector::from(Arc::new(cfg)).connect(name, tcp).await.map_err(|e| format!("tls: {e}"))?;
        let req = format!("GET /v1/system/time HTTP/1.1\r\nHost: {HOST}\r\nUser-Agent: dts-engine\r\nConnection: close\r\n\r\n");
        let t1 = Instant::now();
        tls.write_all(req.as_bytes()).await.map_err(|e| format!("send: {e}"))?;
        let mut first = [0u8; 16];
        let n = tls.read(&mut first).await.map_err(|e| format!("read: {e}"))?;
        let http_ms = t1.elapsed().as_secs_f64() * 1000.0;
        if n < 12 || !first.starts_with(b"HTTP/1.1 2") { return Err(format!("answer: {}", String::from_utf8_lossy(&first[..n]))); }
        Ok((tcp_ms, http_ms))
    };
    tokio::time::timeout(Duration::from_secs(5), go).await.map_err(|_| "timeout 5 s".to_string())?
}

/// Every 5 minutes, 3 tries a second apart.
pub async fn run(state: Arc<std::sync::Mutex<Rtt>>) {
    loop {
        let mut tries = Vec::with_capacity(3);
        for i in 0..3 {
            if i > 0 { tokio::time::sleep(Duration::from_secs(1)).await; }
            tries.push(once().await);
        }
        state.lock().unwrap().record(&tries);
        tokio::time::sleep(EVERY).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_best_of_three_and_an_hour_of_rounds() {
        let mut r = Rtt::default();
        r.record(&[Ok((3.0, 6.0)), Ok((2.0, 7.0)), Err("x".into())]);
        assert_eq!(r.tcp.back(), Some(&2.0));
        assert_eq!(r.http.back(), Some(&6.0));
        for i in 0..20 { r.record(&[Ok((10.0 + i as f64, 20.0 + i as f64))]); }
        assert_eq!(r.tcp.len(), KEEP);
        assert_eq!(r.best_tcp, Some(2.0));
        assert_eq!(r.best_http, Some(6.0));
        assert_eq!(median(&r.http), Some(33.5)); // the last 12 rounds: 28..39
    }

    #[test]
    fn a_round_where_every_try_failed_is_one_failure() {
        let mut r = Rtt::default();
        r.record(&[Err("a".into()), Err("b".into()), Err("c".into())]);
        assert_eq!((r.tries, r.failures), (1, 1));
        assert_eq!(r.last_error.as_deref(), Some("a"));
        assert!(r.tcp.is_empty());
        let v = r.view();
        assert!(v["httpMs"]["medianLastHour"].is_null());
    }
}
