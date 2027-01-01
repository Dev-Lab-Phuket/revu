use super::*;
use revu_core::test_support::TEST_WATCHDOG;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Mutex;

const KEY: &[u8] = include_bytes!("../fixtures/providers_vcs/synthetic-test-key.pem");
const EXPIRES: &str = "2026-01-02T04:04:05Z";
fn clock() -> i64 {
    1_767_323_045_000
}
fn setup(
    fake: &Fake,
    server: &http::Server,
    overrides: BTreeMap<String, u64>,
    state: Option<Arc<Mutex<state::db::StateDb>>>,
    timeout: Duration,
) -> AppAuth {
    let key = fake.path("fixture.pem");
    fs::write(&key, KEY).unwrap();
    AppAuth::with_options(
        99,
        key,
        overrides,
        state,
        &server.origin(),
        timeout,
        Arc::new(clock),
    )
    .unwrap()
}

pub(super) fn app_identity_jwt_requests_cache_and_probes() {
    let vector: Value =
        serde_json::from_str(include_str!("../fixtures/providers_vcs/app-jwt.json")).unwrap();
    assert_eq!(
        chrono::DateTime::parse_from_rfc3339(vector["clock"].as_str().unwrap())
            .unwrap()
            .timestamp_millis(),
        clock()
    );
    let signer = || sign_app_jwt(vector["appId"].as_u64().unwrap(), KEY, clock()).unwrap();
    let jwt = signer();
    assert_eq!(
        revu_core::digest::lower_hex(&Sha256::digest(jwt.as_bytes())),
        vector["jwtSha256"].as_str().unwrap()
    );
    assert!(sign_app_jwt(0, KEY, clock()).is_err());
    assert!(sign_app_jwt(99, b"not a key", clock()).is_err());
    let mut fake = Fake::new("case \"$*\" in --version) printf ok;; 'auth status') exit 88;; esac");
    let server = http::Server::bind();
    let db = Arc::new(Mutex::new(
        state::db::StateDb::open(fake.path("state.db")).unwrap(),
    ));
    db.lock()
        .unwrap()
        .set_repo_installation("example/override", 999)
        .unwrap();
    let app = setup(
        &fake,
        &server,
        BTreeMap::from([("Example/Override".into(), 2)]),
        Some(db.clone()),
        TEST_WATCHDOG,
    );
    fake.gh = fake.gh.app(Arc::new(app.clone()), None).unwrap();
    let oracle: Value = serde_json::from_str(include_str!(
        "../../../revu/tests/golden/providers_vcs/oracle.json"
    ))
    .unwrap();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let expected = [
                (401, "{\"private\":\"do not disclose\"}".into(), "GET", "/app", jwt.clone()),
                (200, json!({"slug":"synthetic"}).to_string(), "GET", "/app", jwt.clone()),
                (200, json!({"id":41}).to_string(), "GET", "/repos/example/project/installation", jwt.clone()),
                (201, json!({"token":"installation-only-token","expires_at":EXPIRES}).to_string(), "POST", "/app/installations/41/access_tokens", jwt.clone()),
                (200, json!({"permissions":{"issues":"write","contents":"read","pull_requests":"write"}}).to_string(), "GET", "/app/installations/41", jwt.clone()),
                (200, json!({"full_name":"example/project","private":true}).to_string(), "GET", "/repos/example/project", "installation-only-token".into()),
                (403, "{}".into(), "GET", "/repos/example/project", "installation-only-token".into()),
                (403, "{}".into(), "GET", "/app/installations/41", jwt.clone()),
                (200, "[]".into(), "GET", "/app/installations/41", jwt.clone()),
                (200, "{\"id\":-5}".into(), "GET", "/repos/example/bad/installation", jwt.clone()),
            ];
            for (index, (status, body, method, path, expected_bearer)) in expected.into_iter().enumerate() {
                let request = server.reply_with(|request| {
                    if request.header("user-agent") == Some("revu") {
                        (status, body.as_str())
                    } else {
                        (403, "User-Agent required")
                    }
                }).unwrap();
                assert_eq!(request.header("user-agent"), Some("revu"));
                assert_eq!((request.method.as_str(), request.target.as_str()), (method, path));
                let bearer = request.header("authorization").unwrap();
                assert!(bearer.strip_prefix("Bearer ").is_some_and(|key| key == expected_bearer));
                assert!(request.body.is_empty());
                if (1..=3).contains(&index) {
                    assert_eq!(json!({"method":method,"path":path,"accept":request.header("accept"),"version":request.header("x-github-api-version"),"authorizationScheme":bearer.split_once(' ').unwrap().0}), oracle["appRequests"][index-1]);
                }
            }
        });
        run(async {
            let error = fake.gh.current_user().await.unwrap_err();
            assert!(matches!(error, GhError::AppHttp { status: 401, .. }));
            assert!(!error.to_string().contains("do not disclose"));
            assert_eq!(fake.gh.current_user().await.unwrap(), "synthetic[bot]");
            assert_eq!(fake.gh.current_user().await.unwrap(), "synthetic[bot]");
            assert_eq!(
                app.resolve_installation("example/override").await.unwrap(),
                2
            );
            assert!(app.token_for_repo("example/project").await.is_ok());
            assert!(app.token_for_repo("EXAMPLE/PROJECT").await.is_ok());
            assert_eq!(
                app.installation_permissions("example/project")
                    .await
                    .unwrap()
                    .contents
                    .as_deref(),
                Some("read")
            );
            assert_eq!(
                app.repo_read_probe("example", "project")
                    .await
                    .unwrap()
                    .private,
                Some(true)
            );
            assert!(matches!(
                app.repo_read_probe("example", "project").await,
                Err(GhError::AppHttp { status: 403, .. })
            ));
            assert!(matches!(
                app.installation_permissions("example/project").await,
                Err(GhError::AppHttp { status: 403, .. })
            ));
            assert!(matches!(
                app.installation_permissions("example/project").await,
                Err(GhError::Malformed(_))
            ));
            assert!(app.resolve_installation("example/bad").await.is_err());
            assert!(
                db.lock()
                    .unwrap()
                    .get_repo_installation("example/bad")
                    .unwrap()
                    .is_none()
            );
            assert_eq!(
                db.lock()
                    .unwrap()
                    .get_repo_installation("example/project")
                    .unwrap(),
                Some(41)
            );
            assert_eq!(fake.gh.check().await.unwrap(), "gh transport ok");
        });
        worker.join().unwrap();
    });
    assert_eq!(fake.calls(), "--version\n");
    let secret = b"installation-only-token";
    for name in ["state.db", "state.db-wal"] {
        if let Ok(bytes) = fs::read(fake.path(name)) {
            assert!(!bytes.windows(secret.len()).any(|window| window == secret));
        }
    }
}

