use super::{Colors, Diagnostic, DiagnosticKind};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Capability {
    Truecolor,
    Ansi256,
    #[default]
    Ansi16,
    Monochrome,
}
impl Capability {
    pub fn detect(no_color: bool, colorterm: Option<&str>, term: Option<&str>) -> Self {
        if no_color {
            Self::Monochrome
        } else if colorterm
            .is_some_and(|v| v.eq_ignore_ascii_case("truecolor") || v.eq_ignore_ascii_case("24bit"))
        {
            Self::Truecolor
        } else if term.is_some_and(|v| v.to_ascii_lowercase().contains("256color")) {
            Self::Ansi256
        } else {
            Self::Ansi16
        }
    }
    fn palette_len(self) -> usize {
        match self {
            Self::Ansi16 => 16,
            Self::Ansi256 => 256,
            _ => 0,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Color {
    Default,
    Rgb([u8; 3]),
    Ansi(u8),
}
impl Color {
    pub fn terminal(self) -> ratatui::style::Color {
        use ratatui::style::Color as Term;
        match self {
            Self::Default => Term::Reset,
            Self::Rgb([r, g, b]) => Term::Rgb(r, g, b),
            Self::Ansi(n) => Term::Indexed(n),
        }
    }
    pub fn for_capability(self, capability: Capability) -> ratatui::style::Color {
        use ratatui::style::Color as Term;
        if let (Capability::Ansi16, Self::Ansi(index @ 0..=15)) = (capability, self) {
            return [
                Term::Black,
                Term::Red,
                Term::Green,
                Term::Yellow,
                Term::Blue,
                Term::Magenta,
                Term::Cyan,
                Term::Gray,
                Term::DarkGray,
                Term::LightRed,
                Term::LightGreen,
                Term::LightYellow,
                Term::LightBlue,
                Term::LightMagenta,
                Term::LightCyan,
                Term::White,
            ][usize::from(index)];
        }
        if capability == Capability::Monochrome {
            Term::Reset
        } else {
            self.terminal()
        }
    }
    pub fn nominal(self) -> Option<[u8; 3]> {
        match self {
            Self::Default => None,
            Self::Rgb(rgb) => Some(rgb),
            Self::Ansi(n) => Some(ansi(n)),
        }
    }
}

const ANSI: [[u8; 3]; 16] = [
    [0, 0, 0],
    [128, 0, 0],
    [0, 128, 0],
    [128, 128, 0],
    [0, 0, 128],
    [128, 0, 128],
    [0, 128, 128],
    [192, 192, 192],
    [128, 128, 128],
    [255, 0, 0],
    [0, 255, 0],
    [255, 255, 0],
    [0, 0, 255],
    [255, 0, 255],
    [0, 255, 255],
    [255, 255, 255],
];
fn ansi(n: u8) -> [u8; 3] {
    match n {
        0..=15 => ANSI[usize::from(n)],
        16..=231 => {
            let v = usize::from(n - 16);
            let levels = [0, 95, 135, 175, 215, 255];
            [levels[v / 36], levels[v / 6 % 6], levels[v % 6]]
        }
        _ => [8 + 10 * (n - 232); 3],
    }
}

pub(super) fn quantize(color: Color, capability: Capability) -> Color {
    match (capability, color) {
        (Capability::Monochrome, _) => Color::Default,
        (Capability::Truecolor, _)
        | (Capability::Ansi256, Color::Ansi(_))
        | (_, Color::Default) => color,
        _ => {
            let rgb = color.nominal().expect("colored value");
            (0..capability.palette_len())
                .map(|i| i as u8)
                .min_by_key(|&i| {
                    rgb.into_iter()
                        .zip(ansi(i))
                        .map(|(a, b)| (i32::from(a) - i32::from(b)).pow(2))
                        .sum::<i32>()
                })
                .map_or(color, Color::Ansi)
        }
    }
}

fn linear(channel: u8) -> f64 {
    let c = f64::from(channel) / 255.0;
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}
fn luminance(rgb: [u8; 3]) -> f64 {
    let [r, g, b] = rgb.map(linear);
    0.2126 * r + 0.7152 * g + 0.0722 * b
}
pub fn contrast(a: [u8; 3], b: [u8; 3]) -> f64 {
    let (a, b) = (luminance(a), luminance(b));
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}
fn lab(color: [u8; 3]) -> [f64; 3] {
    let [r, g, b] = color.map(linear);
    let l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b).cbrt();
    let m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b).cbrt();
    let s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b).cbrt();
    [
        0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ]
}
fn lab_distance(a: [f64; 3], b: [f64; 3]) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1]).hypot(a[2] - b[2])
}
pub fn separation(a: Color, b: Color) -> f64 {
    a.nominal()
        .zip(b.nominal())
        .map_or(0.0, |(a, b)| lab_distance(lab(a), lab(b)))
}
fn surface_score(candidate: [f64; 3], ordinary: [f64; 3], intended: [f64; 3]) -> f64 {
    let [l, a, b] = ordinary;
    let [_, ca, cb] = candidate;
    lab_distance(candidate, intended)
        + if l > 0.6 {
            (-ca).max(0.0) * 3.0 + (-cb).max(0.0) * 3.0
        } else {
            (ca - a).hypot(cb - b) * 2.0
        }
}
fn diag(
    out: &mut Vec<Diagnostic>,
    kind: DiagnosticKind,
    token: &'static str,
    message: impl Into<String>,
) {
    if !out
        .iter()
        .any(|entry| entry.kind == kind && entry.token == token)
    {
        out.push(Diagnostic {
            kind,
            token,
            message: message.into(),
        });
    }
}
const PAIRS: &[(&str, &str, f64)] = &[
    ("fg", "bg", 4.5),
    ("accent", "bg", 4.5),
    ("critical", "bg", 4.5),
    ("high", "bg", 4.5),
    ("medium", "bg", 4.5),
    ("success", "bg", 4.5),
    ("warning", "bg", 4.5),
    ("error", "bg", 4.5),
    ("info", "bg", 4.5),
    ("diff_add", "bg", 4.5),
    ("diff_del", "bg", 4.5),
    ("diff_ctx", "bg", 4.5),
    ("heading", "bg", 4.5),
    ("muted", "bg", 3.0),
    ("low", "bg", 3.0),
    ("border", "bg", 3.0),
    ("border_active", "bg", 3.0),
    ("selection_fg", "selection_bg", 4.5),
];
const EXCERPT: &[&str] = &[
    "fg", "accent", "success", "warning", "info", "heading", "muted",
];
fn ratio(token: &str) -> f64 {
    if token == "muted" { 3.0 } else { 4.5 }
}
struct Indexed {
    entries: Vec<(f64, [f64; 3])>,
}
impl Indexed {
    fn new(len: usize) -> Self {
        Self {
            entries: (0..len)
                .map(|i| {
                    let rgb = ansi(i as u8);
                    (luminance(rgb), lab(rgb))
                })
                .collect(),
        }
    }
    fn closest(
        &self,
        current: Color,
        source: Color,
        backgrounds: &[f64],
        ratio: f64,
    ) -> Option<(Color, f64)> {
        let original = lab(source.nominal()?);
        let preferred = [current, source].into_iter().filter_map(|color| {
            if let Color::Ansi(i) = color {
                Some(i as usize)
            } else {
                None
            }
        });
        let mut best = None;
        for i in preferred.chain(0..self.entries.len()) {
            let Some(&(lum, value)) = self.entries.get(i) else {
                continue;
            };
            if !backgrounds
                .iter()
                .all(|&bg| (lum.max(bg) + 0.05) / (lum.min(bg) + 0.05) >= ratio)
            {
                continue;
            }
            let score = lab_distance(value, original);
            if best.is_none_or(|(_, previous)| score < previous) {
                best = Some((Color::Ansi(i as u8), score));
            }
        }
        best
    }
}

