//! Explicit host-owned configuration; no discovery or ambient credentials.

use super::contracts::{HostedError, HostedResult, ReviewRequest, valid_id};
use serde::Deserialize;
use std::{
    collections::BTreeSet,
    fs::{self, File, OpenOptions},
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
};

const MAX_CONFIG_BYTES: usize = 64 * 1024;

/// Validated settings and the private file they came from. Only `load` can
/// construct one, so holding it is proof of operator admission.
pub struct OperatorConfig {
    path: PathBuf,
    settings: Settings,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    enabled: bool,
    state_dir: PathBuf,
    worker_image: String,
    #[serde(default)]
    allow_post: bool,
    github: GitHubConfig,
    inference: InferenceConfig,
    repositories: Vec<RepositoryRule>,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct GitHubConfig {
    pub(super) app_id: u64,
    pub(super) private_key_file: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InferenceConfig {
    #[serde(deserialize_with = "parse_endpoint")]
    endpoint: url::Url,
    api_key_file: PathBuf,
    model: String,
    per_run_microusd: u64,
    daily_microusd: u64,
    input_microusd_per_million_tokens: u64,
    output_microusd_per_million_tokens: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RepositoryRule {
    installation_id: u64,
    repository_id: u64,
    slug: String,
    #[serde(default)]
    allow_post: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuthorizedRepo {
    pub(super) installation_id: u64,
    pub(super) repository_id: u64,
    pub(super) slug: String,
    pub(super) pr: u64,
    pub(super) post: bool,
}

impl Settings {
    fn validate(&self) -> HostedResult<()> {
        if !self.enabled {
            return Err(HostedError("hosted review is not enabled"));
        }
        private_directory(&self.state_dir)?;
        validate_image(&self.worker_image)?;
        if !valid_id(self.github.app_id) || self.repositories.is_empty() {
            return Err(HostedError("invalid hosted GitHub configuration"));
        }
        self.inference.validate()?;
        // Check metadata without reading credentials until a transport is needed.
        private_file(&self.github.private_key_file)?;
        private_file(&self.inference.api_key_file)?;
        let mut ids = BTreeSet::new();
        let mut slugs = BTreeSet::new();
        for rule in &self.repositories {
            if !valid_id(rule.installation_id)
                || !valid_id(rule.repository_id)
                || !valid_slug(&rule.slug)
                || !ids.insert(rule.repository_id)
                || !slugs.insert(rule.slug.to_ascii_lowercase())
            {
                return Err(HostedError(
                    "invalid or ambiguous hosted repository allowlist",
                ));
            }
        }
        Ok(())
    }
}

impl OperatorConfig {
    pub fn load(path: &Path) -> HostedResult<Self> {
        let contents = read_private_file(path, MAX_CONFIG_BYTES)?;
        let contents = std::str::from_utf8(&contents)
            .map_err(|_| HostedError("invalid hosted configuration encoding"))?;
        let settings: Settings =
            toml::from_str(contents).map_err(|_| HostedError("invalid hosted configuration"))?;
        settings.validate()?;
        Ok(Self {
            path: path.to_path_buf(),
            settings,
        })
    }

    pub fn authorize(&self, request: &ReviewRequest) -> HostedResult<AuthorizedRepo> {
        if !valid_id(request.pr) || !valid_slug(&request.slug) {
            return Err(HostedError("invalid hosted review request"));
        }
        let rule = self
            .settings
            .repositories
            .iter()
            .find(|rule| {
                rule.installation_id == request.installation_id
                    && rule.repository_id == request.repository_id
                    && rule.slug.eq_ignore_ascii_case(&request.slug)
            })
            .ok_or(HostedError("hosted repository is not authorized"))?;
        if request.post && !(self.settings.allow_post && rule.allow_post) {
            return Err(HostedError("hosted publication is not authorized"));
        }
        Ok(AuthorizedRepo {
            installation_id: rule.installation_id,
            repository_id: rule.repository_id,
            slug: rule.slug.clone(),
            pr: request.pr,
            post: request.post,
        })
    }

    pub(super) fn authorize_repo(&self, repo: &AuthorizedRepo) -> HostedResult<AuthorizedRepo> {
        self.authorize(&ReviewRequest {
            installation_id: repo.installation_id,
            repository_id: repo.repository_id,
            slug: repo.slug.clone(),
            pr: repo.pr,
            post: repo.post,
        })
    }

    pub(super) fn reauthorize_publication(&self, repo: &AuthorizedRepo) -> HostedResult<()> {
        let fresh = Self::load(&self.path)?;
        // Matches both stable IDs, the slug regardless of case, and posting.
        fresh.authorize_repo(repo)?;
        if !repo.post
            || fresh.settings.github != self.settings.github
            || fresh.settings.state_dir != self.settings.state_dir
        {
            return Err(HostedError("hosted publication operator identity changed"));
        }
        Ok(())
    }

    pub fn state_dir(&self) -> &Path {
        &self.settings.state_dir
    }
    pub fn worker_image(&self) -> &str {
        &self.settings.worker_image
    }
    pub fn inference(&self) -> &InferenceConfig {
        &self.settings.inference
    }
    pub(super) fn github(&self) -> &GitHubConfig {
        &self.settings.github
    }
}

fn parse_endpoint<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<url::Url, D::Error> {
    let raw = String::deserialize(deserializer)?;
    url::Url::parse(&raw).map_err(serde::de::Error::custom)
}

impl InferenceConfig {
    pub(super) fn validate(&self) -> HostedResult<()> {
        let endpoint = &self.endpoint;
        if endpoint.scheme() != "https"
            || endpoint.host_str().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || !endpoint.path().ends_with("/chat/completions")
            || self.model.is_empty()
            || self.model.len() > 160
            || !self
                .model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
            || self.per_run_microusd > self.daily_microusd
            || [
                self.per_run_microusd,
                self.daily_microusd,
                self.input_microusd_per_million_tokens,
                self.output_microusd_per_million_tokens,
            ]
            .into_iter()
            .any(|v| v == 0 || v > i64::MAX as u64)
        {
            return Err(HostedError(
                "invalid hosted metered inference configuration",
            ));
        }
        Ok(())
    }

    pub fn endpoint(&self) -> &url::Url {
        &self.endpoint
    }
    pub fn model(&self) -> &str {
        &self.model
    }
    pub fn per_run_microusd(&self) -> u64 {
        self.per_run_microusd
    }
    pub fn daily_microusd(&self) -> u64 {
        self.daily_microusd
    }
    pub fn input_microusd_per_million_tokens(&self) -> u64 {
        self.input_microusd_per_million_tokens
    }
    pub fn output_microusd_per_million_tokens(&self) -> u64 {
        self.output_microusd_per_million_tokens
    }

    pub fn read_api_key(&self) -> HostedResult<String> {
        let raw = read_private_file(&self.api_key_file, 4096)?;
        let raw = std::str::from_utf8(&raw)
            .map_err(|_| HostedError("invalid hosted inference credential"))?;
        let key = raw
            .strip_suffix("\r\n")
            .or_else(|| raw.strip_suffix('\n'))
            .unwrap_or(raw);
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(HostedError("invalid hosted inference credential"));
        }
        Ok(key.to_owned())
    }
}

pub(super) fn valid_slug(slug: &str) -> bool {
    let Some((owner, repo)) = slug.split_once('/') else {
        return false;
    };
    (1..=39).contains(&owner.len())
        && owner.as_bytes()[0].is_ascii_alphanumeric()
        && owner.as_bytes()[owner.len() - 1].is_ascii_alphanumeric()
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && (1..=100).contains(&repo.len())
        && !matches!(repo, "." | "..")
        && repo
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

pub fn validate_image(image: &str) -> HostedResult<()> {
    let Some((name, digest)) = image.split_once("@sha256:") else {
        return Err(HostedError("hosted worker image must be digest pinned"));
    };
    if name.is_empty()
        || name.len() > 255
        || !matches!(name.as_bytes()[0], b'a'..=b'z' | b'0'..=b'9')
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_.:/".contains(&b))
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || digest.bytes().all(|b| b == b'0')
    {
        return Err(HostedError("invalid hosted worker image reference"));
    }
    Ok(())
}

pub(super) fn private_directory(path: &Path) -> HostedResult<()> {
    verify_absolute(path)?;
    let meta =
        fs::metadata(path).map_err(|_| HostedError("could not open hosted state directory"))?;
    if !meta.is_dir()
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.mode() & 0o7777 != 0o700
    {
        return Err(HostedError(
            "hosted state directory must be owned and mode 0700",
        ));
    }
    Ok(())
}

pub(super) fn verify_absolute(path: &Path) -> HostedResult<()> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
        || fs::canonicalize(path).ok().as_deref() != Some(path)
    {
        return Err(HostedError(
            "hosted paths must exist, be absolute and contain no symlinks",
        ));
    }
    Ok(())
}

pub(super) fn verify_private_file(file: &File) -> HostedResult<()> {
    let meta = file
        .metadata()
        .map_err(|_| HostedError("could not inspect hosted private file"))?;
    if !meta.is_file()
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.mode() & 0o7777 != 0o600
        || meta.nlink() != 1
    {
        return Err(HostedError(
            "hosted file must be owned, mode 0600 and not linked",
        ));
    }
    Ok(())
}

fn private_file(path: &Path) -> HostedResult<File> {
    verify_absolute(path)?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| HostedError("could not open hosted private file"))?;
    verify_private_file(&file)?;
    Ok(file)
}

pub(super) fn read_private_file(path: &Path, cap: usize) -> HostedResult<Vec<u8>> {
    let mut bytes = Vec::new();
    private_file(path)?
        .take(cap as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| HostedError("could not read hosted private file"))?;
    if bytes.is_empty() || bytes.len() > cap {
        return Err(HostedError(
            "hosted private file exceeds allowed size or is empty",
        ));
    }
    Ok(bytes)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn put(path: &Path, content: &str) {
        fs::write(path, content).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }

    pub(in crate::hosted) fn config_fixture() -> (tempfile::TempDir, PathBuf, String) {
        let dir = tempfile::tempdir().unwrap();
        let dir_path = dir.path().canonicalize().unwrap();
        let state = dir_path.join("state");
        fs::create_dir(&state).unwrap();
        fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
        let app = dir_path.join("app.key");
        let api = dir_path.join("api.key");
        put(&app, "synthetic-app-key");
        put(&api, "synthetic-api-key\n");
        let path = dir_path.join("hosted.toml");
        let config = format!(
            r#"enabled = true
state_dir = {:?}
worker_image = "revu-worker@sha256:{}"
allow_post = true
[github]
app_id = 9
private_key_file = {:?}
[inference]
endpoint = "https://example.invalid/v1/chat/completions"
api_key_file = {:?}
model = "test-model"
per_run_microusd = 10
daily_microusd = 20
input_microusd_per_million_tokens = 30
output_microusd_per_million_tokens = 40
[[repositories]]
installation_id = 3
repository_id = 5
slug = "owner/repo"
"#,
            state,
            "b".repeat(64),
            app,
            api
        );
        put(&path, &config);
        (dir, path, config)
    }

    #[test]
    fn accepts_digest_pinned_worker_image_names() {
        let digest = "b".repeat(64);
        for name in [
            "revu-worker",
            "123456789012.dkr.ecr.us-west-2.amazonaws.com/revu-worker",
        ] {
            assert!(validate_image(&format!("{name}@sha256:{digest}")).is_ok());
        }
    }

    #[test]
    fn explicit_private_config_requires_full_identity_and_post_opt_in() {
        let (_dir, path, config) = config_fixture();
        let dir_path = path.parent().unwrap();
        let api = dir_path.join("api.key");
        let operator = OperatorConfig::load(&path).unwrap();
        assert_eq!(
            operator.inference().read_api_key().unwrap(),
            "synthetic-api-key"
        );
        put(&api, "synthetic-api-key\r\n");
        assert_eq!(
            operator.inference().read_api_key().unwrap(),
            "synthetic-api-key"
        );
        put(&api, "synthetic-api-key\r");
        assert!(operator.inference().read_api_key().is_err());
        put(&api, "synthetic-api-key\n");
        let mut request = ReviewRequest {
            installation_id: 3,
            repository_id: 5,
            slug: "Owner/Repo".into(),
            pr: 7,
            post: false,
        };
        assert!(operator.authorize(&request).is_ok());
        request.repository_id = 6;
        assert!(operator.authorize(&request).is_err());
        request.repository_id = 5;
        request.post = true;
        assert!(operator.authorize(&request).is_err());
        put(&path, &format!("{config}allow_post = true\n"));
        assert!(
            OperatorConfig::load(&path)
                .unwrap()
                .authorize(&request)
                .is_ok()
        );
        put(&path, &config.replace("https://", "http://"));
        assert!(OperatorConfig::load(&path).is_err());
        put(&path, &config.replace("enabled = true", "enabled = false"));
        assert!(OperatorConfig::load(&path).is_err());
        put(&path, &config);
        fs::set_permissions(&api, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(OperatorConfig::load(&path).is_err());
        fs::set_permissions(&api, fs::Permissions::from_mode(0o600)).unwrap();
        let link = dir_path.join("link.toml");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(OperatorConfig::load(&link).is_err());
    }
}