#[test]
fn providers_vcs_app_pkcs1_and_pkcs8_sign_identical_valid_jwts() {
    use base64::{
        Engine,
        engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    };
    use jsonwebtoken::{Algorithm, DecodingKey, crypto::verify};

    // Read a DER tag and length from the synthetic fixture, advancing to the next field.
    fn field<'a>(input: &mut &'a [u8], tag: u8) -> &'a [u8] {
        assert_eq!(input[0], tag);
        let length = input[1];
        *input = &input[2..];
        let length = if length < 128 {
            usize::from(length)
        } else {
            let bytes = usize::from(length & 0x7f);
            assert!((1..=size_of::<usize>()).contains(&bytes));
            let (encoded, rest) = input.split_at(bytes);
            *input = rest;
            encoded
                .iter()
                .fold(0, |length, &byte| (length << 8) | usize::from(byte))
        };
        let (value, rest) = input.split_at(length);
        *input = rest;
        value
    }

    // PrivateKeyInfo contains a version, algorithm identifier and PKCS#1 OCTET STRING.
    let encoded: String = std::str::from_utf8(KEY)
        .unwrap()
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .collect();
    let der = STANDARD.decode(encoded).unwrap();
    let mut input = der.as_slice();
    let mut info = field(&mut input, 0x30);
    assert!(input.is_empty());
    assert_eq!(field(&mut info, 0x02), &[0]);
    field(&mut info, 0x30);
    let private_key = field(&mut info, 0x04);
    assert!(info.is_empty());

    let label = "RSA PRIVATE KEY";
    let mut pkcs1 = format!("-----BEGIN {label}-----\n");
    for line in STANDARD.encode(private_key).as_bytes().chunks(64) {
        pkcs1.push_str(std::str::from_utf8(line).unwrap());
        pkcs1.push('\n');
    }
    pkcs1.push_str(&format!("-----END {label}-----\n"));
    let public = DecodingKey::from_rsa_pem(include_bytes!(
        "../fixtures/providers_vcs/synthetic-test-key-public.pem"
    ))
    .unwrap();
    for key_bytes in [KEY, pkcs1.as_bytes()] {
        let fake = Fake::new("exit 94");
        let server = http::Server::bind();
        let app = setup(
            &fake,
            &server,
            BTreeMap::from([("example/project".into(), 41)]),
            None,
            TEST_WATCHDOG,
        );
        fs::write(fake.path("fixture.pem"), key_bytes).unwrap();
        let expected = sign_app_jwt(99, KEY, clock()).unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let request = server
                    .reply(
                        201,
                        &json!({"token":"fixture-installation-token","expires_at":EXPIRES})
                            .to_string(),
                    )
                    .unwrap();
                assert_eq!(request.method, "POST");
                assert_eq!(request.target, "/app/installations/41/access_tokens");
                let jwt = request
                    .header("authorization")
                    .unwrap()
                    .strip_prefix("Bearer ")
                    .unwrap();
                assert!(jwt == expected, "JWT parity mismatch");
                let (message, signature) = jwt.rsplit_once('.').unwrap();
                let (header, claims) = message.split_once('.').unwrap();
                let decode = |part| {
                    serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap()
                };
                assert_eq!(decode(header), json!({"alg":"RS256","typ":"JWT"}));
                let now = clock() / 1000;
                assert_eq!(decode(claims), json!({"iss":99,"iat":now-60,"exp":now+540}));
                assert!(verify(signature, message.as_bytes(), &public, Algorithm::RS256).unwrap());
            });
            assert!(run(app.token_for_repo("example/project")).is_ok());
        });
    }
}

