use std::{collections::BTreeSet, env, fs, io::Read, sync::Arc, time::Duration};

use revu_core::{
    child_env::ChildEnv,
    path::{expand_path, parse_github_origin},
};
use revu_engine::{
    input::git::{Git, GitOptions},
    state::subscription::unix_ms,
    tools::process::{ProcessOptions, run_process},
    vcs::{AppAuth, Gh, PrRef, sign_app_jwt},
};
use tokio_util::sync::CancellationToken;

use super::{CheckOutput, Configured, concurrent, progress::Progress};

pub(super) async fn run(
    output: &mut CheckOutput,
    loaded: &Configured,
    gh: &str,
    progress: &Progress,
) {
    let github = &loaded.config["github"];
    let app_mode = github["auth"] == "app";
    let args: &[&str] = if app_mode {
        &[gh, "--version"]
    } else {
        &[gh, "auth", "status"]
    };
    match run_process(
        args,
        ProcessOptions {
            cwd: &loaded.cwd,
            git: false,
            timeout: Duration::from_secs(5),
            max_output_bytes: 8192,
            cancel: &CancellationToken::new(),
        },
    )
    .await
    {
        Ok(result) if result.exit_code == 0 => {
            // Auth status can contain a token even on success. Do not echo it.
            let detail = if app_mode {
                result
                    .stdout
                    .lines()
                    .next()
                    .filter(|s| s.starts_with("gh version "))
                    .unwrap_or("gh transport ok")
            } else {
                "gh ok"
            };
            output.check("pass", "gh", detail);
        }
        Ok(_) => output.check(
            "fail",
            "gh",
            if app_mode {
                "gh --version failed"
            } else {
                "gh auth status failed"
            },
        ),
        Err(_) => output.check("fail", "gh", "gh unavailable"),
    }
    if !app_mode {
        return;
    }
    let key = loaded.config.github_app_key();
    let info = match fs::metadata(key) {
        Ok(info) => info,
        Err(_) => {
            output.check(
                "fail",
                "github-app-key",
                "could not read GitHub App private key metadata",
            );
            return;
        }
    };
    #[cfg(unix)]
    let safe = {
        use std::os::unix::fs::MetadataExt;
        info.is_file() && info.mode() & 0o077 == 0
    };
    #[cfg(not(unix))]
    let safe = false;
    if !safe {
        output.check(
            "fail",
            "github-app-key",
            "private key must be a regular file with mode 0600-compatible permissions",
        );
        return;
    }
    output.check(
        "pass",
        "github-app-key",
        "private key file present; no group/other permission bits",
    );
    let signed = (|| {
        use revu_engine::vcs::GhError;
        let mut bytes = Vec::new();
        fs::File::open(key)
            .and_then(|file| file.take(65537).read_to_end(&mut bytes))
            .map_err(|_| GhError::Failed("could not read GitHub App private key"))?;
        if bytes.len() > 65536 {
            return Err(GhError::Invalid("GitHub App private key file"));
        }
        let id = github["app_id"]
            .as_u64()
            .ok_or(GhError::Invalid("GitHub App ID"))?;
        sign_app_jwt(id, &bytes, unix_ms())
    })();
    if let Err(error) = signed {
        output.check("fail", "github-app-jwt", error);
        return;
    }
    output.check("pass", "github-app-jwt", "signed locally");
    let auth = match AppAuth::from_config(&loaded.config, None) {
        Ok(auth) => auth,
        Err(error) => {
            output.check("fail", "github-app", error);
            return;
        }
    };
    let settings_url = match auth.identity().await {
        Ok(identity) => {
            output.check(
                "pass",
                "github-app",
                format_args!(
                    "name={}, external_url={}, html_url={}",
                    identity.name.unwrap_or_default(),
                    identity.external_url.unwrap_or_default(),
                    identity.html_url.unwrap_or_default()
                ),
            );
            identity.owner_login.map_or_else(String::new, |owner| {
                format!(
                    "; https://github.com/organizations/{owner}/settings/apps/{}",
                    identity.slug
                )
            })
        }
        Err(error) => {
            output.check("fail", "github-app", error);
            String::new()
        }
    };
    let mut repos: BTreeSet<String> = github["installations"]
        .as_object()
        .into_iter()
        .flat_map(|entries| entries.keys())
        .map(|key| key.to_lowercase())
        .collect();
    let git = Git::default();
    for repo in loaded.config["repos"].as_array().into_iter().flatten() {
        let path = repo["path"].as_str().unwrap_or_default();
        let dir = expand_path(path, loaded.home.as_deref(), &loaded.cwd);
        if let Some(repo) = git
            .text(
                &dir,
                &["config", "--get", "remote.origin.url"],
                GitOptions {
                    stdout_limit: Some(4096),
                    timeout: Some(Duration::from_secs(1)),
                    ..GitOptions::default()
                },
            )
            .ok()
            .flatten()
            .and_then(|origin| parse_github_origin(&origin).ok())
        {
            repos.insert(repo.to_lowercase());
        } else {
            output.check(
                "fail",
                format_args!("github-repo-discovery:{path}"),
                "unable to resolve GitHub origin",
            );
        }
    }
    let environment: ChildEnv = env::vars_os().collect();
    inspect_repositories(
        output,
        &auth,
        repos,
        &settings_url,
        &environment,
        gh,
        progress,
    )
    .await;
}

