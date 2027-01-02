//! Fixture-owned subprocesses and fake tools.

use std::{
    ffi::OsStr,
    fs,
    io::{Read, Write},
    net::{Ipv4Addr, TcpStream},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use ratatui::{Terminal, backend::TestBackend};
use revu_core::test_support::{ChildLimits, TEST_WATCHDOG, TestContext, shell_fixture};

use super::model::FakeModel;

const BINARY: &str = env!("CARGO_BIN_EXE_revu");

fn headless(cols: u16, rows: u16) -> Terminal<TestBackend> {
    Terminal::new(TestBackend::new(cols, rows)).unwrap()
}

pub(super) fn tool(context: &TestContext, name: &str, script: &str) -> Result<()> {
    ensure!(!name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
    let directory = context.repo.join("bin");
    fs::create_dir_all(&directory)?;
    let file = directory.join(name);
    context.assert_owned(&file)?;
    shell_fixture(&file, script)?;
    Ok(())
}

pub(super) fn pipe(context: &TestContext, args: &[&str]) -> Result<std::process::Output> {
    // The existing bounded child harness owns the pipes, deadline and process group.
    let mut command: Vec<_> = ["-c", "export XDG_CACHE_HOME=\"$HOME\" XDG_STATE_HOME=\"$HOME\" PATH=\"$PWD/bin:${PWD%/*}/bin:$PATH\"; exec \"$@\"", "revu-test", BINARY]
        .into_iter().map(OsStr::new).collect();
    command.extend(args.iter().map(OsStr::new));
    Ok(context
        .spawn_in("/bin/sh", &command, ChildLimits::default(), &context.repo)?
        .output()?)
}

fn pty(context: &TestContext, args: &[&str], keys: &[u8], size: PtySize) -> Result<(u32, Vec<u8>)> {
    pty_when(context, args, keys, size, |_| Ok(true))
}

fn pty_when(
    context: &TestContext,
    args: &[&str],
    keys: &[u8],
    size: PtySize,
    ready_to_send: impl Fn(&[u8]) -> Result<bool>,
) -> Result<(u32, Vec<u8>)> {
    if keys.is_empty() {
        pty_steps(context, args, size, &[])
    } else {
        pty_steps(context, args, size, &[(keys, &ready_to_send)])
    }
}

// Flatten cursor-addressed test output into searchable screen fragments. Ratatui
// does not retransmit unchanged interior cells, including spaces.
pub(crate) fn screen_text(bytes: &[u8]) -> String {
    use std::sync::LazyLock;
    static CSI: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"\x1b\[([0-9;?]*)([A-Za-z])").unwrap());
    let text = String::from_utf8_lossy(bytes);
    let mut screen = Vec::<Vec<char>>::new();
    let mut result = String::new();
    let (mut row, mut col, mut last) = (0, 0, 0);
    for capture in CSI.captures_iter(&text) {
        let command = capture.get(0).unwrap();
        for ch in text[last..command.start()].chars() {
            if ch == '\r' {
                col = 0;
            } else if ch == '\n' {
                row += 1;
                col = 0;
            } else if !ch.is_control() && row < 256 && col < 512 {
                screen.resize_with(screen.len().max(row + 1), Vec::new);
                let line = &mut screen[row];
                line.resize(line.len().max(col + 1), ' ');
                line[col] = ch;
                col += if revu_tui::viewer::clip(&ch.to_string(), 1, false).is_empty() {
                    2
                } else {
                    1
                };
            }
        }
        if &capture[1] == "?1049" && &capture[2] == "h" {
            screen.clear();
            row = 0;
            col = 0;
        }
        if &capture[2] == "H" {
            let mut fields = capture[1]
                .split(';')
                .map(|part| part.parse::<usize>().unwrap_or(1).saturating_sub(1));
            row = fields.next().unwrap_or(0);
            col = fields.next().unwrap_or(0);
        }
        if &capture[2] == "l" && &capture[1] == "?25" {
            for line in &screen {
                result.extend(line);
                result.push('\n');
            }
        }
        last = command.end();
    }
    result
}

// Decode the cursor addressing and SGR emitted by Ratatui's backend. Keep
// physical colors (including Reset), rather than inferring them from text.
fn styled_screen(bytes: &[u8], size: PtySize) -> ratatui::buffer::Buffer {
    use ratatui::{
        buffer::Buffer,
        layout::Rect,
        style::{Color, Modifier, Style},
    };
    use std::sync::LazyLock;
    static CSI: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"\x1b\[([0-9;?]*)([A-Za-z])").unwrap());
    let text = String::from_utf8_lossy(bytes);
    let mut buffer = Buffer::empty(Rect::new(0, 0, size.cols, size.rows));
    let (mut x, mut y, mut last) = (0u16, 0u16, 0usize);
    let mut style = Style::default().fg(Color::Reset).bg(Color::Reset);
    const ANSI: [Color; 16] = [
        Color::Black,
        Color::Red,
        Color::Green,
        Color::Yellow,
        Color::Blue,
        Color::Magenta,
        Color::Cyan,
        Color::Gray,
        Color::DarkGray,
        Color::LightRed,
        Color::LightGreen,
        Color::LightYellow,
        Color::LightBlue,
        Color::LightMagenta,
        Color::LightCyan,
        Color::White,
    ];
    for capture in CSI.captures_iter(&text) {
        let command = capture.get(0).unwrap();
        for ch in text[last..command.start()].chars() {
            if ch == '\r' {
                x = 0;
            } else if ch == '\n' {
                y = y.saturating_add(1);
                x = 0;
            } else if !ch.is_control() && x < size.cols && y < size.rows {
                (x, _) =
                    buffer.set_stringn(x, y, ch.to_string(), usize::from(size.cols - x), style);
            }
        }
        if &capture[1] == "?1049" && &capture[2] == "h" {
            buffer.reset();
            x = 0;
            y = 0;
        }
        if &capture[2] == "H" {
            let mut fields = capture[1]
                .split(';')
                .map(|part| part.parse::<u16>().unwrap_or(1).saturating_sub(1));
            y = fields.next().unwrap_or(0);
            x = fields.next().unwrap_or(0);
        }
        if &capture[2] == "m" {
            let mut fields = capture[1]
                .split(';')
                .map(|part| part.parse::<u8>().unwrap_or(0));
            while let Some(code) = fields.next() {
                match code {
                    0 => style = Style::reset(),
                    1 => style = style.add_modifier(Modifier::BOLD),
                    3 => style = style.add_modifier(Modifier::ITALIC),
                    22 => style = style.remove_modifier(Modifier::BOLD | Modifier::DIM),
                    23 => style = style.remove_modifier(Modifier::ITALIC),
                    30..=37 => style = style.fg(ANSI[usize::from(code - 30)]),
                    40..=47 => style = style.bg(ANSI[usize::from(code - 40)]),
                    90..=97 => style = style.fg(ANSI[usize::from(code - 90 + 8)]),
                    100..=107 => style = style.bg(ANSI[usize::from(code - 100 + 8)]),
                    39 => style = style.fg(Color::Reset),
                    49 => style = style.bg(Color::Reset),
                    38 | 48 => {
                        let color = match fields.next() {
                            Some(2) => fields
                                .next()
                                .zip(fields.next())
                                .zip(fields.next())
                                .map(|((r, g), b)| Color::Rgb(r, g, b)),
                            Some(5) => fields.next().map(Color::Indexed),
                            _ => None,
                        };
                        if let Some(color) = color {
                            style = if code == 38 {
                                style.fg(color)
                            } else {
                                style.bg(color)
                            };
                        }
                    }
                    _ => (),
                }
            }
        }
        last = command.end();
    }
    buffer
}

// The cursor visibility command follows the cell updates, whether the
// frame shows the editing cursor or hides it. Decode only through the last
// complete boundary, excluding any partial subsequent frame.
pub(super) fn complete_styled_screen(
    bytes: &[u8],
    size: PtySize,
) -> Option<ratatui::buffer::Buffer> {
    const HIDE_CURSOR: &[u8] = b"\x1b[?25l";
    const SHOW_CURSOR: &[u8] = b"\x1b[?25h";
    let end = bytes
        .windows(HIDE_CURSOR.len())
        .rposition(|window| window == HIDE_CURSOR || window == SHOW_CURSOR)?
        + HIDE_CURSOR.len();
    Some(styled_screen(&bytes[..end], size))
}

