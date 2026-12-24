use super::*;

#[test]
fn pipeline_pr_cli_static_tools_use_only_docker_and_continue_when_unavailable() {
    for available in [true, false] {
        let fixture = Fixture::new();
        fixture.script(
            &fixture.bin.join("docker"),
            if available {
                include_str!("static_docker.sh")
            } else {
                "printf 'Cannot connect to the Docker daemon' >&2; exit 1"
            },
        );
        for exe in ["check", "mise"] {
            fixture.script(
                &fixture.bin.join(exe),
                "printf 'unexpected host execution' > \"${0%/*}/host-started\"; exit 99",
            );
        }
        fs::write(
            fixture.bin.join("docker-report"),
            json!([
                {"filePath":"/app/api.ts","messages":[{"line":1,"ruleId":"fixture","message":"sandbox diagnostic"}]},
                {"filePath":"/app/fabricated.ts","messages":[{"line":1,"message":"forged diagnostic"}]}
            ]).to_string(),
        ).unwrap();
        let listener = listener();
        let mut child = launch_review(
            &fixture,
            &listener,
            "reviewers = ['correctness']\nsamples = 1",
            &format!(
                r#"
[context]
provider = 'git'
[[repos]]
path = {repo:?}
[[repos.static]]
name = 'docker-lint'
runner = 'docker'
image = 'fixture:tag'
cmd = 'check {{files}}'
format = 'eslint-json'
[[repos.static]]
name = 'host-lint'
runner = 'host'
cmd = 'check {{files}}'
format = 'eslint-json'
[[repos.static]]
name = 'mise-lint'
runner = 'mise'
cmd = 'check {{files}}'
format = 'eslint-json'
"#,
                repo = fixture.ctx.repo.to_str().unwrap()
            ),
            &["pr", "7"],
            "stream-json",
            &["--dry-run", "--full"],
        );
        fs::write(child.root().join("fixture-ready"), "").unwrap();
        let request = model_turn(&listener, &mut child, |_| {
            format!("{LENSES}\n```json\n[]\n```")
        });
        let output = child.wait_output().unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let records = events(&output.stdout);
        assert_eq!(records.last().unwrap()["type"], "run.completed");
        let prompt = messages(&request);
        assert!(prompt.contains("docker-lint"));
        assert!(prompt.contains("host-lint"));
        assert!(prompt.contains("mise-lint"));
        assert!(prompt.contains("use the docker runner with an image or CI evidence"));
        assert!(!prompt.contains("forged diagnostic"));
        if available {
            assert!(prompt.contains("sandbox diagnostic"));
            assert!(!fixture.bin.join("docker-name").exists());
            let calls = fs::read_to_string(fixture.bin.join("docker-calls")).unwrap();
            assert!(calls.contains("container start"));
            assert!(calls.contains("check -- api.ts old.ts"));
        } else {
            assert!(!prompt.contains("sandbox diagnostic"));
            assert!(prompt.contains("Docker engine is unavailable"));
            assert!(
                String::from_utf8_lossy(&output.stderr).contains("Docker engine is unavailable")
            );
        }
        assert!(!fixture.bin.join("host-started").exists());
    }
}
