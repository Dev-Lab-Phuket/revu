pub(crate) const MAX_HTTP_PATH_BYTES: usize = 160;

fn literal(text: &str, quote: char) -> Option<&str> {
    text.strip_prefix(quote)?.strip_suffix(quote)
}

pub(super) fn path(text: &str) -> Option<&str> {
    let quote = text.chars().next()?;
    if !matches!(quote, '\'' | '"' | '`') {
        return None;
    }
    let value = literal(text, quote)?;
    if value.contains(['\\', '\n', '\r']) || value.contains("${") {
        return None;
    }
    let value = value.split(['?', '#']).next()?;
    let path = if let Some(url) = value
        .strip_prefix("https://")
        .or_else(|| value.strip_prefix("http://"))
    {
        let (authority, rest) = url.split_at(url.find('/')?);
        let host = if let Some((host, port)) = authority.split_once(':') {
            if !port.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            port.parse::<u16>().ok()?;
            host
        } else {
            authority
        };
        let host = host.trim_end_matches('.');
        if host.is_empty()
            || !host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
            || ["hooks.slack.com", "hooks.slack-gov.com"]
                .iter()
                .any(|webhook_host| host.eq_ignore_ascii_case(webhook_host))
        {
            return None;
        }
        rest
    } else {
        value
    };
    // Slack-style incoming webhook paths carry a bearer secret even when
    // written relative to a base URL or passed through a proxy.
    if let Some(route) = path.strip_prefix("/services/") {
        let mut segments = route.split('/');
        if segments.next().is_some_and(|s| s.starts_with('T'))
            && segments.next().is_some_and(|s| s.starts_with('B'))
            && segments.next().is_some_and(|s| !s.is_empty())
        {
            return None;
        }
    }
    (path.starts_with('/')
        && !path.contains("//")
        && path.len() > 1
        && path.len() <= MAX_HTTP_PATH_BYTES
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/_-.~".contains(&b))
        && !path.split('/').any(|segment| matches!(segment, "." | "..")))
    .then_some(path)
}
