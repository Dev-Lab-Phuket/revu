//! Install only the per-user Revu polling job.

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::Command,
};

use revu_core::child_env::sanitized_child_env;

const LABEL: &str = "com.revu.poll";

fn plist_path(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents/com.revu.poll.plist")
}

fn xml(value: &Path) -> String {
    escape(&value.to_string_lossy())
}

fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn render(executable: &Path, config: Option<&Path>, logs: &Path, path: &str) -> String {
    let config = config.map_or_else(String::new, |path| {
        format!(
            "\n    <string>--config</string>\n    <string>{}</string>",
            xml(path)
        )
    });
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{executable}</string>
    <string>poll</string>
    <string>--once</string>{config}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>{path}</string>
  </dict>
  <key>StartInterval</key><integer>600</integer>
  <key>StandardOutPath</key><string>{out}</string>
  <key>StandardErrorPath</key><string>{err}</string>
</dict>
</plist>
"#,
        executable = xml(executable),
        path = escape(path),
        out = xml(&logs.join("poll.out.log")),
        err = xml(&logs.join("poll.err.log"))
    )
}

fn launchctl(args: &[&std::ffi::OsStr]) -> io::Result<()> {
    let output = Command::new("launchctl")
        .args(args)
        .env_clear()
        .envs(sanitized_child_env(&env::vars_os().collect()))
        .output()?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stderr = stderr.trim();
    Err(io::Error::other(if stderr.is_empty() {
        format!("launchctl exited {}", output.status.code().unwrap_or(1))
    } else {
        stderr.to_owned()
    }))
}

fn domain() -> io::Result<String> {
    let output = Command::new("/usr/bin/id").arg("-u").output()?;
    let uid = String::from_utf8_lossy(&output.stdout);
    let uid = uid.trim();
    if !output.status.success() || uid.parse::<u32>().is_err() {
        return Err(io::Error::other("could not determine launchd user ID"));
    }
    Ok(format!("gui/{uid}"))
}

pub(super) fn install(home: &Path, config: Option<&Path>) -> io::Result<PathBuf> {
    use std::io::Write;

    let plist = plist_path(home);
    let logs = home.join("Library/Logs/revu");
    let executable = env::current_exe()?.canonicalize()?;
    let domain = domain()?;
    fs::create_dir_all(home.join("Library/LaunchAgents"))?;
    fs::create_dir_all(&logs)?;
    let tmp = plist.with_extension(format!("plist.tmp-{}", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o644);
    let mut file = options.open(&tmp)?;
    let path = env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".into());
    if let Err(error) = file
        .write_all(render(&executable, config, &logs, &path).as_bytes())
        .and_then(|()| fs::rename(&tmp, &plist))
    {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    let _ = launchctl(&["bootout".as_ref(), domain.as_ref(), plist.as_os_str()]);
    launchctl(&["bootstrap".as_ref(), domain.as_ref(), plist.as_os_str()])?;
    launchctl(&[
        "kickstart".as_ref(),
        "-k".as_ref(),
        format!("{domain}/{LABEL}").as_ref(),
    ])?;
    Ok(plist)
}

pub(super) fn uninstall(home: &Path) -> io::Result<()> {
    let plist = plist_path(home);
    let domain = domain()?;
    let _ = launchctl(&["bootout".as_ref(), domain.as_ref(), plist.as_os_str()]);
    match fs::remove_file(plist) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}