fn excerpt_colors_ready(
    bytes: &[u8],
    size: PtySize,
    theme: &revu_tui::theme::Theme,
    matches_color: impl Fn(ratatui::style::Color, &str) -> bool,
) -> bool {
    let Some(cells) = complete_styled_screen(bytes, size) else {
        return false;
    };
    (0..size.rows).any(|y| {
        let text: String = (0..size.cols).map(|x| cells[(x, y)].symbol()).collect();
        text.contains("excerptMarker")
            && (0..size.cols).all(|x| matches_color(cells[(x, y)].bg, "finding_bg"))
            && matches_color(cells[(6, y)].fg, "accent")
            && cells[(6, y)]
                .modifier
                .contains(ratatui::style::Modifier::BOLD)
            && text.contains('▸') == theme.range_cue()
    })
}

#[test]
fn tui_render_pty_excerpt_colors_wait_for_complete_frame() {
    use revu_tui::theme::{Capability, Resolver};
    let size = PtySize {
        rows: 4,
        cols: 30,
        ..PtySize::default()
    };
    let theme = Resolver {
        capability: Capability::Monochrome,
        no_color: true,
        ..Default::default()
    }
    .load("catppuccin")
    .unwrap();
    let ready = |bytes: &[u8]| {
        excerpt_colors_ready(bytes, size, &theme, |actual, token| {
            actual == theme.terminal(token)
        })
    };
    // A prior complete frame followed by the marker and correctly styled prefix
    // of an unfinished excerpt. The as-yet untouched trailing cells are Reset.
    let mut bytes = b"\x1b[?1049h\x1b[1;1Hprogress\x1b[?25l\x1b[2;6H".to_vec();
    assert!(theme.range_cue());
    bytes.extend_from_slice("▸\x1b[1mexcerptMarker\x1b[22m".as_bytes());
    assert!(!ready(&bytes));
    bytes.extend_from_slice(b"\x1b[2;30H\x1b[41m \x1b[?25l");
    assert!(!ready(&bytes));
    bytes.extend_from_slice(b"\x1b[2;30H\x1b[49m \x1b[?25l");
    assert!(ready(&bytes));
}

#[test]
fn tui_render_pty_decoder_waits_for_complete_frame() {
    use ratatui::style::Modifier;
    let size = PtySize {
        rows: 6,
        cols: 30,
        pixel_width: 0,
        pixel_height: 0,
    };
    let mut bytes = b"\x1b[?1049h\x1b[?25l\x1b[1;7H// before\x1b[2;7Hlet a = 1;\x1b[3;7Hlet b = 2;\x1b[4;7H\x1b[3m// after\x1b[23m".to_vec();
    let incomplete = complete_styled_screen(&bytes, size).unwrap();
    assert_ne!(incomplete[(6, 3)].symbol(), "/");
    assert!(!incomplete[(6, 3)].modifier.contains(Modifier::ITALIC));
    bytes.extend_from_slice("\x1b[5;6H▸\x1b[?25l".as_bytes());
    let complete = complete_styled_screen(&bytes, size).unwrap();
    assert_eq!(complete[(6, 3)].symbol(), "/");
    assert!(complete[(6, 3)].modifier.contains(Modifier::ITALIC));
    assert_eq!(complete[(5, 4)].symbol(), "▸");

    bytes.extend_from_slice(b"\x1b[6;1H/filter\x1b[?25h\x1b[6;8Hpartial");
    let editing = complete_styled_screen(&bytes, size).unwrap();
    assert_eq!(editing[(0, 5)].symbol(), "/");
    assert_eq!(editing[(7, 5)].symbol(), " ");
}

#[test]
fn tui_render_pty_decoder_distinguishes_ansi_rgb_indexed_and_reset() {
    use ratatui::style::Color;
    let size = PtySize {
        rows: 2,
        cols: 10,
        pixel_width: 0,
        pixel_height: 0,
    };
    let cells = styled_screen(
        b"\x1b[2;2H\x1b[31;44mA\x1b[91;104mB\x1b[39;49mC\x1b[38;2;1;2;3;48;5;42mD\x1b[0mE\x1b[2;1H",
        size,
    );
    for (i, (symbol, fg, bg)) in [
        ("A", Color::Red, Color::Blue),
        ("B", Color::LightRed, Color::LightBlue),
        ("C", Color::Reset, Color::Reset),
        ("D", Color::Rgb(1, 2, 3), Color::Indexed(42)),
        ("E", Color::Reset, Color::Reset),
    ]
    .into_iter()
    .enumerate()
    {
        let cell = &cells[(i as u16 + 1, 1)];
        assert_eq!(cell.symbol(), symbol);
        assert_eq!((cell.fg, cell.bg), (fg, bg), "{symbol}");
    }
}

pub(crate) type PtyStep<'a> = (&'a [u8], &'a dyn Fn(&[u8]) -> Result<bool>);