#[test]
fn providers_vcs_app_connection_failure_is_not_a_generic_token_error() {
    let mut fake = Fake::new("exit 94");
    // Port zero cannot be allocated to a listening socket, so no parallel
    // fixture can acquire the destination before this request.
    let origin = "http://127.0.0.1:0";
    assert!(
        origin.ends_with(":0"),
        "unavailable fixture must use port zero"
    );
    let key = fake.path("fixture.pem");
    fs::write(&key, KEY).unwrap();
    let app = AppAuth::with_options(
        99,
        key,
        BTreeMap::new(),
        None,
        origin,
        Duration::from_secs(2),
        Arc::new(clock),
    )
    .unwrap();
    fake.gh = fake.gh.app(Arc::new(app), None).unwrap();
    let error = run(fake.gh.pull_request(&reference())).unwrap_err();
    assert_eq!(
        error.to_string(),
        "GitHub App connection or TLS handshake failed"
    );
    assert!(fake.calls().is_empty());
}

#[test]
fn providers_vcs_app_auth_denials_preserve_safe_diagnostics_without_dispatch() {
    let mut fake = Fake::new("exit 94");
    let server = http::Server::bind();
    let app = setup(&fake, &server, BTreeMap::new(), None, TEST_WATCHDOG);
    fake.gh = fake.gh.app(Arc::new(app), None).unwrap();
    let jwt = sign_app_jwt(99, KEY, clock()).unwrap();
    let secret = format!("body-sentinel {jwt} token-sentinel");
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let request = server.reply(403, &secret).unwrap();
            assert_eq!(request.target, "/repos/example/project/installation");
            let request = server.reply(200, r#"{"id":41}"#).unwrap();
            assert_eq!(request.target, "/repos/example/project/installation");
            let request = server.reply(401, &secret).unwrap();
            assert_eq!(request.target, "/app/installations/41/access_tokens");
        });
        run(async {
            let read = fake.gh.pull_request(&reference()).await.unwrap_err();
            let write = fake
                .gh
                .resolve_thread(&reference(), "T", WriteOptions::default())
                .await
                .unwrap_err();
            assert_eq!(
                read.to_string(),
                "GitHub App GET /repos/example/project/installation failed: HTTP 403"
            );
            assert!(write.not_dispatched());
            assert_eq!(
                write.to_string(),
                "GitHub write not dispatched: GitHub App POST /app/installations/41/access_tokens failed: HTTP 401"
            );
            for error in [read, write] {
                let diagnostic = format!("{error} {error:?}");
                assert!(!diagnostic.contains("sentinel"));
                assert!(!diagnostic.contains(&jwt));
            }
            assert!(fake.calls().is_empty());
        });
    });
}

