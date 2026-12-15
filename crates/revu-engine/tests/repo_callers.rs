use revu_core::child_env::ChildEnv;
use revu_core::input::declarations::DeclarationKind;
use revu_core::test_support::TestContext;
use revu_engine::input::chunk::{
    CallerContext, CallerSite, CallerStatus, ChunkMeta, ChunkWork, ExportRef, ReviewChunk,
    RuntimeChunkMeta,
};
use revu_engine::input::git::callers::{
    CallerEvidence, CallerEvidenceProvider, EvidenceLimits, EvidenceRequest, enrich_caller_context,
};
use revu_engine::input::git::local::{
    PrepareContext, PreparedInput, prepare_commit_input, prepare_staged_input,
};
use revu_engine::input::git::{Git, GitOptions};
use revu_engine::input::reviewed_source::REVIEWED_SOURCE_BYTES;
use std::fs;
use std::io;

struct Fixture {
    test: TestContext,
    git: Git,
}
impl Fixture {
    fn new() -> Self {
        let test = TestContext::new().unwrap();
        let mut env = ChildEnv::from([("PATH".into(), "/usr/bin:/bin".into())]);
        env.insert("HOME".into(), test.home.as_path().into());
        env.insert("XDG_CONFIG_HOME".into(), test.xdg_config.as_path().into());
        let fixture = Self {
            test,
            git: Git::new(&env),
        };
        fixture.run(&["init", "-b", "fixture"]);
        fixture.run(&["config", "user.name", "Fixture"]);
        fixture.run(&["config", "user.email", "fixture@example.invalid"]);
        fixture.write("exports.ts", "export function hello() {}\n");
        fixture
    }
    fn write(&self, name: &str, text: impl AsRef<[u8]>) {
        fs::write(self.test.repo.join(name), text).unwrap();
    }
    fn run(&self, args: &[&str]) {
        self.test.git(args).unwrap();
    }
    fn commit(&self) {
        self.run(&["add", "-A"]);
        self.run(&["commit", "-m", "fixture"]);
    }
    fn context(&self) -> PrepareContext<'_> {
        PrepareContext {
            git: &self.git,
            tmp: self.test.root(),
            options: GitOptions::default(),
            diagnostic: &|err| panic!("{err}"),
        }
    }
}

fn target(input: &PreparedInput, export: &str) -> ReviewChunk {
    ReviewChunk {
        input: input.input.clone(),
        target_base_sha: None,
        chunk: RuntimeChunkMeta::new(ChunkMeta {
            id: "chunk".into(),
            index: 0,
            total: 1,
            files: vec!["exports.ts".into()],
            other_files: Default::default(),
        }),
        work: ChunkWork::FileLevel {
            semantic_id: "chunk".into(),
            file: "exports.ts".into(),
            file_end: 1,
            exports: vec![ExportRef {
                id: "export".into(),
                name: export.into(),
                kind: DeclarationKind::Function,
                line: 1,
                signature: "export function hello()".into(),
                declaration_id: None,
            }],
            callers: CallerContext {
                status: CallerStatus::Unavailable,
                callers: vec![],
            },
        },
    }
}

fn context(chunk: &ReviewChunk) -> &CallerContext {
    let ChunkWork::FileLevel { callers, .. } = &chunk.work else {
        panic!("not file-level")
    };
    callers
}

#[test]
fn repo_git_callers_pin_committed_and_staged_candidates() {
    let f = Fixture::new();
    f.write("a.ts", "nohello();\r\nhello();\r\n_hello;\r\n");
    f.write("b.ts", "// candidate\nfoo(hello);\n");
    f.commit();
    f.write("a.ts", "hello(1);\n");
    f.run(&["add", "a.ts"]);
    let branch = prepare_commit_input(f.context(), &f.test.repo, "HEAD").unwrap();
    let staged = prepare_staged_input(f.context(), &f.test.repo).unwrap();
    f.write("a.ts", "hello(2);\n");
    f.run(&["add", "a.ts"]);
    f.write("untracked.ts", "hello(3);\n");
    for (input, expected_line, expected_text) in [
        (branch, 2, "candidate: hello();"),
        (staged, 1, "candidate: hello(1);"),
    ] {
        let mut chunk = [target(&input, "hello")];
        assert_eq!(
            enrich_caller_context(&f.git, &input, &mut chunk, GitOptions::default(), None).unwrap(),
            [None]
        );
        let result = context(&chunk[0]);
        assert_eq!(result.status, CallerStatus::Ok);
        assert_eq!(
            result
                .callers
                .iter()
                .map(|site| (site.file.as_str(), site.line, site.text.as_str()))
                .collect::<Vec<_>>(),
            [
                ("a.ts", expected_line, expected_text),
                ("b.ts", 2, "candidate: foo(hello);")
            ]
        );
        input.cleanup(&f.git).unwrap();
    }
}

