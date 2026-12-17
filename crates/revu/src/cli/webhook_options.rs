use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use revu_engine::webhook::WebhookMode;

pub(super) fn mode(ack_only: bool, execute: bool) -> Result<WebhookMode, &'static str> {
    match (ack_only, execute) {
        (true, true) => Err("--ack-only and --execute are mutually exclusive"),
        (true, false) => Ok(WebhookMode::AckOnly),
        (false, true) => Ok(WebhookMode::Execute),
        (false, false) => Ok(WebhookMode::ReceiveOnly),
    }
}

pub(super) fn address(listen: &str) -> Result<SocketAddr, &'static str> {
    const SYNTAX: &str = "invalid webhook listen: expected loopback-host:port (IPv6: [::1]:port)";
    let (host, port) = if let Some(bracketed) = listen.strip_prefix('[') {
        bracketed
            .split_once("]:")
            .filter(|(host, _)| !host.is_empty())
            .ok_or(SYNTAX)?
    } else {
        listen
            .split_once(':')
            .filter(|(host, _)| !host.is_empty() && !host.chars().any(char::is_whitespace))
            .ok_or(SYNTAX)?
    };
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SYNTAX);
    }
    let port = port
        .parse::<u16>()
        .ok()
        .filter(|port| *port != 0)
        .ok_or("invalid webhook listen port: expected 1–65535")?;
    let ip = match host {
        "localhost" => IpAddr::V4(Ipv4Addr::LOCALHOST),
        "::1" => IpAddr::V6(Ipv6Addr::LOCALHOST),
        _ => IpAddr::V4(
            host.parse::<Ipv4Addr>()
                .ok()
                .filter(Ipv4Addr::is_loopback)
                .ok_or("webhook listen must bind loopback only (127.0.0.0/8, ::1 or localhost)")?,
        ),
    };
    Ok(SocketAddr::new(ip, port))
}