#[test]
fn providers_vcs_app_key_paths_are_bound_to_trusted_config_directory() {
    let fake = Fake::new("exit 94");
    let invocation = fake.path("invocation");
    let checkout = fake.path("checkout");
    let subdir = checkout.join("subdir");
    let home = fake.path("home");
    for directory in [&invocation, &checkout, &subdir, &home] {
        fs::create_dir(directory).unwrap();
    }
    let key = invocation.join("app.pem");
    fs::write(&key, "invalid-key-sentinel").unwrap();
    fs::write(home.join("app.pem"), "invalid-key-sentinel").unwrap();
    let env = [("HOME".into(), home.as_os_str().to_owned())]
        .into_iter()
        .collect();
    fs::write(subdir.join("app.pem"), "invalid-key-sentinel").unwrap();
    for (directory, path) in [
        (invocation.as_path(), "app.pem"),
        (subdir.as_path(), "app.pem"),
        (checkout.as_path(), key.to_str().unwrap()),
        (checkout.as_path(), "~/app.pem"),
    ] {
        let settings = format!(
            "[github]\nauth='app'\napp_id=99\nprivate_key_path={}\n",
            json!(path)
        );
        let config = revu_core::config::parse_config(&settings, Some(&home), directory).unwrap();
        // The public config representation remains the original setting.
        assert_eq!(config["github"]["private_key_path"], path);
        assert_eq!(serde_json::to_value(&config).unwrap(), *config.as_value());
        let provider = github_provider(&config, fake.path("gh"), &env, None, None).unwrap();
        let error =
            run(provider.current_pr_number(&checkout, Some("example/project"))).unwrap_err();
        assert_eq!(
            error.to_string(),
            "invalid GitHub App private key",
            "{path}"
        );
    }
    assert!(fake.calls().is_empty());
}

#[test]
fn providers_vcs_app_feedback_retries_resolution_after_token_refresh_denial() {
    use revu_engine::{
        feedback::run::{FeedbackOptions, run_feedback},
        memory::learnings::LearningStore,
    };

    for status in [401, 403] {
        // Once the acknowledgement has returned, expire the first installation
        // token. The file written by the subprocess is the clock's trigger.
        let mut fake = Fake::new(
            r#"
case "$*" in
  'pr view '*) /bin/cat pull.json;;
  'api graphql '*)
    request=$(/bin/cat)
    case "$request" in
      *addPullRequestReviewThreadReply*)
        printf 'ack\n' >> effects
        /bin/cp acked.json thread.json
        /bin/cat ack-response.json;;
      *resolveReviewThread*)
        printf 'resolve\n' >> effects
        printf '%s' '{"data":{"resolveReviewThread":{"thread":{"isResolved":true}}}}';;
      *RevuReviewThreads*)
        if [ -f effects ]; then : > relisted; fi
        /bin/cat thread.json;;
      *) exit 94;;
    esac;;
  *) exit 94;;