#[test]
fn repo_git_callers_bounds_and_no_callers_are_distinct() {
    let f = Fixture::new();
    for i in 0..4 {
        f.write(&format!("{i}.ts"), "hello();\n".repeat(10));
    }
    let mut exact = b"hello(); //".to_vec();
    exact.resize(REVIEWED_SOURCE_BYTES, b'x');
    f.write("at-limit", &exact);
    f.commit();
    let input = prepare_commit_input(f.context(), &f.test.repo, "HEAD").unwrap();
    let mut chunks = [target(&input, "hello"), target(&input, "absent")];
    enrich_caller_context(&f.git, &input, &mut chunks, GitOptions::default(), None).unwrap();
    assert_eq!(context(&chunks[0]).status, CallerStatus::Partial);
    assert_eq!(context(&chunks[0]).callers.len(), 40);
    assert_eq!(context(&chunks[0]).callers[39].file, "3.ts");
    assert_eq!(
        context(&chunks[1]),
        &CallerContext {
            status: CallerStatus::Ok,
            callers: vec![]
        }
    );
    let mut at_limit = [target(&input, "x".repeat(16).as_str())];
    enrich_caller_context(&f.git, &input, &mut at_limit, GitOptions::default(), None).unwrap();
    assert_eq!(context(&at_limit[0]).status, CallerStatus::Ok);
    input.cleanup(&f.git).unwrap();
    f.write("0.ts", "hello();\n".repeat(11));
    f.write("over-limit", [exact, vec![b'x']].concat());
    f.commit();
    let input = prepare_commit_input(f.context(), &f.test.repo, "HEAD").unwrap();
    let mut chunks = [target(&input, "hello"), target(&input, "absent")];
    enrich_caller_context(&f.git, &input, &mut chunks, GitOptions::default(), None).unwrap();
    assert_eq!(context(&chunks[0]).callers[9].line, 10);
    assert_eq!(context(&chunks[0]).callers[10].file, "1.ts");
    assert_eq!(context(&chunks[1]).status, CallerStatus::Partial);
    enrich_caller_context(
        &f.git,
        &input,
        &mut chunks,
        GitOptions {
            stdout_limit: Some(1),
            ..GitOptions::default()
        },
        None,
    )
    .unwrap();
    assert_eq!(
        context(&chunks[0]),
        &CallerContext {
            status: CallerStatus::Unavailable,
            callers: vec![]
        }
    );
    input.cleanup(&f.git).unwrap();
}

struct Provider(bool);
impl CallerEvidenceProvider for Provider {
    fn caller_evidence(
        &self,
        request: EvidenceRequest<'_>,
    ) -> Result<CallerEvidence, Box<dyn std::error::Error + Send + Sync>> {
        assert_eq!(request.files, ["exports.ts"]);
        assert!(request.symbols.is_empty() && request.symbols_complete);
        assert_eq!(
            request.limits,
            EvidenceLimits {
                max_symbols: 12,
                max_sites_per_symbol: 3,
                max_bytes: 24 * 1024
            }
        );
        if !self.0 {
            return Err(io::Error::other("offline").into());
        }
        Ok(CallerEvidence {
            status: CallerStatus::Partial,
            sites: vec![
                CallerSite {
                    export_name: "other".into(),
                    file: "other.ts".into(),
                    line: 2,
                    text: "skip".into(),
                },
                CallerSite {
                    export_name: "hello".into(),
                    file: "site.ts".into(),
                    line: 9,
                    text: "provider excerpt".into(),
                },
            ],
        })
    }
}

#[test]
fn repo_git_callers_optional_provider_preserves_selection_and_failure() {
    let f = Fixture::new();
    f.write("real.ts", "hello();\n");
    f.commit();
    let input = prepare_commit_input(f.context(), &f.test.repo, "HEAD").unwrap();
    let mut chunk = [target(&input, "hello")];
    let evidence = enrich_caller_context(
        &f.git,
        &input,
        &mut chunk,
        GitOptions::default(),
        Some(&Provider(true)),
    )
    .unwrap();
    assert_eq!(evidence[0].as_ref().unwrap().sites.len(), 2);
    assert_eq!(context(&chunk[0]).status, CallerStatus::Partial);
    assert_eq!(
        context(&chunk[0]).callers,
        evidence[0].as_ref().unwrap().sites[1..]
    );
    let mut chunk = [target(&input, "hello")];
    let evidence = enrich_caller_context(
        &f.git,
        &input,
        &mut chunk,
        GitOptions::default(),
        Some(&Provider(false)),
    )
    .unwrap();
    assert_eq!(
        evidence[0].as_ref().unwrap().status,
        CallerStatus::Unavailable
    );
    assert!(context(&chunk[0]).callers.is_empty());
    enrich_caller_context(&f.git, &input, &mut chunk, GitOptions::default(), None).unwrap();
    assert_eq!(context(&chunk[0]).callers[0].file, "real.ts");
    input.cleanup(&f.git).unwrap();
}