pub(crate) fn pty_steps(
    context: &TestContext,
    args: &[&str],
    size: PtySize,
    steps: &[PtyStep<'_>],
) -> Result<(u32, Vec<u8>)> {
    pty_steps_with_colors(context, args, size, steps, &[])
}

pub(super) fn pty_steps_with_colors(
    context: &TestContext,
    args: &[&str],
    size: PtySize,
    steps: &[PtyStep<'_>],
    colors: &[(&str, &str)],
) -> Result<(u32, Vec<u8>)> {
    pty_session(context, args, size, steps, colors, None)
}

pub(super) fn pty_steps_with_resize(
    context: &TestContext,
    args: &[&str],
    size: PtySize,
    steps: &[PtyStep<'_>],
    resize_at: usize,
    new_size: PtySize,
) -> Result<(u32, Vec<u8>)> {
    pty_session(context, args, size, steps, &[], Some((resize_at, new_size)))
}

fn pty_session(
    context: &TestContext,
    args: &[&str],
    size: PtySize,
    steps: &[PtyStep<'_>],
    colors: &[(&str, &str)],
    resize: Option<(usize, PtySize)>,
) -> Result<(u32, Vec<u8>)> {
    let pair = native_pty_system().openpty(size)?;
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    // Compare the slave's full termios before and after the command from the
    // same controlling terminal. No new PTY or reopened slave is involved.
    let mut command = CommandBuilder::new("/bin/sh");
    command.args([
        "-c", r#"
        snapshot() {
            settings=$(/bin/stty -g </dev/tty) || return 1
            case "$settings" in
                gfmt1:*:lflag=*:*)
                    # Darwin may set PENDIN internally when switching back to canonical input.
                    rest=${settings#*:lflag=}
                    flags=${rest%%:*}
                    printf '%s:lflag=%x:%s\n' "${settings%%:lflag=*}" "$((0x$flags & ~0x20000000))" "${rest#*:}"
                    ;;
                *) printf '%s\n' "$settings" ;;
            esac
        }
        before=$(snapshot) || exit 125
        "$@"
        code=$?
        after=$(snapshot) || exit 125
        if [ "$before" != "$after" ]; then
            printf '\nPTY attributes were not restored: %s -> %s\n' "$before" "$after" >&2
            exit 125
        fi
        exit "$code"
        "#, "revu-pty-fixture", BINARY,
    ]);
    command.args(args);
    command.cwd(&context.repo);
    command.env_clear();
    command.env(
        "PATH",
        format!(
            "{}/bin:{}/bin:/usr/bin:/bin",
            context.repo.display(),
            context.root().display()
        ),
    );
    command.env("PULL_FIXTURE", context.root());
    command.env("TERM", "xterm-256color");
    for &(key, value) in colors {
        ensure!(matches!(
            key,
            "TERM" | "COLORTERM" | "TERM_PROGRAM" | "CLICOLOR" | "NO_COLOR"
        ));
        command.env(key, value);
    }
    command.env("EDITOR", "fixture-editor");
    command.env("TUI_FIXTURE_ROUTE", "synthetic-route-credential");
    command.env("HOME", &context.home);
    command.env("XDG_CONFIG_HOME", &context.xdg_config);
    command.env("XDG_DATA_HOME", &context.xdg_data);
    command.env("XDG_CACHE_HOME", &context.home);
    command.env("XDG_STATE_HOME", &context.xdg_data);
    command.env("TMPDIR", context.root());
    command.env("REVU_STATE_PATH", &context.state);
    command.env("GIT_CONFIG_NOSYSTEM", "1");
    command.env("GIT_CONFIG_GLOBAL", "/dev/null");
    command.env("GIT_TERMINAL_PROMPT", "0");
    command.env("GIT_ALLOW_PROTOCOL", "");
    // Match piped fixtures: avoid one worker per core for every parallel CLI.
    command.env("TOKIO_WORKER_THREADS", "2");
    let mut child = pair.slave.spawn_command(command)?;
    drop(pair.slave);
    let output = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured = output.clone();
    let drain = thread::spawn(move || {
        let mut buf = [0; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            // Continue draining after the cap so the child cannot block on output.
            let mut output = captured.lock().expect("PTY output lock");
            let remaining = (1024 * 1024usize).saturating_sub(output.len());
            output.extend_from_slice(&buf[..n.min(remaining)]);
        }
    });
    let result = (|| -> Result<_> {
        ensure!(
            steps.iter().map(|(keys, _)| keys.len()).sum::<usize>() <= 128,
            "PTY input exceeds fixture bound"
        );
        let deadline = Instant::now() + TEST_WATCHDOG;
        let mut sent = 0;
        loop {
            if let Some((keys, ready_to_send)) = steps.get(sent) {
                // Predicates may read SQLite or wait on a fixture. Never stop the
                // PTY reader during that work: a full terminal pipe stalls the child.
                let bytes = output.lock().expect("PTY output lock").clone();
                let ready = bytes.windows(8).any(|window| window == b"\x1b[?1049h")
                    && ready_to_send(&bytes)?;
                if ready {
                    if let Some((_, size)) = resize.filter(|(step, _)| *step == sent) {
                        pair.master.resize(size)?;
                    }
                    writer.write_all(keys)?;
                    sent += 1;
                }
            }
            if let Some(status) = child.try_wait()? {
                return Ok((status.exit_code(), sent));
            }
            ensure!(
                Instant::now() < deadline,
                "PTY test child timed out after sending {sent}/{} key batches",
                steps.len()
            );
            thread::sleep(Duration::from_millis(5));
        }
    })();
    if result.is_err() {
        if let Some(group) = child
            .process_id()
            .and_then(|id| i32::try_from(id).ok())
            .and_then(rustix::process::Pid::from_raw)
        {
            let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }
    drop(writer);
    drop(pair.master);
    drain.join().expect("PTY reader thread");
    let output = std::mem::take(&mut *output.lock().expect("PTY output lock"));
    let (status, sent) = result.with_context(|| String::from_utf8_lossy(&output).into_owned())?;
    ensure!(
        sent == steps.len(),
        "PTY child exited with {status} after sending {sent}/{} key batches:\n{}",
        steps.len(),
        String::from_utf8_lossy(&output)
    );
    ensure!(status != 125, "{}", String::from_utf8_lossy(&output));
    Ok((status, output))
}

#[test]
fn tui_render_pty_rejects_exit_before_required_steps() -> Result<()> {
    let context = TestContext::new()?;
    let config = context.root().join("fixture.toml");
    fs::write(&config, "")?;
    let result = pty_steps(
        &context,
        &["--config", config.to_str().unwrap(), "tui"],
        PtySize::default(),
        &[
            (b"q", &|out| {
                Ok(screen_text(out).contains("revu — dashboard"))
            }),
            (b"q", &|_| Ok(false)),
        ],
    );
    let error = result
        .expect_err("premature successful exit must not pass scripted validation")
        .to_string();
    assert!(
        error.contains("exited with 0 after sending 1/2 key batches"),
        "{error}"
    );
    assert!(error.contains("\x1b[?1049l"), "{error}");
    Ok(())
}

#[test]
fn tui_render_headless_dimensions_and_pty_access() -> Result<()> {
    use ratatui::widgets::Paragraph;

    let mut terminal = headless(17, 5);
    terminal.draw(|frame| frame.render_widget(Paragraph::new("terminal fixture"), frame.area()))?;
    assert_eq!(terminal.backend().buffer().area.width, 17);
    assert_eq!(terminal.backend().buffer()[(0, 0)].symbol(), "t");
    let context = TestContext::new()?;
    let denied = pipe(&context, &["tui"])?;
    let expected = crate::tui_reference::vectors()?["cli"].clone();
    assert_eq!(
        denied.status.code(),
        expected["exit"].as_i64().map(|code| code as i32)
    );
    assert_eq!(
        denied.stdout,
        expected["stdout"].as_str().unwrap().as_bytes()
    );
    assert_eq!(
        denied.stderr,
        expected["stderr"].as_str().unwrap().as_bytes()
    );
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        "[context]\nprovider = 'git'\n[memory]\nprovider = 'file'\n",
    )?;
    for _ in 0..3 {
        let (status, bytes) = pty_when(
            &context,
            &["--config", config.to_str().unwrap(), "tui"],
            b"q",
            PtySize::default(),
            |bytes| Ok(String::from_utf8_lossy(bytes).contains("revu — dashboard")),
        )?;
        assert_eq!(status, 0, "{}", String::from_utf8_lossy(&bytes));
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("revu — dashboard"), "{text:?}");
        assert!(bytes.windows(8).any(|window| window == b"\x1b[?1049l"));
    }
    Ok(())
}

#[test]
fn tui_replay_attach_and_theme_flags_reach_the_viewer() -> Result<()> {
    let context = TestContext::new()?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        "[context]\nprovider = 'git'\n[memory]\nprovider = 'file'\n",
    )?;
    fs::write(&context.state, include_bytes!("../golden/tui/history.db"))?;
    let config = config.to_str().unwrap();
    let (code, output) = pty(
        &context,
        &["--config", config, "tui", "--attach", "fixture-tui"],
        b"q",
        PtySize::default(),
    )?;
    let text = String::from_utf8_lossy(&output);
    assert_eq!(code, 0, "{text}");
    assert!(text.contains("attach: completed"), "{text}");
    let (code, output) = pty(
        &context,
        &[
            "--config",
            config,
            "tui",
            "--attach",
            "--attach-timeout",
            "1",
        ],
        b"",
        PtySize::default(),
    )?;
    let text = String::from_utf8_lossy(&output);
    assert_eq!(code, 1, "{text}");
    assert!(
        text.contains("timed out waiting for a running run"),
        "{text}"
    );
    let (code, output) = pty(
        &context,
        &[
            "--config",
            config,
            "tui",
            "--theme",
            "missing-fixture-theme",
            "--strict-theme",
        ],
        b"",
        PtySize::default(),
    )?;
    let text = String::from_utf8_lossy(&output);
    assert_eq!(code, 1, "{text}");
    assert!(text.contains("missing-fixture-theme"), "{text}");
    assert!(
        !text.contains("\x1b[?1049h"),
        "invalid theme must fail before mounting"
    );
    Ok(())
}

fn seed_stored_excerpt(
    context: &TestContext,
    source: &str,
    line: u64,
    end_line: Option<u64>,
) -> Result<(revu_engine::state::StateDb, String)> {
    use revu_engine::{
        output::protocol::OutputEvent,
        state::{
            StateDb,
            db::transactions::{FinishRun, RunStatus, StartRun},
        },
    };
    use serde_json::json;

    context.git(&["init", "-b", "main"])?;
    context.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/owner/repo.git",
    ])?;
    fs::write(context.repo.join("sample.ts"), source)?;
    context.git(&["add", "sample.ts"])?;
    context.git(&[
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "fixture",
    ])?;
    let head = context.git(&["rev-parse", "HEAD"])?;
    let head = std::str::from_utf8(&head.stdout)?.trim().to_owned();
    let id = "fixture-review";
    let mut db = StateDb::open(&context.state)?;
    let stamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let stamp = stamp.as_str();
    db.start_run(StartRun {
        id,
        repo: "owner/repo",
        pr: None,
        mode: "branch",
        started_at: Some(stamp),
        pid: None,
        metrics: Default::default(),
    })?;
    let mut finding = json!({"id":"selected","source":"correctness","kind":"bug","severity":"high","file":"sample.ts","line":line,"title":"Fixture selected finding","body":"Actual finding body","confidence":1,"verdict":"real","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"});
    if let Some(end_line) = end_line {
        finding["end_line"] = json!(end_line);
    }
    for payload in [
        json!({"type":"run.started", "mode":"branch", "repo":"owner/repo", "profile":"quick", "reason":"fixture", "head_sha":head, "base_sha":head, "plan":{"chunks":1,"reviewers":["correctness"],"samples":{"correctness":1},"review_runs":1}}),
        json!({"type":"finding.added", "finding":finding}),
        json!({"type":"run.completed", "exit_code":0, "stats":{"tokens_est":0,"findings_n":1,"chunks_reused":0}}),
    ] {
        db.append_output_event(&OutputEvent::new(stamp, id, &payload)?)?;
    }
    db.finish_run(
        id,
        FinishRun {
            status: RunStatus::Completed,
            ..Default::default()
        },
    )?;
    Ok((db, head))
}