esac"#,
        );
        let fp = "a".repeat(40);
        let comment = |id, body: &str, author, kind, sec| {
            json!({
                "id":id,"body":body,"author":{"login":author,"__typename":kind},
                "path":"sample.rs","originalLine":1,
                "createdAt":format!("2026-01-01T00:00:0{sec}Z")
            })
        };
        let mut comments = vec![
            comment(
                "original",
                &format!("Finding\n<!-- revu:{fp} -->"),
                "revu[bot]",
                "Bot",
                0,
            ),
            comment("human", "Good catch", "author", "User", 1),
        ];
        let graph = |comments: &[Value]| {
            json!({"data":{"repository":{"pullRequest":{"reviewThreads":{
            "pageInfo":{"hasNextPage":false},"nodes":[{"id":"thread","path":"sample.rs","line":1,
            "isResolved":false,"viewerCanResolve":false,"comments":{"nodes":comments,"pageInfo":{"hasNextPage":false}}}]
        }}}}}).to_string()
        };
        fs::write(fake.path("thread.json"), graph(&comments)).unwrap();
        comments.push(comment("ack", ACK_MARKER, "revu[bot]", "Bot", 2));
        fs::write(fake.path("acked.json"), graph(&comments)).unwrap();
        let ack_body = format!(
            "{ACK_MARKER}\nNoted. Recorded accepted.\nResolve manually if automatic resolution is unavailable or rejected."
        );
        fs::write(
            fake.path("ack-response.json"),
            json!({"data":{"addPullRequestReviewThreadReply":{
                "clientMutationId":mutation_id("reply", "thread", &ack_body)
            }}})
            .to_string(),
        )
        .unwrap();
        fs::write(
            fake.path("pull.json"),
            json!({"number":12,"baseRefName":"main","headRefName":"branch",
            "baseRefOid":"1".repeat(40),"headRefOid":"2".repeat(40),"author":{"login":"author"}})
            .to_string(),
        )
        .unwrap();

        let server = http::Server::bind();
        let key = fake.path("fixture.pem");
        fs::write(&key, KEY).unwrap();
        let effects = fake.path("effects");
        let app = AppAuth::with_options(
            99,
            key,
            BTreeMap::from([("example/project".into(), 41)]),
            None,
            &server.origin(),
            TEST_WATCHDOG,
            Arc::new({
                let relisted = fake.path("relisted");
                move || {
                    if relisted.exists() {
                        clock() + 56 * 60_000
                    } else {
                        clock()
                    }
                }
            }),
        )
        .unwrap();
        fake.gh = fake.gh.app(Arc::new(app), None).unwrap();
        let state_path = fake.path("state.db");
        let db = state::db::StateDb::open(&state_path).unwrap();
        db.connection().execute_batch("INSERT INTO prs(repo,number,updated_at) VALUES ('example/project',12,'2026-01-01T00:00:00.000Z')").unwrap();
        db.connection().execute("INSERT INTO findings(repo,pr,fingerprint,file,line,severity,comment_id,posted_at,last_seen_comment_id,last_seen_at) VALUES ('example/project',12,?1,'sample.rs',1,'medium','original','2026-01-01T00:00:00.000Z','original','2026-01-01T00:00:00.000Z')",[&fp]).unwrap();
        let config =
            revu_core::config::parse_config("", Some(fake.dir.path()), fake.dir.path()).unwrap();
        let store = LearningStore::new(&fake.path("learnings.yaml")).unwrap();
        let sync = || {
            run(run_feedback(FeedbackOptions {
                checkout: fake.dir.path(),
                tmp: fake.dir.path(),
                home: Some(fake.dir.path()),
                config_dir: fake.dir.path(),
                config: &config,
                reference: &reference(),
                provider: &fake.gh,
                state: &db,
                state_path: &state_path,
                store: &store,
                teachers: &Default::default(),
                expected_bot: Some("revu[bot]"),
                overrides: &Default::default(),
                allow_models: &|| false,
                env: &Default::default(),
                cancel: &Default::default(),
            }))
            .unwrap()
        };
        let cursor = || {
            let row = db
                .lookup_feedback_state("example/project", 12, &fp)
                .unwrap()
                .unwrap();
            (row.last_seen_comment_id, row.last_seen_at)
        };
        let before = cursor();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let endpoint = "/app/installations/41/access_tokens";
                assert_eq!(
                    server
                        .reply(
                            201,
                            &json!({"token":"fixture-first","expires_at":EXPIRES}).to_string()
                        )
                        .unwrap()
                        .target,
                    endpoint
                );
                assert_eq!(
                    server.reply(status, "body-sentinel").unwrap().target,
                    endpoint
                );
                assert_eq!(
                    server
                        .reply(
                            201,
                            &json!({"token":"fixture-second","expires_at":"2026-01-02T05:04:05Z"})
                                .to_string()
                        )
                        .unwrap()
                        .target,
                    endpoint
                );
            });
            let first = sync();
            let after_failure = cursor();
            let first_effects = fs::read_to_string(&effects).unwrap();
            let second = sync();
            assert!(first.partial);
            assert_eq!((first.acked, first.resolved), (1, 0));
            assert_eq!(first_effects, "ack\n");
            assert_eq!(after_failure, before, "HTTP {status} consumed feedback");
            assert!(first.diagnostics.iter().any(|diagnostic| diagnostic.contains(&format!("GitHub write not dispatched: GitHub App POST /app/installations/41/access_tokens failed: HTTP {status}"))), "{:?}", first.diagnostics);
            assert!(
                first
                    .diagnostics
                    .iter()
                    .all(|diagnostic| !diagnostic.contains("sentinel")
                        && !diagnostic.contains("resolve manually"))
            );
            assert!(!second.partial, "{:?}", second.diagnostics);
            assert_eq!((second.acked, second.resolved), (0, 1));
            assert_eq!(fs::read_to_string(&effects).unwrap(), "ack\nresolve\n");
            assert_eq!(
                cursor(),
                (
                    Some("human".into()),
                    Some("2026-01-01T00:00:01.000Z".into())
                )
            );
        });
    }
}

