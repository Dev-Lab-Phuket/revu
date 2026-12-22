use std::{
    env, fs,
    io::Read,
    sync::{Arc, atomic::AtomicBool},
};

use clap::ArgMatches;
use revu_core::child_env::ChildEnv;
use revu_engine::{
    memory::hindsight::{HindsightClient, HindsightOptions, render_review_bank},
    providers::build_context_provider,
    runner::routing::TrustedRoutes,
    stages::documentation::{Context7Options, DocumentationProvider, LookupStatus, probe_context7},
};

use super::{CheckOutput, Configured, flag};

pub(super) fn run(output: &mut CheckOutput, loaded: &Configured, args: &ArgMatches) {
    let config = &loaded.config;
    let repos = config["repos"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let context = config["context"]["provider"].as_str().unwrap_or_default();
    let memory = config["memory"]["provider"].as_str().unwrap_or_default();
    output.check(
        "pass",
        "providers",
        format_args!("context={context}, memory={memory}"),
    );
    if context == "gitnexus" {
        let env: ChildEnv = env::vars_os().collect();
        let provider = build_context_provider(
            config,
            &env,
            None,
            Arc::new(AtomicBool::new(false)),
            false,
            None,
        );
        for repo in repos {
            let path = repo["path"].as_str().unwrap_or_default();
            let path_on_disk =
                revu_core::path::expand_path(path, loaded.home.as_deref(), &loaded.cwd);
            let result = provider.context.check(&path_on_disk);
            output.check(
                if result.ok { "pass" } else { "warn" },
                format_args!("gitnexus:{path}"),
                result.detail,
            );
        }
    }
    super::qmd::run(output, loaded);
    documentation(
        output,
        &config["documentation"],
        flag(args, "documentation_probe"),
        env::var("CONTEXT7_API_KEY").ok(),
        |key| {
            let provider = DocumentationProvider::new(Context7Options {
                enabled: true,
                api_key: Some(key),
                ..Context7Options::default()
            })
            .ok()?;
            let result = super::runtime().ok()?.block_on(probe_context7(&provider));
            Some((result.status, result.requests.attempted))
        },
    );
    if let Some(keys) = config["legacy_review_keys"].as_array() {
        let keys = keys
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect::<Vec<_>>();
        if !keys.is_empty() {
            output.check(
                "warn",
                "legacy-review-keys",
                format_args!(
                    "{} is deprecated; use inline_min_severity, nitpicks, max_inline",
                    keys.join(", ")
                ),
            );
        }
    }
    let runner = TrustedRoutes::from_config(config).check(&|name| env::var(name).ok());
    let status = if runner.is_ok() { "pass" } else { "fail" };
    if repos.iter().any(|repo| repo["fix_agent"] == true) {
        output.check(status, "fixer-backend", "backend=direct");
        let model = config["models"]["fixer"]
            .as_str()
            .or_else(|| config["models"]["correctness"].as_str())
            .unwrap_or_default();
        let detail = runner.as_ref().map_or_else(ToString::to_string, |()| {
            format!("direct fixer ({model}): host-scoped edit_file only")
        });
        output.check(status, "fix-agent", detail);
    }
    output.check(
        status,
        "runner",
        runner.map_or_else(|error| error.to_string(), |()| "direct configured".into()),
    );
}

fn documentation(
    output: &mut CheckOutput,
    settings: &serde_json::Value,
    probe: bool,
    key: Option<String>,
    request: impl FnOnce(String) -> Option<(LookupStatus, u64)>,
) {
    if settings["enabled"] != true {
        output.check("warn", "documentation", "disabled");
        return;
    }
    let Some(key) = key.filter(|key| !key.is_empty()) else {
        output.check("warn", "documentation", "enabled; CONTEXT7_API_KEY missing");
        return;
    };
    if settings["packages"].as_array().is_none_or(Vec::is_empty) {
        output.check(
            "warn",
            "documentation",
            "enabled; key present; packages empty",
        );
    } else {
        output.check("pass", "documentation", "enabled; key present");
    }
    if probe {
        let (status, attempted) = request(key).unwrap_or((LookupStatus::Unavailable, 0));
        output.check(
            if status == LookupStatus::Ok {
                "pass"
            } else {
                "warn"
            },
            "documentation-probe",
            format_args!("status={}; requests={attempted}", status.as_str()),
        );
    }
}

pub(super) fn background_services(output: &mut CheckOutput, loaded: &Configured) {
    let config = &loaded.config;
    if config["memory"]["provider"] == "hindsight" {
        let settings = &config["hindsight"];
        if settings["enabled"] != true {
            output.check("warn", "hindsight", "disabled");
        } else {
            let url = settings["url"].as_str().unwrap_or_default();
            let template = settings["bank_template"].as_str().unwrap_or_default();
            let result = render_review_bank(template, "revu/doctor")
                .and_then(|bank| HindsightClient::new(HindsightOptions::new(url, &bank)));
            match result {
                Ok(client) => {
                    let (ok, detail) = super::runtime().map_or_else(
                        |_| (false, "Hindsight runtime unavailable".into()),
                        |runtime| runtime.block_on(client.check()),
                    );
                    output.check(if ok { "pass" } else { "warn" }, "hindsight", detail);
                }
                Err(error) => output.check("warn", "hindsight", error),
            }
        }
    }
    let data = loaded.home.as_ref().and_then(|home| {
        let file = fs::File::open(home.join("Library/LaunchAgents/com.revu.poll.plist")).ok()?;
        let mut text = String::new();
        file.take(1024 * 1024).read_to_string(&mut text).ok()?;
        Some(text)
    });
    match data {
        Some(text) if text.contains("<key>PATH</key>") => {
            output.check("pass", "launchd", "PATH captured")
        }
        Some(_) => output.check("warn", "launchd", "PATH missing"),
        None => output.check("warn", "launchd", "not installed"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn admin_state_documentation_probe_only_dispatches_when_enabled_keyed_and_selected() {
        for (enabled, keyed, selected) in [
            (false, true, true),
            (true, false, true),
            (true, true, false),
            (true, true, true),
        ] {
            let mut called = false;
            let mut checks = CheckOutput::default();
            documentation(
                &mut checks,
                &json!({"enabled": enabled, "packages": ["public"]}),
                selected,
                keyed.then(|| "fake-key".into()),
                |key| {
                    called = true;
                    assert_eq!(key, "fake-key");
                    let provider = DocumentationProvider::with_fixture(
                        Context7Options {
                            enabled: true,
                            api_key: Some(key),
                            ..Context7Options::default()
                        },
                        |path, query| {
                            assert!(path.ends_with("/search"));
                            assert!(query.iter().any(
                                |(_, value)| value.contains("react") || value.contains("React")
                            ));
                            Err(LookupStatus::Timeout)
                        },
                    )
                    .unwrap();
                    let result = super::super::runtime()
                        .unwrap()
                        .block_on(probe_context7(&provider));
                    Some((result.status, result.requests.attempted))
                },
            );
            assert_eq!(called, enabled && keyed && selected);
            assert_eq!(checks.outcome.code, 0);
            assert!(!checks.outcome.stdout.contains("fake-key"));
            assert_eq!(
                checks
                    .outcome
                    .stdout
                    .contains("[warn] documentation-probe: status=timeout; requests=1"),
                called
            );
        }
    }
}
