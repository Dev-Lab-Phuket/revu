//! Reference TUI theme lookup and palette resolution.
mod palette;
#[cfg(test)]
mod tests;

use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
};

pub use palette::{Capability, Color, contrast, separation};

macro_rules! assets {
    ($($name:literal),+ $(,)?) => {
        const BUNDLED: &[(&str, &[u8])] = &[$(($name, include_bytes!(concat!("../../../../themes/", $name, ".json")))),+];
    };
}
assets!(
    "default",
    "monochrome",
    "tokyonight",
    "catppuccin",
    "gruvbox",
    "dracula",
    "nord",
    "one-dark",
    "solarized",
    "github"
);

pub fn bundled_bytes(name: &str) -> Option<&'static [u8]> {
    BUNDLED
        .iter()
        .find_map(|&(key, bytes)| (key == name).then_some(bytes))
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Variant {
    #[default]
    Dark,
    Light,
}
impl Variant {
    pub fn resolve(value: &str) -> Self {
        if value == "light" {
            Self::Light
        } else {
            Self::Dark
        }
    }
    fn key(self) -> &'static str {
        match self {
            Self::Dark => "dark",
            Self::Light => "light",
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Source {
    Bundled,
    User,
    Repo,
    Monochrome,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DiagnosticKind {
    Adjusted,
    Warning,
    Unverifiable,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Diagnostic {
    pub kind: DiagnosticKind,
    pub token: &'static str,
    pub message: String,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Theme {
    pub name: String,
    pub variant: Variant,
    pub source: Source,
    pub capability: Capability,
    pub colors: BTreeMap<&'static str, Color>,
    pub diagnostics: Vec<Diagnostic>,
}
impl Theme {
    pub fn color(&self, token: &str) -> Color {
        let token = if token == "text" { "fg" } else { token };
        self.colors.get(token).copied().unwrap_or(Color::Default)
    }
    pub fn terminal(&self, token: &str) -> ratatui::style::Color {
        self.color(token).for_capability(self.capability)
    }
    pub fn range_cue(&self) -> bool {
        separation(self.color("finding_bg"), self.color("bg")) < 0.05
    }
}

#[derive(Clone, Debug, Default)]
pub struct Resolver {
    pub user_dir: Option<PathBuf>,
    pub repo_dir: Option<PathBuf>,
    pub variant: Variant,
    pub capability: Capability,
    pub no_color: bool,
    pub strict: bool,
}
impl Resolver {
    fn layers(&self) -> [(Option<PathBuf>, Source); 2] {
        [
            (self.user_dir.clone(), Source::User),
            (
                self.repo_dir.as_ref().map(|path| path.join(".revu/themes")),
                Source::Repo,
            ),
        ]
    }

    pub fn names(&self) -> Result<Vec<String>, String> {
        let mut names: BTreeSet<_> = BUNDLED.iter().map(|(name, _)| (*name).to_owned()).collect();
        for (dir, _) in self.layers() {
            let Some(dir) = dir else { continue };
            match fs::read_dir(&dir) {
                Ok(entries) => {
                    for entry in entries {
                        let entry = entry.map_err(|error| error.to_string())?;
                        if let Some(name) = entry
                            .file_name()
                            .to_str()
                            .and_then(|name| name.strip_suffix(".json"))
                            .filter(|name| valid_name(name))
                        {
                            names.insert(name.to_owned());
                        }
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => (),
                Err(err) => return Err(err.to_string()),
            }
        }
        Ok(names.into_iter().collect())
    }

    pub fn load(&self, name: &str) -> Result<Theme, String> {
        let (name, variant, capability) = if self.no_color {
            ("monochrome", Variant::Dark, Capability::Monochrome)
        } else {
            (name, self.variant, self.capability)
        };
        if !valid_name(name) {
            return Err("invalid theme name".into());
        }
        let (asset, source) = if self.no_color {
            (
                decode(bundled_bytes(name).expect("monochrome is bundled"))?,
                Source::Monochrome,
            )
        } else {
            self.asset(name)?
        };
        let base = decode(bundled_bytes("default").expect("default is bundled"))?;
        let fallback = resolve_raw(&base, variant, None)?;
        let raw = resolve_raw(&asset, variant, Some(&fallback))?;
        let mut colors = raw
            .iter()
            .map(|(&key, &color)| (key, palette::quantize(color, capability)))
            .collect();
        let mut diagnostics = Vec::new();
        palette::repair(&mut colors, &raw, capability, &mut diagnostics)?;
        if self.strict
            && diagnostics
                .iter()
                .any(|diagnostic| diagnostic.kind == DiagnosticKind::Adjusted)
        {
            return Err("theme contrast adjustment required".into());
        }
        Ok(Theme {
            name: name.into(),
            variant,
            capability,
            source,
            colors,
            diagnostics,
        })
    }

    fn asset(&self, name: &str) -> Result<(Value, Source), String> {
        for (dir, source) in self.layers() {
            let Some(dir) = dir else { continue };
            let path = dir.join(format!("{name}.json"));
            let invalid = |error: &dyn std::fmt::Display| format!("invalid theme {name}: {error}");
            match fs::symlink_metadata(&path) {
                Ok(metadata) => {
                    if !metadata.is_file() {
                        return Err(invalid(
                            &"theme asset must be a regular file inside its layer",
                        ));
                    }
                    if source == Source::Repo
                        && !self.repo_dir.as_deref().is_some_and(|repo| {
                            repo.canonicalize()
                                .ok()
                                .zip(dir.canonicalize().ok())
                                .is_some_and(|(root, layer)| layer == root.join(".revu/themes"))
                        })
                    {
                        return Err(invalid(
                            &"theme asset must be a regular file inside its layer",
                        ));
                    }
                    let bytes = read_asset(&dir, &path).map_err(|error| invalid(&error))?;
                    return Ok((decode(&bytes).map_err(|error| invalid(&error))?, source));
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => (),
                Err(err) => return Err(invalid(&err)),
            }
        }
        let bytes = bundled_bytes(name).ok_or_else(|| format!("theme not found: {name}"))?;
        Ok((decode(bytes)?, Source::Bundled))
    }
}

fn read_asset(dir: &Path, path: &Path) -> io::Result<Vec<u8>> {
    use rustix::fs::{Mode, OFlags, open, openat};
    use std::io::Read;
    const MAX: u64 = 1024 * 1024;
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::other("invalid theme path"))?;
    let directory = open(dir, flags | OFlags::DIRECTORY, Mode::empty())?;
    let asset = fs::File::from(openat(&directory, name, flags, Mode::empty())?);
    let metadata = asset.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX {
        return Err(io::Error::other(
            "theme asset is not a bounded regular file",
        ));
    }
    let mut bytes = Vec::new();
    asset.take(MAX + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX {
        return Err(io::Error::other("theme asset exceeds size limit"));
    }
    Ok(bytes)
}

pub fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}
fn decode(bytes: &[u8]) -> Result<Value, String> {
    serde_json::from_slice(bytes).map_err(|error| error.to_string())
}
type Colors = BTreeMap<&'static str, Color>;
const TOKENS: &[(&str, &str)] = &[
    ("bg", "background"),
    ("fg", "text"),
    ("muted", "textMuted"),
    ("border", "border"),
    ("border_active", "borderActive"),
    ("accent", "primary"),
    ("selection_bg", "backgroundElement"),
    ("selection_fg", "text"),
    ("finding_bg", "diffHighlight"),
    ("critical", "error"),
    ("high", "error"),
    ("medium", "warning"),
    ("low", "textMuted"),
    ("success", "success"),
    ("warning", "warning"),
    ("error", "error"),
    ("info", "info"),
    ("diff_add", "diffAdded"),
    ("diff_del", "diffRemoved"),
    ("diff_ctx", "diffContext"),
    ("heading", "accent"),
];

fn resolve_raw(
    asset: &Value,
    variant: Variant,
    fallback: Option<&Colors>,
) -> Result<Colors, String> {
    let theme = asset
        .get("theme")
        .and_then(Value::as_object)
        .ok_or("theme must contain theme object")?;
    let defs = asset
        .get("defs")
        .filter(|value| value.is_object())
        .unwrap_or(&Value::Null);
    let mut out = Colors::new();
    for &(token, key) in TOKENS {
        let value = match theme.get(key) {
            Some(value) => parse(value, defs, variant, &mut Vec::new(), 0)?,
            None if token == "finding_bg" => out["bg"].nominal().map_or(Color::Default, |rgb| {
                let (tint, amount) = if variant == Variant::Light {
                    ([255, 220, 0], 0.18)
                } else {
                    ([255, 200, 80], 0.12)
                };
                Color::Rgb(std::array::from_fn(|i| {
                    (f64::from(rgb[i]) + (f64::from(tint[i]) - f64::from(rgb[i])) * amount).round()
                        as u8
                }))
            }),
            None => fallback
                .and_then(|colors| colors.get(token).copied())
                .ok_or("invalid theme color")?,
        };
        out.insert(token, value);
    }
    Ok(out)
}

fn parse<'a>(
    value: &'a Value,
    defs: &'a Value,
    variant: Variant,
    seen: &mut Vec<&'a str>,
    depth: usize,
) -> Result<Color, String> {
    if depth >= 32 {
        return Err("theme reference depth exceeded".into());
    }
    if value.is_object() {
        let key = variant.key();
        return parse(
            value
                .get(key)
                .ok_or_else(|| format!("theme variant missing {key}"))?,
            defs,
            variant,
            seen,
            depth + 1,
        );
    }
    if value.is_number() {
        let n = value
            .as_f64()
            .filter(|n| n.fract() == 0.0 && (0.0..=255.0).contains(n))
            .ok_or("invalid ANSI color")?;
        return Ok(Color::Ansi(n as u8));
    }
    let text = value.as_str().ok_or("invalid theme color")?;
    if text == "none" {
        return Ok(Color::Default);
    }
    if let Some(rgb) = text
        .strip_prefix('#')
        .filter(|hex| hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        let n = u32::from_str_radix(rgb, 16).map_err(|_| "invalid theme color")?;
        return Ok(Color::Rgb([(n >> 16) as u8, (n >> 8) as u8, n as u8]));
    }
    if seen.contains(&text) {
        return Err("theme reference cycle".into());
    }
    let target = defs
        .get(text)
        .ok_or_else(|| format!("unknown theme reference: {text}"))?;
    seen.push(text);
    parse(target, defs, variant, seen, depth + 1)
}