#[test]
fn providers_vcs_app_refreshes_cached_token_inside_expiry_window() {
    use std::sync::atomic::{AtomicI64, Ordering};

    let fake = Fake::new("exit 94");
    let server = http::Server::bind();
    let key = fake.path("fixture.pem");
    fs::write(&key, KEY).unwrap();
    let now = Arc::new(AtomicI64::new(clock()));
    let app = AppAuth::with_options(
        99,
        key,
        BTreeMap::from([("example/project".into(), 41)]),
        None,
        &server.origin(),
        TEST_WATCHDOG,
        Arc::new({
            let now = now.clone();
            move || now.load(Ordering::Relaxed)
        }),
    )
    .unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for (token, expiry) in [("first", EXPIRES), ("second", "2026-01-02T05:04:05Z")] {
                let request = server
                    .reply(201, &json!({"token":token,"expires_at":expiry}).to_string())
                    .unwrap();
                assert_eq!(request.method, "POST");
                assert_eq!(request.target, "/app/installations/41/access_tokens");
            }
        });
        run(async {
            assert_eq!(
                app.token_for_repo("example/project").await.unwrap(),
                "first"
            );
            now.store(clock() + 55 * 60_000, Ordering::Relaxed);
            assert_eq!(
                app.token_for_repo("example/project").await.unwrap(),
                "first"
            );
            now.store(clock() + 56 * 60_000, Ordering::Relaxed);
            assert_eq!(
                app.token_for_repo("example/project").await.unwrap(),
                "second"
            );
            assert_eq!(
                app.token_for_repo("example/project").await.unwrap(),
                "second"
            );
        });
    });
}

#[test]
fn providers_vcs_app_contended_cache_write_allows_cancellation() {
    let mut fake = Fake::new("exit 94");
    let server = http::Server::bind();
    let path = fake.path("state.db");
    let db = Arc::new(Mutex::new(state::db::StateDb::open(&path).unwrap()));
    let writer = rusqlite::Connection::open(&path).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    let app = setup(
        &fake,
        &server,
        BTreeMap::new(),
        Some(db.clone()),
        TEST_WATCHDOG,
    );
    fake.gh = fake.gh.app(Arc::new(app), None).unwrap();
    let (replied, reply) = tokio::sync::oneshot::channel();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let request = server.reply(200, r#"{"id":41}"#).unwrap();
            assert_eq!(request.target, "/repos/example/project/installation");
            replied.send(()).unwrap();
        });
        run(async {
            let cancellation = Cancellation::default();
            let pr = reference();
            let (result, contended) = tokio::join!(
                fake.gh.resolve_thread(
                    &pr,
                    "T",
                    WriteOptions {
                        cancellation: Some(&cancellation),
                        before_write: None,
                    }
                ),
                async {
                    let contended = tokio::time::timeout(Duration::from_secs(2), async {
                        reply.await.unwrap();
                        // Discovery has already missed the cache. The connection mutex is
                        // now held only when the upsert starts waiting for the other writer.
                        while db.try_lock().is_ok() {
                            tokio::time::sleep(Duration::from_millis(5)).await;
                        }
                    })
                    .await;
                    cancellation.cancel();
                    contended
                }
            );
            writer.execute_batch("ROLLBACK").unwrap();
            contended.expect("executor never observed the contended cache write");
            assert!(result.unwrap_err().not_dispatched());
            assert!(fake.calls().is_empty());
        });
    });
    assert_eq!(
        db.lock()
            .unwrap()
            .get_repo_installation("example/project")
            .unwrap(),
        Some(41)
    );
}

#[test]
fn providers_vcs_app_missing_slug_retries_and_mint_failure_refresh() {
    let fake = Fake::new("exit 94");
    let server = http::Server::bind();
    let app = setup(
        &fake,
        &server,
        BTreeMap::from([("example/project".into(), 41), ("other/project".into(), 41)]),
        None,
        TEST_WATCHDOG,
    );
    let verify = |path: &str, status, body: &str| {
        let got = server.reply(status, body).unwrap();
        assert_eq!(got.target, path);
    };
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            verify("/app", 200, "{\"name\":\"not a slug\"}");
            verify("/app", 200, "{\"slug\":\"revu\"}");
            let endpoint = "/app/installations/41/access_tokens";
            verify(endpoint, 201, "{\"expires_at\":\"2026-01-02T04:04:05Z\"}");
            verify(
                endpoint,
                201,
                "{\"token\":\"bad-expiry\",\"expires_at\":\"bad\"}",
            );
            verify(
                endpoint,
                201,
                "{\"token\":\"near-expiry\",\"expires_at\":\"2026-01-02T03:05:05Z\"}",
            );
            verify(
                endpoint,
                201,
                &json!({"token":"okay","expires_at":EXPIRES}).to_string(),
            );
        });
        run(async {
            assert!(
                app.identity()
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("missing slug")
            );
            assert_eq!(app.identity().await.unwrap().slug, "revu");
            for expected in ["missing token", "invalid expiry", "too soon"] {
                let error = app.token_for_repo("example/project").await.unwrap_err();
                assert!(error.to_string().contains(expected));
            }
            let (one, two) = tokio::join!(
                app.token_for_repo("example/project"),
                app.token_for_repo("other/project")
            );
            assert_eq!((one.unwrap(), two.unwrap()), ("okay".into(), "okay".into()));
        });
        worker.join().unwrap();
    });
    assert!(fake.calls().is_empty());
}

