//! Read-only feedback authorization. Permission failures are never grants.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
};

use revu_core::control::js_whitespace;

use crate::{
    output::github::is_revu_marker_body,
    vcs::{CollaboratorPermission, Gh, PrRef, ProviderError},
};

pub type PermissionFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Option<CollaboratorPermission>, ProviderError>> + 'a>>;

/// The optional collaborator operation of the VCS boundary.
pub trait PermissionProvider {
    fn permission<'a>(&'a self, _reference: &'a PrRef, _login: &'a str) -> PermissionFuture<'a> {
        Box::pin(async { Ok(None) })
    }
}

impl PermissionProvider for Gh {
    fn permission<'a>(&'a self, reference: &'a PrRef, login: &'a str) -> PermissionFuture<'a> {
        Box::pin(async move { Ok(Some(self.collaborator_permission(reference, login).await?)) })
    }
}

pub struct PermissionInput<'a> {
    pub author: &'a str,
    pub permissions: &'a mut HashMap<String, bool>,
    pub provider: &'a dyn PermissionProvider,
    pub reference: &'a PrRef,
    pub on_failure: Option<&'a mut dyn FnMut(String)>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RevuCommand {
    Review,
    Ultrareview,
    Ignore,
    Fix,
    Question,
}

pub struct CommandActor<'a> {
    pub command: RevuCommand,
    pub association: Option<&'a str>,
    pub is_self: bool,
    pub author_is_bot: bool,
    pub performed_via_github_app: bool,
    pub pr_author: &'a str,
    pub teachers: &'a HashSet<String>,
}

pub fn normalize_login(value: &str) -> String {
    value.trim_matches(js_whitespace).to_lowercase()
}

pub fn is_revu_authored(body: &str, author: &str, expected_bot_login: Option<&str>) -> bool {
    is_revu_marker_body(body)
        || expected_bot_login.is_some_and(|login| {
            !login.is_empty() && normalize_login(author) == normalize_login(login)
        })
}

pub async fn is_trusted_actor(
    input: PermissionInput<'_>,
    pr_author: &str,
    teachers: &HashSet<String>,
) -> bool {
    normalize_login(input.author) == normalize_login(pr_author)
        || is_privileged_actor(input, teachers).await
}

pub async fn is_privileged_actor(input: PermissionInput<'_>, teachers: &HashSet<String>) -> bool {
    teachers.contains(&normalize_login(input.author)) || is_spend_trusted_actor(input).await
}

pub async fn is_spend_trusted_actor(input: PermissionInput<'_>) -> bool {
    let key = normalize_login(input.author);
    if let Some(&allowed) = input.permissions.get(&key) {
        return allowed;
    }
    let failure = match input
        .provider
        .permission(input.reference, input.author)
        .await
    {
        Ok(Some(permission)) => {
            let allowed = matches!(
                permission,
                CollaboratorPermission::Write
                    | CollaboratorPermission::Maintain
                    | CollaboratorPermission::Admin
            );
            input.permissions.insert(key, allowed);
            return allowed;
        }
        Ok(None) => format!("permission missing for {}", input.author),
        Err(error) => format!("permission check failed for {}: {error}", input.author),
    };
    if let Some(on_failure) = input.on_failure {
        on_failure(failure);
    }
    false
}

pub async fn authorize_command(input: PermissionInput<'_>, actor: CommandActor<'_>) -> bool {
    if actor.is_self || actor.author_is_bot || actor.performed_via_github_app {
        return false;
    }
    if matches!(
        actor.command,
        RevuCommand::Review | RevuCommand::Ultrareview | RevuCommand::Question
    ) {
        matches!(actor.association, Some("OWNER" | "MEMBER" | "COLLABORATOR"))
            || is_spend_trusted_actor(input).await
    } else {
        is_trusted_actor(input, actor.pr_author, actor.teachers).await
    }
}