#[test]
fn tui_replay_tui_actions_tui_render_stored_excerpt_editor_clipboard_and_error_restore()
-> Result<()> {
    let context = TestContext::new()?;
    let (db, head) = seed_stored_excerpt(&context, "export const excerptMarker = 2;\n", 1, None)?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        "[context]\nprovider = 'git'\n[memory]\nprovider = 'file'\n\
         [engine.direct.endpoints.fixture]\ntransport = 'openai-compatible'\n\
         base_url = 'http://127.0.0.1:1/v1'\napi_key_env = 'TUI_FIXTURE_ROUTE'\n",
    )?;
    let config = config.to_str().unwrap();
    let id = "fixture-review";
    tool(
        &context,
        "fixture-editor",
        "[ -z \"${TUI_FIXTURE_ROUTE+x}\" ] || exit 99; printf '%s\\n' \"$1\" \"$2\" > \"$PULL_FIXTURE/edited\"; /bin/cat \"$2\" > \"$PULL_FIXTURE/editor-content\"",
    )?;
    // Clipboard writes stay inside the fixture; prove the actual shortcut uses the fallback tool.
    tool(&context, "pbcopy", "exit 1")?;
    tool(
        &context,
        "xclip",
        "[ -z \"${TUI_FIXTURE_ROUTE+x}\" ] || exit 99; [ \"$*\" = '-selection clipboard' ] || exit 1; cat > \"$PULL_FIXTURE/copied\"",
    )?;
    let expected = crate::tui_reference::vectors()?;
    // The PTY gives XDG_CACHE_HOME the fixture HOME. Leave an opaque legacy
    // cache for the native highlighter to ignore, not repair or replace.
    let legacy_cache = context.home.join(expected["cache"].as_str().unwrap());
    fs::create_dir_all(&legacy_cache)?;
    let legacy_parser = legacy_cache.join("tree-sitter-typescript.wasm");
    fs::write(&legacy_parser, b"opaque TypeScript parser cache fixture")?;
    let args = ["--config", config, "tui", "--run", id];
    let size = PtySize {
        rows: 35,
        cols: 120,
        pixel_width: 0,
        pixel_height: 0,
    };
    let (code, output) = pty_steps(
        &context,
        &args,
        size,
        &[
            (b"\r", &|_| Ok(true)),
            (b"f", &|bytes| {
                Ok(String::from_utf8_lossy(bytes).contains("excerptMarker"))
            }),
            (b"\ro", &|bytes| {
                Ok(screen_text(bytes).contains("Copied fix prompt"))
            }),
            (b"\rqq", &|bytes| {
                Ok(screen_text(bytes).contains("Editor closed"))
            }),
        ],
    )?;
    let text = String::from_utf8_lossy(&output);
    assert_eq!(code, 0, "{text}");
    assert!(
        screen_text(&output).contains("Actual finding body"),
        "{text}"
    );
    assert_eq!(
        fs::read(&legacy_parser)?,
        b"opaque TypeScript parser cache fixture"
    );
    assert_eq!(fs::read_dir(&legacy_cache)?.count(), 1);
    let argv = fs::read_to_string(context.root().join("edited"))?;
    let (_, file) = argv.split_once('\n').unwrap();
    let recorded = std::path::Path::new(file.trim_end());
    assert_eq!(recorded.file_name().unwrap(), "sample.ts");
    let normalized_argv = argv.replace(recorded.parent().unwrap().to_str().unwrap(), "<repo>");
    assert_eq!(normalized_argv, expected["editor"]["args"]);
    assert_ne!(
        std::path::Path::new(file.trim_end()),
        context.repo.join("sample.ts")
    );
    assert!(!std::path::Path::new(file.trim_end()).exists());
    assert_eq!(
        fs::read_to_string(context.root().join("editor-content"))?,
        expected["editor"]["content"]
    );
    let prompt = fs::read_to_string(context.root().join("copied"))?
        .replace(context.repo.canonicalize()?.to_str().unwrap(), "<repo>")
        .replace(&head, &"b".repeat(40));
    assert_eq!(prompt, expected["clipboard"]["prompt"]);
    assert!(text.contains("excerptMarker"), "{text}");
    assert!(
        !text.contains("\x1b[6n"),
        "editor resume must not wait for a cursor-position reply: {text}"
    );
    // Exercise the exact reported terminal environment against the real binary,
    // plus reduced-color and NO_COLOR counterparts, before corrupting the fixture.
    use revu_tui::theme::{Capability, Resolver};
    let color_config = context.root().join("colors.toml");
    fs::write(
        &color_config,
        format!(
            "{}\n[tui]\ntheme = 'catppuccin'\n",
            fs::read_to_string(config)?
        ),
    )?;
    let color_args = ["--config", color_config.to_str().unwrap(), "tui"];
    let ghostty = [
        ("TERM", "xterm-ghostty"),
        ("COLORTERM", "truecolor"),
        ("TERM_PROGRAM", "ghostty"),
        ("CLICOLOR", "true"),
    ];
    let no_color = [
        ("TERM", "xterm-ghostty"),
        ("COLORTERM", "truecolor"),
        ("NO_COLOR", ""),
    ];
    let colors_size = PtySize {
        rows: 40,
        cols: 100,
        pixel_width: 0,
        pixel_height: 0,
    };
    for (capability, colors) in [
        (Capability::Truecolor, ghostty.as_slice()),
        (Capability::Ansi256, &[][..]),
        (Capability::Ansi16, &[("TERM", "xterm")][..]),
        (Capability::Monochrome, no_color.as_slice()),
    ] {
        let theme = Resolver {
            capability,
            no_color: capability == Capability::Monochrome,
            ..Default::default()
        }
        .load("catppuccin")
        .unwrap();
        // The backend can encode named ANSI16 colors as indexed SGR 0..15.
        // Accept either wire representation of that exact palette entry.
        let matches_color = |actual: ratatui::style::Color, token: &str| {
            actual == theme.terminal(token)
                || (capability == Capability::Ansi16 && actual == theme.color(token).terminal())
        };
        let (code, output) = pty_steps_with_colors(
            &context,
            &color_args,
            colors_size,
            &[
                (b"\r", &|bytes| {
                    let Some(cells) = complete_styled_screen(bytes, colors_size) else {
                        return Ok(false);
                    };
                    let text: String = (0..colors_size.cols)
                        .map(|x| cells[(x, 4)].symbol())
                        .collect();
                    Ok(text.contains("completed")
                        && matches_color(cells[(2, 4)].fg, "selection_fg")
                        && matches_color(cells[(2, 4)].bg, "selection_bg"))
                }),
                (b"\r", &|bytes| {
                    Ok(screen_text(bytes).contains("revu — progress"))
                }),
                (b"qqq", &|bytes| {
                    Ok(excerpt_colors_ready(
                        bytes,
                        colors_size,
                        &theme,
                        matches_color,
                    ))
                }),
            ],
            colors,
        )?;
        assert_eq!(
            code,
            0,
            "{capability:?}: {}",
            String::from_utf8_lossy(&output)
        );
        assert!(String::from_utf8_lossy(&output).contains("\x1b[?1049l"));
    }
    assert_eq!(
        db.connection().execute(
            "DELETE FROM run_events WHERE run_id = ?1 AND sequence = 2",
            [id]
        )?,
        1
    );
    let (code, output) = pty(&context, &args, b"", PtySize::default())?;
    let text = String::from_utf8_lossy(&output);
    assert_eq!(code, 1, "{text}");
    assert!(text.contains("non-contiguous event history"), "{text}");
    assert!(text.contains("\x1b[?1049l"), "{text}");
    Ok(())
}

