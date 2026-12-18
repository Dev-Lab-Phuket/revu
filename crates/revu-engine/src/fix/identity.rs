use sha2::{Digest, Sha256};

use revu_core::output::js_number::MAX_SAFE_INTEGER;

use crate::input::git::is_git_sha1;

pub const DEFAULT_BRANCH_PREFIX: &str = "revu/fix";

pub fn fix_branch_name(
    prefix: &str,
    pr: u64,
    head: &str,
    comment_id: &str,
) -> Result<String, &'static str> {
    if !(1..=MAX_SAFE_INTEGER).contains(&pr) {
        return Err("invalid PR number");
    }
    if comment_id.is_empty() || !comment_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid comment id");
    }
    if !is_git_sha1(head) {
        return Err("invalid head SHA");
    }
    if !safe_git_branch(prefix, 79) {
        return Err("invalid fix branch prefix");
    }
    let receipt = revu_core::digest::lower_hex(&Sha256::digest(comment_id));
    let branch = format!("{prefix}/pr-{pr}-{}-{}", &head[..12], &receipt[..8]);
    safe_git_branch(&branch, 120)
        .then_some(branch)
        .ok_or("fix branch name is too long")
}

pub fn fix_commit_message(pr: u64, targets: usize) -> Result<String, &'static str> {
    if !(1..=MAX_SAFE_INTEGER).contains(&pr) || targets == 0 {
        return Err("invalid fix commit input");
    }
    let noun = if targets == 1 { "fix" } else { "fixes" };
    Ok(format!("revu: apply {targets} reviewed {noun} to PR #{pr}"))
}

pub(crate) fn safe_git_branch(value: &str, max: usize) -> bool {
    value.len() <= max
        && value
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
        && !value.contains("..")
        && !value.split('/').any(|part| {
            part.is_empty()
                || part.starts_with('.')
                || part.ends_with('.')
                || part.ends_with(".lock")
        })
}