async fn inspect_repositories(
    output: &mut CheckOutput,
    auth: &AppAuth,
    repos: impl IntoIterator<Item = String, IntoIter: ExactSizeIterator>,
    settings_url: &str,
    env: &ChildEnv,
    gh_bin: &str,
    progress: &Progress,
) {
    concurrent::run(
        output,
        repos.into_iter(),
        progress,
        "Checking GitHub repositories",
        |repo| async move {
            let mut result = CheckOutput::default();
            inspect_repo(&mut result, auth, &repo, settings_url, env, gh_bin).await;
            result
        },
    )
    .await;
}

async fn inspect_repo(
    output: &mut CheckOutput,
    auth: &AppAuth,
    repo: &str,
    settings_url: &str,
    env: &ChildEnv,
    gh_bin: &str,
) {
    let name = format!("github-installation:{repo}");
    if let Err(error) = auth.resolve_installation(repo).await {
        output.check("fail", name, error);
        return;
    }
    output.check("pass", name, "installation found");
    let name = format!("github-installation-permissions:{repo}");
    let permissions = match auth.installation_permissions(repo).await {
        Ok(permissions) => permissions,
        Err(error) => {
            output.check("fail", name, error);
            return;
        }
    };
    let missing: Vec<_> = [
        (permissions.contents, "Contents: write"),
        (permissions.pull_requests, "Pull requests: write"),
    ]
    .into_iter()
    .filter_map(|(value, label)| (value.as_deref() != Some("write")).then_some(label))
    .collect();
    if missing.is_empty() {
        output.check("pass", name, "Contents and Pull requests write");
    } else {
        output.check(
            "fail",
            name,
            format_args!("missing {}{settings_url}", missing.join(", ")),
        );
    }
    let name = format!("github-installation-issues:{repo}");
    if permissions.issues.as_deref() == Some("write") {
        output.check("pass", name, "Issues: write (command reactions)");
    } else {
        output.check(
            "fail",
            name,
            format_args!(
                "missing Issues: write; required for command-reaction operations{settings_url}"
            ),
        );
    }
    if !missing.is_empty() {
        return;
    }
    let name = format!("github-token:{repo}");
    if let Err(error) = auth.token_for_repo(repo).await {
        output.check("fail", name, error);
        return;
    }
    output.check("pass", name, "installation token minted");
    let Some((owner, project)) = repo.split_once('/') else {
        return;
    };
    let name = format!("github-repo-read:{repo}");
    match auth.repo_read_probe(owner, project).await {
        Ok(_) => output.check("pass", name, "repo read ok"),
        Err(error) => output.check("fail", name, error),
    }
    let name = format!("github-thread-resolve:{repo}");
    let result = match Gh::new(gh_bin, env).app(Arc::new(auth.clone()), Some(repo)) {
        Ok(gh) => resolve_capability(&gh, repo).await,
        Err(_) => None,
    };
    match result {
        Some((status, detail)) => output.check(status, name, detail),
        None => output.check(
            "warn",
            name,
            "unavailable: GitHub thread capability read failed",
        ),
    }
}