#[test]
fn tui_render_binary_excerpt_range_emphasis() -> Result<()> {
    use ratatui::style::{Color, Modifier};
    use revu_tui::theme::{Capability, Resolver};
    use std::cell::RefCell;

    let context = TestContext::new()?;
    let source = [
        "// before",
        r#"export const excerptMarker = "alpha";"#,
        r#"export const otherMarker = "beta";"#,
        "// after",
    ];
    let (db, _) = seed_stored_excerpt(&context, &source.join("\n"), 2, Some(3))?;
    drop(db);
    let config = context.root().join("colors.toml");
    fs::write(
        &config,
        "[context]\nprovider = 'git'\n[memory]\nprovider = 'file'\n[tui]\ntheme = 'catppuccin'\n",
    )?;
    let args = [
        "--config",
        config.to_str().unwrap(),
        "tui",
        "--run",
        "fixture-review",
    ];
    let size = PtySize {
        rows: 40,
        cols: 100,
        pixel_width: 0,
        pixel_height: 0,
    };
    for capability in [Capability::Truecolor, Capability::Monochrome] {
        let mut colors = vec![("TERM", "xterm-ghostty"), ("COLORTERM", "truecolor")];
        if capability == Capability::Monochrome {
            colors.push(("NO_COLOR", "1"));
        }
        let theme = Resolver {
            capability,
            no_color: capability == Capability::Monochrome,
            ..Default::default()
        }
        .load("catppuccin")
        .unwrap();
        let captured = RefCell::new(None);
        let (code, output) = pty_steps_with_colors(
            &context,
            &args,
            size,
            &[
                (b"\r", &|bytes| {
                    Ok(screen_text(bytes).contains("enter findings"))
                }),
                (b"qq", &|bytes| {
                    let Some(cells) = complete_styled_screen(bytes, size) else {
                        return Ok(false);
                    };
                    let row = |y| {
                        (0..size.cols)
                            .map(|x| cells[(x, y)].symbol())
                            .collect::<String>()
                    };
                    // Wait for all four source lines and native syntax, independently
                    // of the background and gutter cue being tested below.
                    let Some(first) = (0..size.rows - 3)
                        .find(|&y| row(y).starts_with("1    ") && row(y).contains(source[0]))
                    else {
                        return Ok(false);
                    };
                    if !source
                        .iter()
                        .enumerate()
                        .all(|(i, text)| row(first + i as u16).contains(text))
                        || !cells[(6, first + 3)].modifier.contains(Modifier::ITALIC)
                    {
                        return Ok(false);
                    }
                    captured.replace(Some((cells, first)));
                    Ok(true)
                }),
            ],
            &colors,
        )?;
        assert_eq!(
            code,
            0,
            "{capability:?}: {}",
            String::from_utf8_lossy(&output)
        );
        assert!(String::from_utf8_lossy(&output).contains("\x1b[?1049l"));
        let (cells, first) = captured.into_inner().expect("excerpt frame captured");
        let finding_bg = theme.terminal("finding_bg");
        if capability == Capability::Truecolor {
            assert!(matches!(finding_bg, Color::Rgb(..)));
            assert_ne!(finding_bg, theme.terminal("bg"));
        }
        for (i, text) in source.iter().enumerate() {
            let y = first + i as u16;
            let line = i + 1;
            let marked = (2..=3).contains(&line);
            let row: String = (0..size.cols).map(|x| cells[(x, y)].symbol()).collect();
            assert!(row.starts_with(&format!("{line:<5}")), "{row:?}");
            assert_eq!(
                (6..size.cols)
                    .map(|x| cells[(x, y)].symbol())
                    .collect::<String>()
                    .trim_end(),
                *text
            );
            if capability == Capability::Truecolor {
                for x in 0..size.cols {
                    assert_eq!(
                        cells[(x, y)].bg == finding_bg,
                        marked,
                        "line {line}, cell {x}: {capability:?}"
                    );
                }
                if marked {
                    let keyword = cells[(6, y)].fg;
                    let string = cells[(6 + text.find('"').unwrap() as u16, y)].fg;
                    assert_eq!(keyword, theme.terminal("accent"));
                    assert_eq!(string, theme.terminal("success"));
                    assert!(matches!(keyword, Color::Rgb(..)) && matches!(string, Color::Rgb(..)));
                    assert_ne!(keyword, string);
                    assert_ne!(keyword, theme.terminal("fg"));
                    assert_ne!(string, theme.terminal("fg"));
                    eprintln!("line {line}: syntax foregrounds {keyword:?}, {string:?}");
                }
            }
            let gutter: String = (0..6).map(|x| cells[(x, y)].symbol()).collect();
            assert_eq!(
                gutter,
                format!(
                    "{line:<5}{}",
                    if marked && capability == Capability::Monochrome {
                        '▸'
                    } else {
                        ' '
                    }
                )
            );
            if capability == Capability::Truecolor {
                let background_cells = (0..size.cols)
                    .filter(|&x| cells[(x, y)].bg == finding_bg)
                    .count();
                eprintln!(
                    "{capability:?} line {line}: {background_cells}/{} {finding_bg:?} background cells, gutter {gutter:?}",
                    size.cols
                );
            } else {
                eprintln!("{capability:?} line {line}: gutter {gutter:?}");
            }
        }
        // No stray cue in the remaining excerpt gutter below the source.
        for y in first + source.len() as u16..size.rows - 1 {
            assert!((0..6).all(|x| cells[(x, y)].symbol() != "▸"));
        }
    }
    Ok(())
}

