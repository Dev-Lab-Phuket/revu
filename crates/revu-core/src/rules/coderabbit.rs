use super::config::RepoConfigSource;

pub fn rule_id(source: RepoConfigSource, path: &str, instructions: &str) -> String {
    let first = instructions
        .split('\n')
        .next()
        .unwrap_or_default()
        .to_lowercase();
    let mut slug = String::new();
    let mut delimiter = false;
    for ch in first.chars() {
        if ch.is_ascii_alphanumeric() {
            if delimiter && !slug.is_empty() {
                slug.push('-');
            }
            slug.push(ch);
            delimiter = false;
        } else {
            delimiter = true;
        }
    }
    slug.truncate(slug.len().min(60));
    if slug.is_empty() {
        slug.push_str("rule");
    }
    format!("{}:{path}#{slug}", source.as_str())
}