async fn resolve_capability(gh: &Gh, repo: &str) -> Option<(&'static str, String)> {
    const API: &str = "(API: GraphQL reviewThreads)";
    let mut prs = gh.open_pull_requests(repo, None).await.ok()?;
    prs.sort_by_key(|pr| std::cmp::Reverse(pr.info.number));
    let (mut attempted, mut reachable) = (false, false);
    for pr in prs {
        attempted = true;
        let number = pr.info.number;
        let reference = PrRef {
            repo: pr.info.repo,
            number,
        };
        let Ok(result) = gh.list_threads(&reference).await else {
            continue;
        };
        reachable = true;
        let marked = result.threads.len();
        let notes = if result.status == "partial" {
            format!("; {}", result.notes.join("; "))
        } else {
            String::new()
        };
        if marked == 0 {
            if result.status != "ok" {
                return Some((
                    "warn",
                    format!(
                        "not tested: PR #{number}; {} {API}",
                        result.notes.join("; ")
                    ),
                ));
            }
            continue;
        }
        let mut unresolved: Vec<_> = result
            .threads
            .iter()
            .filter(|thread| !thread.resolved)
            .collect();
        if unresolved.is_empty() {
            return Some((
                "warn",
                format!("not tested: PR #{number}; marked={marked}, unresolved=0{notes} {API}"),
            ));
        }
        unresolved.sort_by_key(|thread| {
            std::cmp::Reverse(
                thread
                    .comments
                    .iter()
                    .filter_map(|comment| {
                        comment
                            .created_at
                            .as_deref()
                            .and_then(|date| chrono::DateTime::parse_from_rfc3339(date).ok())
                    })
                    .map(|date| date.timestamp_millis())
                    .max()
                    .unwrap_or(0),
            )
        });
        let count = unresolved.len();
        let detail = format!("PR #{number}, marked={marked}, unresolved={count}");
        let latest = unresolved[0];
        return Some(match latest.viewer_can_resolve {
            Some(can) => (
                if can { "pass" } else { "fail" },
                format!(
                    "{detail}; newest thread={}, viewerCanResolve={can}{notes} {API}",
                    latest.id
                ),
            ),
            None => (
                "warn",
                format!("unavailable: {detail}; viewerCanResolve omitted{notes} {API}"),
            ),
        });
    }
    if attempted && !reachable {
        return None;
    }
    Some((
        "warn",
        format!("not tested: no revu threads on open PRs {API}"),
    ))
}

#[cfg(test)]
mod tests {
    use std::{
        collections::BTreeMap,
        io::{BufRead, BufReader, Write},
        net::{TcpListener, TcpStream},
        thread,
        time::Instant,
    };

    use super::*;