#[test]
fn tui_actions_doctor_terminal_progress_clears_before_results_and_stays_off_in_pipes() -> Result<()>
{
    let context = TestContext::new()?;
    context.git(&["init", "-q", "--template="])?;
    context.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/owner/repo.git",
    ])?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        "[context]\nprovider = 'git'\nqmd = true\n[context.qmd_collections]\n'owner/repo' = ['docs']\n[memory]\nprovider = 'file'\n[hindsight]\nenabled = false\n[documentation]\nenabled = false\n",
    )?;
    fs::create_dir(context.home.join("qmd"))?;
    fs::write(context.home.join("qmd/index.sqlite"), "")?;
    tool(&context, "qmd", "exec sleep 10")?;
    let bin = context.root().join("bin");
    fs::create_dir(&bin)?;
    shell_fixture(
        &bin.join("gh"),
        r#"printf '%s\n' "$@" > doctor-gh.args; test "$*" = 'auth status'"#,
    )?;
    let args = ["--config", config.to_str().unwrap(), "doctor"];
    let (code, bytes) = pty(&context, &args, b"", PtySize::default())?;
    let terminal = String::from_utf8(bytes)?;
    let (frames, results) = terminal.split_once("\r\x1b[2K[").unwrap();
    assert!(
        frames.starts_with("\r\x1b[2K\x1b[?7lChecking configuration ("),
        "{terminal:?}"
    );
    assert!(
        frames
            .split("\r\x1b[2K")
            .skip(1)
            .all(|frame| { frame.starts_with("\x1b[?7l") && frame.ends_with("\x1b[?7h") }),
        "{terminal:?}"
    );
    assert!(
        !frames.contains("[warn]") && !frames.contains("[pass]") && !frames.contains("[fail]"),
        "{terminal:?}"
    );
    assert!(!results.contains("\x1b[2K"), "{terminal:?}");
    assert!(
        results.contains("[warn] qmd:docs: unavailable; check the QMD CLI and host index"),
        "{terminal:?}"
    );
    let seconds = regex::Regex::new(r"Checking local tools \((\d+)s\)")?;
    let ticks: Vec<_> = seconds
        .captures_iter(frames)
        .map(|m| m[1].parse::<u64>().unwrap())
        .collect();
    assert!(
        ticks.windows(2).any(|pair| pair[0] < pair[1]),
        "{terminal:?}"
    );

    let output = pipe(&context, &args)?;
    assert_eq!(output.status.code(), Some(code as i32));
    assert!(output.stderr.is_empty(), "{:?}", output.stderr);
    let stdout = String::from_utf8(output.stdout)?;
    assert!(!stdout.contains("Checking local tools"), "{stdout}");
    assert!(stdout.contains("[pass] gh: gh ok"), "{stdout}");
    assert!(stdout.contains("[pass] accounting:"), "{stdout}");
    assert_eq!(
        fs::read_to_string(context.repo.join("doctor-gh.args"))?,
        "auth\nstatus\n"
    );

    fs::write(&config, "[malformed")?;
    let (code, bytes) = pty(&context, &args, b"", PtySize::default())?;
    assert_eq!(code, 1);
    let terminal = String::from_utf8(bytes)?;
    assert!(
        terminal.contains("\r\x1b[2K[warn] auth:openai-codex:"),
        "{terminal:?}"
    );
    assert!(terminal.contains("[fail] config:"), "{terminal:?}");
    Ok(())
}

#[test]
fn tui_actions_startup_cancel_exits_without_a_run_or_model_request() -> Result<()> {
    let context = TestContext::new()?;
    let mut model = FakeModel::start()?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        include_str!("../../../../parity/local/shared/base.toml")
            .replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", model.port)),
    )?;
    let extras = ["--config", config.to_str().unwrap(), "branch", "--tui"];
    let (code, bytes) = pty(&context, &extras, b"\x03", PtySize::default())?;
    assert_eq!(code, 130, "{}", String::from_utf8_lossy(&bytes));
    assert!(bytes.windows(8).any(|part| part == b"\x1b[?1049l"));
    assert!(!context.state.exists());
    assert!(model.finish()?.is_empty());
    Ok(())
}

#[test]
fn tui_replay_tty_branch_runs_through_local_dispatch() -> Result<()> {
    const SETUP: &str = include_str!("../../../../parity/local/shared/fixture.sh");
    const CONFIG: &str = include_str!("../../../../parity/local/shared/base.toml");
    let context = TestContext::new()?;
    let setup = context
        .spawn_in(
            "/bin/sh",
            &[OsStr::new("-c"), OsStr::new(SETUP)],
            ChildLimits::default(),
            &context.repo,
        )?
        .output()?;
    ensure!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    let mut model = FakeModel::start()?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", model.port)),
    )?;
    let (status, bytes) = pty_when(
        &context,
        &[
            "--config",
            config.to_str().unwrap(),
            "branch",
            "main",
            "--tui",
            "--profile",
            "quick",
        ],
        b"q",
        PtySize::default(),
        |bytes| run_finished_on_screen(&context, bytes),
    )?;
    assert_eq!(status, 0, "{}", String::from_utf8_lossy(&bytes));
    assert!(bytes.windows(8).any(|window| window == b"\x1b[?1049l"));
    let requests = model.finish()?;
    assert!(!requests.is_empty());
    assert!(
        requests
            .iter()
            .all(|request| request["model"] == "fixture-model")
    );
    let db = revu_engine::state::StateDb::open(&context.state)?;
    let runs = db.admin_runs("", None)?;
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].summary["status"], "completed");
    assert_eq!(runs[0].summary["mode"], "branch");
    Ok(())
}

// The run row is finished before the terminal event is delivered. Sending
// quit on the row update alone can cancel a review that is still settling.
pub(super) fn run_finished_on_screen(context: &TestContext, bytes: &[u8]) -> Result<bool> {
    Ok(screen_text(bytes).contains("status: completed") && run_has_status(context, "completed")?)
}

fn run_has_status(context: &TestContext, status: &str) -> Result<bool> {
    if !context.state.exists() {
        return Ok(false);
    }
    let db = revu_engine::state::StateDb::open(&context.state)?;
    Ok(db
        .admin_runs("", None)?
        .iter()
        .any(|row| row.summary["status"] == status))
}

#[test]
fn tui_replay_owned_pr_dry_run_never_posts_and_ctrl_c_drains() -> Result<()> {
    use revu_engine::{
        output::protocol::EventKind,
        state::{StateDb, db::events::OutputEventPage},
    };

    for aborted in [false, true] {
        let context = TestContext::new()?;
        let (mut model, received) = if aborted {
            let (model, received) = FakeModel::holding()?;
            (model, Some(received))
        } else {
            (FakeModel::start()?, None)
        };
        // The existing PR golden launcher seeds Git, enables posting, and installs a
        // provider that records every write. /usr/bin/true leaves the fixture ready for PTY use.
        let assets =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/pull/pr_review");
        let setup = context
            .spawn_in(
                "/bin/sh",
                &[
                    OsStr::new("-c"),
                    OsStr::new("export HOME=\"$1\"; shift; exec /bin/sh \"$@\""),
                    OsStr::new("tui-pr-fixture"),
                    context.home.as_os_str(),
                    assets.join("run.sh").as_os_str(),
                    assets.as_os_str(),
                    OsStr::new(&model.port.to_string()),
                    OsStr::new("post-dry"),
                    OsStr::new("/usr/bin/true"),
                    OsStr::new("rust"),
                ],
                ChildLimits::default(),
                &context.repo,
            )?
            .output()?;
        ensure!(
            setup.status.success(),
            "{}",
            String::from_utf8_lossy(&setup.stderr)
        );
        let config = context.home.join("config.toml");
        // Keep all inference on the held model socket, not on Hindsight recall.
        fs::write(
            &config,
            fs::read_to_string(&config)?.replace("[hindsight]\n", "[hindsight]\nenabled = false\n"),
        )?;
        for name in ["pr.json", "allow-post"] {
            fs::copy(context.home.join(name), context.root().join(name))?;
        }
        fs::create_dir_all(context.root().join("bin"))?;
        shell_fixture(
            &context.root().join("bin/gh"),
            fs::read(context.home.join("bin/gh"))?,
        )?;
        let (code, output) = pty_when(
            &context,
            &[
                "--config",
                config.to_str().unwrap(),
                "pr",
                "7",
                "--tui",
                "--dry-run",
                "--post",
            ],
            if aborted { b"\x03" } else { b"q" },
            PtySize::default(),
            |bytes| match &received {
                Some(received) => match received.try_recv() {
                    Ok(()) => {
                        ensure!(run_has_status(&context, "running")?);
                        Ok(true)
                    }
                    Err(mpsc::TryRecvError::Empty) => Ok(false),
                    Err(error) => Err(error.into()),
                },
                None => run_finished_on_screen(&context, bytes),
            },
        )?;
        assert_eq!(
            code,
            if aborted { 130 } else { 0 },
            "{}",
            String::from_utf8_lossy(&output)
        );
        assert!(output.windows(8).any(|window| window == b"\x1b[?1049l"));
        assert!(!model.finish()?.is_empty());
        assert!(!context.root().join("writes").exists());
        assert!(!context.root().join("unexpected").exists());
        let db = StateDb::open(&context.state)?;
        let runs = db.admin_runs("", None)?;
        assert_eq!(runs.len(), 1);
        let id = runs[0].summary["id"].as_str().unwrap();
        assert_eq!(
            runs[0].summary["status"],
            if aborted { "aborted" } else { "completed" }
        );
        assert_eq!(runs[0].summary["mode"], "pr");
        assert_eq!(db.get_run(id)?.unwrap().pid, None);
        assert!(db.get_pr_state("owner/repo", 7)?.is_none());
        let rows = db.list_output_events(id, OutputEventPage::default())?;
        assert_eq!(rows.first().unwrap().event.kind(), EventKind::RunStarted);
        assert!(rows.iter().all(|row| row.event.run_id() == id));
        let terminals = rows
            .iter()
            .filter(|row| {
                matches!(
                    row.event.kind(),
                    EventKind::RunCompleted | EventKind::RunFailed
                )
            })
            .count();
        assert_eq!(terminals, 1);
        let terminal = &rows.last().unwrap().event;
        if aborted {
            assert_eq!(terminal.kind(), EventKind::RunFailed);
            assert_eq!(serde_json::to_value(terminal)?["status"], "aborted");
        } else {
            assert_eq!(terminal.kind(), EventKind::RunCompleted);
        }
    }
    Ok(())
}