pub(super) fn repair(
    colors: &mut Colors,
    raw: &Colors,
    capability: Capability,
    out: &mut Vec<Diagnostic>,
) -> Result<(), String> {
    use DiagnosticKind::{Adjusted, Unverifiable, Warning};
    let indexed = Indexed::new(capability.palette_len());
    for &(token, bg, ratio) in PAIRS {
        let (fg, bg) = (colors[token], colors[bg]);
        if !indexed.entries.is_empty()
            && let (Some(fg), Some(bg)) = (fg.nominal(), bg.nominal())
        {
            if contrast(fg, bg) < ratio
                && let Some((adjusted, _)) =
                    indexed.closest(colors[token], raw[token], &[luminance(bg)], ratio)
                && adjusted != colors[token]
            {
                colors.insert(token, adjusted);
                diag(
                    out,
                    Adjusted,
                    token,
                    format!("theme {token} requantized for contrast"),
                );
            }
            continue;
        }
        let (Color::Rgb(fg), Color::Rgb(bg)) = (fg, bg) else {
            diag(
                out,
                Unverifiable,
                token,
                format!("theme {token} contrast unverifiable"),
            );
            continue;
        };
        if contrast(fg, bg) >= ratio {
            continue;
        }
        let endpoint = if contrast([0; 3], bg) >= contrast([255; 3], bg) {
            [0; 3]
        } else {
            [255; 3]
        };
        if contrast(endpoint, bg) < ratio {
            return Err(format!("theme {token} cannot meet contrast"));
        }
        colors.insert(token, Color::Rgb(endpoint));
        diag(
            out,
            Adjusted,
            token,
            format!("theme {token} adjusted for contrast"),
        );
    }
    let ordinary = colors["bg"];
    let surface = colors["finding_bg"];
    if ordinary.nominal().is_none()
        || surface.nominal().is_none()
        || EXCERPT
            .iter()
            .any(|&token| colors[token].nominal().is_none())
    {
        colors.insert("finding_bg", ordinary);
        diag(
            out,
            Unverifiable,
            "finding_bg",
            "unknown excerpt colours; using range cue",
        );
        return Ok(());
    }
    let ordinary_rgb = ordinary.nominal().expect("checked");
    let surface_rgb = surface.nominal().expect("checked");
    let ordinary_lab = lab(ordinary_rgb);
    let surface_lab = lab(surface_rgb);
    let readable = |rgb| {
        EXCERPT
            .iter()
            .all(|&token| contrast(colors[token].nominal().expect("checked"), rgb) >= ratio(token))
    };
    if (indexed.entries.is_empty() || readable(ordinary_rgb))
        && readable(surface_rgb)
        && lab_distance(surface_lab, ordinary_lab) >= 0.05
    {
        return Ok(());
    }
    if !indexed.entries.is_empty() {
        let mut best = None;
        let ordinary_lum = luminance(ordinary_rgb);
        for (i, &(lum, color)) in indexed.entries.iter().enumerate() {
            if lab_distance(color, ordinary_lab) < 0.05 {
                continue;
            }
            let Some(matches) = EXCERPT
                .iter()
                .map(|&token| {
                    indexed.closest(
                        colors[token],
                        raw[token],
                        &[ordinary_lum, lum],
                        ratio(token),
                    )
                })
                .collect::<Option<Vec<_>>>()
            else {
                continue;
            };
            let score = surface_score(color, ordinary_lab, surface_lab)
                + matches.iter().map(|(_, d)| d).sum::<f64>() / EXCERPT.len() as f64;
            let candidate = Color::Ansi(i as u8);
            if best.as_ref().is_none_or(|(_, _, previous)| {
                score < *previous || (score == *previous && surface == candidate)
            }) {
                best = Some((candidate, matches, score));
            }
        }
        let background = best
            .as_ref()
            .map_or(ordinary, |(background, _, _)| *background);
        if background != surface {
            colors.insert("finding_bg", background);
            diag(
                out,
                Adjusted,
                "finding_bg",
                if best.is_some() {
                    "indexed excerpt background repaired for visibility and contrast"
                } else {
                    "indexed palette cannot provide readable separation; using range cue"
                },
            );
        } else if best.is_none() {
            diag(
                out,
                Warning,
                "finding_bg",
                "indexed palette cannot provide readable separation; using range cue",
            );
        }
        if let Some((_, matches, _)) = best {
            for (&token, (color, _)) in EXCERPT.iter().zip(matches) {
                if colors[token] == color {
                    continue;
                }
                colors.insert(token, color);
                diag(
                    out,
                    Adjusted,
                    token,
                    format!("theme {token} requantized for excerpt contrast"),
                );
            }
        }
    } else {
        let mut best = None;
        for r in (0..=255).step_by(17) {
            for g in (0..=255).step_by(17) {
                for b in (0..=255).step_by(17) {
                    let candidate = [r, g, b];
                    if !readable(candidate) {
                        continue;
                    }
                    let color = lab(candidate);
                    if lab_distance(color, ordinary_lab) < 0.05 {
                        continue;
                    }
                    let score = surface_score(color, ordinary_lab, surface_lab);
                    if best.is_none_or(|(_, previous)| score < previous) {
                        best = Some((candidate, score));
                    }
                }
            }
        }
        colors.insert(
            "finding_bg",
            best.map_or(ordinary, |(rgb, _)| Color::Rgb(rgb)),
        );
        diag(
            out,
            Adjusted,
            "finding_bg",
            if best.is_some() {
                "theme finding_bg adjusted for visible excerpt contrast"
            } else {
                "theme finding_bg: no visibly distinct readable surface found; using non-color range cue"
            },
        );
    }
    Ok(())
}