#[test]
fn providers_vcs_cancelled_app_mint_cannot_dispatch_and_probes_are_bounded() {
    let mut fake = Fake::new("exit 94");
    let server = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
    server.set_nonblocking(true).unwrap();
    let accept = || {
        let start = std::time::Instant::now();
        loop {
            match server.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    return stream;
                }
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        && start.elapsed() < Duration::from_secs(3) =>
                {
                    std::thread::sleep(Duration::from_millis(2))
                }
                Err(error) => panic!("fixture request missing: {error}"),
            }
        }
    };
    let key = fake.path("app-fixture.pem");
    fs::write(&key, KEY).unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    let overrides = BTreeMap::from([("example/project".into(), 41)]);
    let app = AppAuth::with_options(
        99,
        key.clone(),
        overrides.clone(),
        None,
        &origin,
        Duration::from_secs(2),
        Arc::new(clock),
    )
    .unwrap();
    fake.gh = fake.gh.app(Arc::new(app.clone()), None).unwrap();
    let started = tokio::sync::Notify::new();
    let (release, receive) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let started_ref = &started;
        let accept_ref = &accept;
        let worker = scope.spawn(move || {
            use std::io::{Read, Write};
            let mut stream = accept_ref();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
                assert!(
                    request.len() < 8192,
                    "token request headers exceeded fixture bound"
                );
            }
            started_ref.notify_one();
            assert!(request.starts_with(b"POST /app/installations/41/access_tokens "));
            receive.recv_timeout(Duration::from_secs(2)).unwrap();
            let body = json!({"token":"minted-later","expires_at":EXPIRES}).to_string();
            write!(
                stream,
                "HTTP/1.1 201 Created\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        run(async {
            let pr = reference();
            let cancellation = Cancellation::default();
            let (result, ()) = tokio::join!(
                fake.gh.resolve_thread(
                    &pr,
                    "T",
                    WriteOptions {
                        cancellation: Some(&cancellation),
                        before_write: None
                    }
                ),
                async {
                    tokio::time::timeout(Duration::from_secs(4), started.notified())
                        .await
                        .expect("mint did not reach fixture server");
                    cancellation.cancel();
                }
            );
            assert!(result.unwrap_err().not_dispatched());
            release.send(()).unwrap();
            assert_eq!(
                app.token_for_repo("example/project").await.unwrap(),
                "minted-later"
            );
            assert!(fake.calls().is_empty());
        });
        worker.join().unwrap();
    });
    let slow = AppAuth::with_options(
        99,
        key,
        overrides,
        None,
        &origin,
        Duration::from_millis(100),
        Arc::new(clock),
    )
    .unwrap();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let _stream = accept();
            std::thread::sleep(Duration::from_millis(300));
        });
        let error = run(slow.installation_permissions("example/project")).unwrap_err();
        assert!(error.to_string().contains("timed out"));
        assert!(!error.to_string().contains("fixture.pem"));
        worker.join().unwrap();
    });
    let bad = AppAuth::with_options(
        99,
        fake.path("missing-secret.pem"),
        BTreeMap::new(),
        None,
        &origin,
        Duration::from_millis(100),
        Arc::new(clock),
    )
    .unwrap();
    let error = run(bad.identity()).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("could not read GitHub App private key")
    );
    assert!(!error.to_string().contains("missing-secret.pem"));
}