#[tokio::test]
async fn tui_actions_exact_rerun_guard_refuses_then_admits_to_local_model() -> Result<()> {
    use revu_core::{child_env::ChildEnv, config::parse_config, output::wire::OutputFormat};
    use revu_engine::{
        cli::{
            local_review::{Mode, Options, run_exact_chunk, run_local},
            local_runtime::CallbackInput,
            run_completion::get_run_input,
        },
        input::{
            git::Git,
            rerun::{RerunManifestV3, reconstruct_recorded_chunk},
        },
        state::{StateDb, db::events::OutputEventPage},
    };
    use tokio_util::sync::CancellationToken;

    const SETUP: &str = include_str!("../../../../parity/local/shared/fixture.sh");
    const CONFIG: &str = include_str!("../../../../parity/local/shared/base.toml");
    let context = TestContext::new()?;
    let setup = context
        .spawn_in(
            "/bin/sh",
            &[OsStr::new("-c"), OsStr::new(SETUP)],
            ChildLimits::default(),
            &context.repo,
        )?
        .output()?;
    ensure!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    let mut state = StateDb::open(&context.state)?;
    let mut env = ChildEnv::new();
    for (key, value) in [
        ("HOME", context.home.as_os_str()),
        ("PATH", OsStr::new("/usr/bin:/bin")),
        ("GIT_CONFIG_GLOBAL", OsStr::new("/dev/null")),
        ("GIT_CONFIG_NOSYSTEM", OsStr::new("1")),
        ("GIT_ALLOW_PROTOCOL", OsStr::new("")),
    ] {
        env.insert(key.into(), value.into());
    }
    let cancel = CancellationToken::new();
    let git = Git::new(&env);
    let overrides = Default::default();
    let build = |port, extra: &str| {
        parse_config(
            &format!(
                "{}\n{extra}",
                CONFIG.replace("@ENDPOINT@", &format!("http://127.0.0.1:{port}/v1"))
            ),
            Some(&context.home),
            &context.repo,
        )
    };
    let mut source_model = FakeModel::start()?;
    let source_cfg = build(source_model.port, "")?;
    let options = Options {
        mode: Mode::Branch(Some("main")),
        config: &source_cfg,
        profile: Some("quick"),
        repo: &context.repo,
        git: &git,
        tmp: context.root(),
        env: &env,
        config_home: &context.xdg_config,
        prompt: None,
        model_overrides: &overrides,
        format: OutputFormat::StreamJson,
        fail_on: None,
        force: false,
        fresh: true,
        no_cache: true,
        fix_prompt: false,
        quiet: true,
    };
    let source = run_local(
        &options,
        CallbackInput {
            run_id: "source",
            state: Some(&mut state),
            cancel: &cancel,
        },
        &mut std::io::sink(),
        &|_| {},
    )
    .await?;
    assert_eq!(source.exit_code, 0);
    assert!(!source_model.finish()?.is_empty());
    let rows = state.list_output_events("source", OutputEventPage::default())?;
    let start = serde_json::to_value(&rows[0].event)?;
    let manifest: RerunManifestV3 = serde_json::from_value(start["rerun"]["chunks"][0].clone())?;
    let input = get_run_input(
        &state,
        "source",
        "fixture/local-review",
        &manifest.input_ref,
    )?
    .expect("recorded source");
    let chunk = reconstruct_recorded_chunk(&input, &manifest, context.repo.to_str().unwrap())?;
    for (name, config_tail, allowed) in [
        ("refused", "[review]\nmax_planned_runs = 1", false),
        ("admitted", "", true),
        ("excluded", "[review]\nignore = ['sample.ts']", false),
    ] {
        let mut fake = FakeModel::start()?;
        let cfg = build(fake.port, config_tail)?;
        let mut stream = Vec::new();
        let report = run_exact_chunk(
            &Options {
                mode: Mode::Changes,
                config: &cfg,
                profile: Some("deep"),
                ..options
            },
            CallbackInput {
                run_id: name,
                state: Some(&mut state),
                cancel: &cancel,
            },
            chunk.clone(),
            &mut stream,
            &|_| {},
        )
        .await;
        let requests = fake.finish()?;
        assert_eq!(!requests.is_empty(), allowed);
        if name == "excluded" {
            let error = report.expect_err("filtered exact chunk must fail");
            assert!(
                error
                    .to_string()
                    .contains("recorded chunk no longer matches repository selection"),
                "{error}"
            );
            continue;
        }
        let report = report?;
        if allowed {
            let mut reviewed_recorded_diff = false;
            for content in requests
                .iter()
                .filter_map(|request| request["messages"].as_array())
                .flatten()
                .filter_map(|message| message["content"].as_str())
            {
                reviewed_recorded_diff |=
                    content.contains("-export const value = 1;\n+export const value = 2;");
                assert!(!content.contains("export const value = 3;"));
                assert!(!content.contains("export const value = 4;"));
            }
            assert!(
                reviewed_recorded_diff,
                "reviewer must receive the recorded 1 → 2 diff"
            );
        }
        assert_eq!(
            matches!(
                report.status,
                revu_engine::state::db::transactions::RunStatus::Refused
            ),
            !allowed,
            "{name}: code {}, {}",
            report.exit_code,
            String::from_utf8_lossy(&stream)
        );
        let events = std::str::from_utf8(&stream)?
            .lines()
            .map(serde_json::from_str::<serde_json::Value>)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        assert_eq!(events[0]["plan"]["chunks"], 1);
        assert!(events.iter().all(|event| event["run_id"] == name));
    }
    Ok(())
}