    fn request(listener: &TcpListener, deadline: Instant) -> (String, TcpStream) {
        let mut socket = loop {
            match listener.accept() {
                Ok((socket, _)) => break socket,
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(error) => panic!("fake GitHub expected another request: {error}"),
            }
        };
        // On macOS the accepted socket can inherit the listener's nonblocking mode.
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut read = BufReader::new(&mut socket);
        let mut line = String::new();
        read.read_line(&mut line).unwrap();
        let request = line.strip_suffix(" HTTP/1.1\r\n").unwrap().to_owned();
        loop {
            line.clear();
            if read.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                break;
            }
        }
        (request, socket)
    }

    fn reply(mut socket: TcpStream, status: u16, body: &str) {
        write!(
            socket,
            "HTTP/1.1 {status} status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    }

    #[test]
    fn admin_state_doctor_github_checks_are_bounded_ordered_and_isolated() {
        let ctx = revu_core::test_support::TestContext::new().unwrap();
        let private_key = ctx.root().join("fake-app.pem");
        fs::write(
            &private_key,
            include_bytes!(
                "../../../../revu-engine/tests/fixtures/providers_vcs/synthetic-test-key.pem"
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&private_key, fs::Permissions::from_mode(0o600)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            let denied = r#"{"permissions":{"contents":"read","pull_requests":"read"}}"#;
            let mut pending: BTreeMap<_, _> =
                (0..8).map(|_| request(&listener, deadline)).collect();
            assert_eq!(pending.len(), 8);
            assert!(
                (1..=8).all(|id| pending.contains_key(&format!("GET /app/installations/{id}")))
            );
            // With all eight blocked, the ninth must not arrive until a slot is freed.
            let quiet = Instant::now() + Duration::from_millis(100);
            while Instant::now() < quiet {
                assert!(
                    matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock)
                );
                thread::sleep(Duration::from_millis(5));
            }
            reply(
                pending.remove("GET /app/installations/8").unwrap(),
                200,
                denied,
            );
            let (ninth, socket) = request(&listener, deadline);
            assert_eq!(ninth, "GET /app/installations/9");
            reply(socket, 200, denied);
            // The first two repositories are still blocked after the last one is admitted.
            let responses = [
                (
                    "GET /app/installations/1",
                    200,
                    r#"{"permissions":{"contents":"write","pull_requests":"write","issues":"write"}}"#,
                ),
                (
                    "POST /app/installations/1/access_tokens",
                    403,
                    "Bearer denial-sentinel",
                ),
                (
                    "GET /app/installations/2",
                    200,
                    r#"{"permissions":{"contents":"write","pull_requests":"write","issues":"read"}}"#,
                ),
                (
                    "POST /app/installations/2/access_tokens",
                    201,
                    r#"{"token":"credential-sentinel","expires_at":"2099-01-01T00:00:00Z"}"#,
                ),
                ("GET /repos/o/repo2", 403, "body-sentinel"),
                (
                    "GET /app/installations/3",
                    200,
                    r#"{"permissions":{"contents":"read","pull_requests":"read"}}"#,
                ),
            ];
            for (expected, status, body) in responses {
                let socket = pending.remove(expected).unwrap_or_else(|| {
                    let (received, socket) = request(&listener, deadline);
                    assert_eq!(received, expected);
                    socket
                });
                reply(socket, status, body);
            }
            for socket in pending.into_values() {
                reply(socket, 200, denied);
            }
        });
        let installations: BTreeMap<_, _> = (1..=9).map(|id| (format!("o/repo{id}"), id)).collect();
        let repos: Vec<_> = installations.keys().cloned().collect();
        let auth = AppAuth::with_options(
            11,
            private_key,
            installations,
            None,
            &format!("http://{address}/"),
            Duration::from_secs(2),
            Arc::new(|| 1_800_000_000_000),
        )
        .unwrap();
        let mut output = CheckOutput::default();
        super::super::runtime()
            .unwrap()
            .block_on(inspect_repositories(
                &mut output,
                &auth,
                repos.clone(),
                "",
                &ChildEnv::new(),
                "/usr/bin/false",
                &Progress::default(),
            ));
        server.join().unwrap();
        let text = output.outcome.stdout;
        assert_eq!(output.outcome.code, 1);
        assert!(!text.contains("sentinel"));
        let installation_order: Vec<_> = text
            .lines()
            .filter_map(|line| line.strip_prefix("[pass] github-installation:"))
            .map(|line| line.strip_suffix(": installation found").unwrap())
            .collect();
        assert_eq!(installation_order, repos);
        assert!(
            text.contains("GitHub App POST /app/installations/1/access_tokens failed: HTTP 403")
        );
        assert!(text.contains("GitHub App GET /repos/o/repo2 failed: HTTP 403"));
        let expected = [
            "[fail] github-token:o/repo1:",
            "[fail] github-installation-issues:o/repo2:",
            "[pass] github-token:o/repo2:",
            "[fail] github-repo-read:o/repo2:",
            "[warn] github-thread-resolve:o/repo2:",
            "[fail] github-installation-permissions:o/repo3:",
        ];
        let positions = expected.map(|line| {
            text.find(line)
                .unwrap_or_else(|| panic!("missing {line}: {text}"))
        });
        assert!(positions.windows(2).all(|window| window[0] < window[1]));
    }
}