#[test]
fn providers_vcs_repository_scoped_tokens_and_ordinary_routing() {
    let ambient = [
        ("GH_TOKEN", "ambient-gh"),
        ("GITHUB_TOKEN", "ambient-github"),
        ("GH_HOST", "enterprise.invalid"),
        ("GH_CONFIG_DIR", "ambient-config"),
        ("GH_REPO", "ambient-repo"),
        ("GH_ENTERPRISE_TOKEN", "ambient-enterprise"),
    ];
    let script = r#"
printf '%s|%s|%s|%s|%s|%s\n' "${GH_TOKEN-unset}" "${GITHUB_TOKEN-unset}" "${GH_HOST-unset}" "${GH_CONFIG_DIR-unset}" "${GH_REPO-unset}" "${GH_ENTERPRISE_TOKEN-unset}" >> env
case "$*" in
  'api user --jq .login') printf 'ordinary-user\n';;
  --version|'auth status') printf ok;;
  'api repos/'*'/actions/runs?'*) /bin/cat workflow;;
  'api repos/'*'/actions/runs/44/artifacts?'*) printf '%s' '[{"total_count":1,"artifacts":[{"id":45,"name":"report","expired":false}]}]';;
  'api repos/'*'/actions/artifacts/45/zip'*) printf artifact;;
  'api graphql '*) /bin/cat >/dev/null; printf '%s' '{"data":{"resolveReviewThread":{"thread":{"isResolved":true}}}}';;
  *) printf '%s' '{"permission":"read"}';;
esac"#;
    let mut fake = Fake::with_env(script, &ambient);
    let config = revu_core::config::parse_config(
        "[github]\nauth = 'gh'\n",
        Some(fake.dir.path()),
        fake.dir.path(),
    )
    .unwrap();
    let env = ambient.map(|(name, value)| (name.into(), value.into()));
    let mut env: revu_core::child_env::ChildEnv = env.into_iter().collect();
    env.insert("FIXTURE".into(), fake.dir.path().into());
    fake.gh = github_provider(&config, fake.path("gh"), &env, None, None).unwrap();
    run(async {
        assert_eq!(fake.gh.current_user().await.unwrap(), "ordinary-user");
        assert_eq!(fake.gh.check().await.unwrap(), "gh ok");
    });
    assert_eq!(
        fake.calls(),
        "api user --jq .login\n--version\nauth status\n"
    );
    assert!(fs::read_to_string(fake.path("env")).unwrap().lines().all(|line| line == "ambient-gh|ambient-github|enterprise.invalid|ambient-config|ambient-repo|ambient-enterprise"));
    fs::remove_file(fake.path("env")).unwrap();
    fs::remove_file(fake.path("calls")).unwrap();
    let server = http::Server::bind();
    let app = setup(
        &fake,
        &server,
        BTreeMap::from([("example/project".into(), 41), ("other/project".into(), 42)]),
        None,
        TEST_WATCHDOG,
    );
    fake.gh = fake.gh.app(Arc::new(app), None).unwrap();
    let sha = "1".repeat(40);
    fs::write(
        fake.path("workflow"),
        json!([{"total_count":1,"workflow_runs":[{"id":44,"head_sha":sha,"status":"completed"}]}])
            .to_string(),
    )
    .unwrap();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            for (id, token) in [(41, "target-one"), (42, "target-two")] {
                let request = server
                    .reply(
                        201,
                        &json!({"token":token,"expires_at":EXPIRES}).to_string(),
                    )
                    .unwrap();
                assert_eq!(
                    request.target,
                    format!("/app/installations/{id}/access_tokens")
                );
            }
        });
        run(async {
            assert!(
                fake.gh
                    .current_pr_number(fake.dir.path(), None)
                    .await
                    .is_err()
            );
            for repo in ["example/project", "other/project"] {
                let pr = PrRef {
                    repo: repo.into(),
                    ..reference()
                };
                assert_eq!(
                    fake.gh
                        .collaborator_permission(&pr, "somebody")
                        .await
                        .unwrap(),
                    CollaboratorPermission::Read
                );
                fake.gh
                    .resolve_thread(&pr, "T", WriteOptions::default())
                    .await
                    .unwrap();
                assert_eq!(
                    fake.gh
                        .download_artifact(repo, &sha, "report", &fake.path("artifact"))
                        .await
                        .unwrap(),
                    ArtifactStatus::Ok
                );
            }
            assert_eq!(fake.gh.check().await.unwrap(), "gh transport ok");
        });
        worker.join().unwrap();
    });
    let env = fs::read_to_string(fake.path("env")).unwrap();
    let expected: Vec<_> = ["target-one|target-one|unset|unset|unset|unset"; 5]
        .into_iter()
        .chain(["target-two|target-two|unset|unset|unset|unset"; 5])
        .chain(["unset|unset|unset|unset|unset|unset"])
        .collect();
    assert_eq!(env.lines().collect::<Vec<_>>(), expected);
    let calls = fake.calls();
    assert_eq!(calls.matches("--hostname github.com").count(), 10);
    assert!(calls.contains("repos/example/project/actions/artifacts/45/zip"));
    assert!(calls.contains("repos/other/project/actions/artifacts/45/zip"));
}