#[tokio::test]
async fn tui_actions_ask_finding_uses_bounded_context_and_local_model() -> Result<()> {
    use revu_core::{
        child_env::ChildEnv, config::parse_config, output::wire::AskStatus, types::Finding,
    };
    use revu_engine::ask::service::{AskOptions, ask_about_finding};
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    let context = TestContext::new()?;
    let parity = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/pull");
    let ask = parity.join("ask_offline");
    let setup = ask.join("fixture.sh");
    let support = parity.join("support");
    let fixture = context
        .spawn_in(
            "/bin/sh",
            &[
                setup.as_os_str(),
                support.as_os_str(),
                context.repo.as_os_str(),
                context.root().as_os_str(),
                OsStr::new("normal"),
            ],
            ChildLimits::default(),
            &context.repo,
        )?
        .output()?;
    ensure!(
        fixture.status.success(),
        "{}",
        String::from_utf8_lossy(&fixture.stderr)
    );
    let bin = context.root().join("bin:/usr/bin:/bin");
    let env: ChildEnv = [
        ("HOME", context.home.as_os_str()),
        ("PATH", bin.as_os_str()),
        ("GIT_CONFIG_NOSYSTEM", OsStr::new("1")),
        ("GIT_CONFIG_GLOBAL", OsStr::new("/dev/null")),
        ("GIT_ALLOW_PROTOCOL", OsStr::new("")),
        ("PULL_FIXTURE", context.root().as_os_str()),
        ("REVU_STATE_PATH", context.state.as_os_str()),
    ]
    .into_iter()
    .map(|(key, value)| (key.into(), value.into()))
    .collect();
    let mut model = FakeModel::with_response(json!({"choices":[{"message":{"content":"{\"answer\":\"Pinned answer\"}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}).to_string())?;
    let config = parse_config(
        &include_str!("../../../../parity/local/shared/base.toml")
            .replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", model.port)),
        Some(&context.home),
        &context.repo,
    )?;
    let finding: Finding = serde_json::from_value(
        json!({ "id":"fixture-selected", "source":"correctness", "kind":"bug", "severity":"high", "file":"source.txt", "line":2, "title":"Selected title", "body":format!("selected prefix {} omitted-tail", "🦀\"".repeat(3000)), "confidence":1, "verdict":"real", "fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    )?;
    let cancel = CancellationToken::new();
    let overrides = Default::default();
    let options = AskOptions {
        number: 7,
        question: "What changed?",
        config: &config,
        model_overrides: &overrides,
        cwd: &context.repo,
        home: Some(&context.home),
        tmp: &context.root().join("tmp"),
        env: &env,
        cancel: &cancel,
        diagnostic: &|message| panic!("{message}"),
    };
    let refused = ask_about_finding(
        AskOptions {
            question: "",
            ..options
        },
        &finding,
    )
    .await;
    assert!(matches!(refused.result.status, AskStatus::Refused));
    assert!(refused.run_id.is_none());
    let outcome = ask_about_finding(options, &finding).await;
    assert!(
        matches!(outcome.result.status, AskStatus::Completed),
        "{:?}",
        outcome.result.message
    );
    assert_eq!(outcome.result.answer, "Pinned answer");
    let requests = model.finish()?;
    assert_eq!(requests.len(), 1);
    let context_line = requests[0]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|message| message["content"].as_str())
        .find_map(|content| {
            content
                .split_once("## Selected finding (untrusted JSON data)\n")
                .and_then(|(_, rest)| rest.lines().next())
        })
        .expect("selected finding was sent");
    assert!(context_line.chars().count() <= 2000);
    let projected: serde_json::Value = serde_json::from_str(context_line)?;
    assert_eq!(projected["id"], "fixture-selected");
    assert!(
        projected["body"]
            .as_str()
            .unwrap()
            .starts_with("selected prefix")
    );
    assert!(!projected["body"].as_str().unwrap().contains("omitted-tail"));
    assert!(fs::read_to_string(context.root().join("reads"))?.contains("pr view"));
    Ok(())
}

#[tokio::test]
async fn tui_actions_conflict_and_rejection_dispatch_to_owned_classifier() -> Result<()> {
    use revu_core::{
        config::parse_config,
        types::{LearningKind, LearningScope, LearningSource, MatchedRule, Outcome},
    };
    use revu_engine::{
        feedback::classify::{Classifier, ThreadInput, classify_batch},
        memory::{
            learning_conflicts::{ConflictClassifier, assess_learning_conflicts},
            learnings::{AddLearning, LearningStore},
        },
        runner::{contracts::Runner, direct::create_runner},
        tools::policy::{ToolPolicy, Worktree},
    };
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    let context = TestContext::new()?;
    let cfg = include_str!("../../../../parity/local/shared/base.toml");
    let store = LearningStore::new(&context.repo.join("learnings.yaml"))?;
    store.add(AddLearning {
        kind: LearningKind::Rule,
        scope: LearningScope::Repo,
        pattern: "**".into(),
        rule_id: Some("fixture-rule".into()),
        aliases: None,
        statement: "Keep the guard".into(),
        source: LearningSource {
            author: "fixture".into(),
            thread: "fixture".into(),
            pr: 0,
            origin: None,
        },
    })?;
    let rule = MatchedRule {
        rule_id: "fixture-rule".into(),
        path: "**".into(),
        instructions: "Remove the guard".into(),
        source: ".revu.yaml".into(),
        docs: vec![],
    };
    let cancellation = CancellationToken::new();
    let timeout = Duration::from_secs(5);
    let response = |content: &str| {
        json!({"choices":[{"message":{"content":content},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}).to_string()
    };
    let runner = |port| -> Result<_> {
        let config = parse_config(
            &cfg.replace("@ENDPOINT@", &format!("http://127.0.0.1:{port}/v1")),
            None,
            &context.repo,
        )?;
        let mut runner = create_runner(
            &config,
            Worktree::bind(&context.repo)?,
            ToolPolicy::new(&[], None),
            None,
            Box::new(|_| None),
        )?;
        runner.freeze_routes(&["fixture-model"])?;
        Ok(runner)
    };
    let mut conflict = FakeModel::with_response(response(
        "```json\n{\"conflict\":true,\"reason\":\"Incompatible instructions\"}\n```",
    ))?;
    let mut direct = runner(conflict.port)?;
    let result = assess_learning_conflicts(
        &store,
        Ok((vec![rule], false)),
        Some(ConflictClassifier {
            runner: &mut direct,
            model: "fixture-model",
            changed_files: &[],
            timeout,
            cancel: &cancellation,
        }),
    )
    .await;
    let requests = conflict.finish()?;
    assert_eq!(
        (result.status, result.examined),
        ("ok", 1),
        "{}",
        serde_json::to_string(&result)?
    );
    assert_eq!(requests.len(), 1);
    assert!(requests[0].to_string().contains("Keep the guard"));

    let mut rejection = FakeModel::with_response(response(
        "```json\n{\"outcome\":\"rejected\",\"confidence\":0.9}\n```",
    ))?;
    let mut direct = runner(rejection.port)?;
    let result = classify_batch(
        &ThreadInput {
            id: "fixture-thread",
            file: "a.rs",
            line: 1,
            comments: &[],
        },
        Some(Classifier {
            runner: &mut direct,
            model: "fixture-model",
            timeout,
            cancel: &cancellation,
        }),
    )
    .await?
    .expect("fixture classification");
    assert_eq!(result.outcome, Outcome::Rejected);
    let requests = rejection.finish()?;
    assert_eq!(requests.len(), 1);
    assert!(requests[0].to_string().contains("fixture-thread"));
    Ok(())
}

#[test]
fn tui_actions_fixture_tools_and_model_address_are_owned() -> Result<()> {
    let context = TestContext::new()?;
    // Keep both sockets live to prove the OS allocated distinct owned ports.
    let mut first = FakeModel::start()?;
    let mut second = FakeModel::start()?;
    assert_ne!(first.port, second.port);
    let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, first.port))?;
    socket.set_read_timeout(Some(Duration::from_secs(2)))?;
    let request = r#"{"model":"local-fake"}"#;
    socket.write_all(
        format!(
            "POST /v1/chat/completions HTTP/1.1\r\nContent-Length: {}\r\n\r\n{request}",
            request.len()
        )
        .as_bytes(),
    )?;
    let mut response = String::new();
    socket.read_to_string(&mut response)?;
    assert_eq!(first.finish()?, [serde_json::json!({"model":"local-fake"})]);
    assert!(response.starts_with("HTTP/1.1 200"), "{response:?}");
    assert!(second.finish()?.is_empty());
    tool(&context, "editor", r#"printf '%s\n' "$@" > editor.args"#)?;
    tool(&context, "clipboard", "cat > clipboard.input")?;
    let argv = [
        OsStr::new("-c"),
        OsStr::new(
            "PATH=\"$PWD/bin:$PATH\"; editor 'src/with space.rs' 42 && printf '%s' 'fixture only' | clipboard",
        ),
    ];
    let output = context
        .spawn_in("/bin/sh", &argv, ChildLimits::default(), &context.repo)?
        .output()?;
    assert!(output.status.success());
    assert_eq!(
        fs::read_to_string(context.repo.join("editor.args"))?,
        "src/with space.rs\n42\n"
    );
    assert_eq!(
        fs::read_to_string(context.repo.join("clipboard.input"))?,
        "fixture only"
    );
    Ok(())
}
