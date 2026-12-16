pub fn has_control(value: &str) -> bool {
    value
        .chars()
        .any(|ch| matches!(ch, '\0'..='\u{1f}' | '\u{7f}'..='\u{9f}'))
}

pub fn has_ascii_control(value: &str) -> bool {
    value.bytes().any(|b| b.is_ascii_control())
}

fn unsafe_text_control(ch: char) -> bool {
    ch.is_control() && !matches!(ch, '\t' | '\n' | '\r')
}

pub fn has_unsafe_text_control(value: &str) -> bool {
    value.chars().any(unsafe_text_control)
}

pub fn plain_text(value: &str) -> String {
    value
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .chars()
        .filter(|&ch| !unsafe_text_control(ch))
        .collect()
}

/// Slice by UTF-16 code units, replacing a split surrogate on UTF-8 output.
pub fn utf16_prefix(text: &str, limit: usize) -> String {
    String::from_utf16_lossy(&text.encode_utf16().take(limit).collect::<Vec<_>>())
}

type LocaleKey = (Vec<(u8, char)>, Vec<u8>, Vec<bool>);

/// Deterministic en-US-style ordering for ASCII and common Latin text.
pub fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    fn weight(ch: char) -> (u8, char) {
        const PUNCT: &str = "\t\n\u{b}\u{c}\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
        PUNCT
            .find(ch)
            .map_or((1, ch), |index| (0, index as u8 as char))
    }
    fn letter(ch: char) -> (char, u8) {
        // Acute, grave, circumflex, diaeresis, tilde, ring, cedilla.
        const ACCENTS: [(char, &str); 6] = [
            ('a', "áàâäãå"),
            ('e', "éèêë"),
            ('i', "íìîï"),
            ('o', "óòôöõ"),
            ('u', "úùûü"),
            ('y', "ýỳŷÿ"),
        ];
        for (base, forms) in ACCENTS {
            if let Some(i) = forms.chars().position(|form| form == ch) {
                return (base, i as u8 + 1);
            }
        }
        match ch {
            'ñ' => ('n', 5),
            'ç' => ('c', 7),
            'ø' => ('o', 8),
            _ => (ch, 0),
        }
    }
    fn key(text: &str) -> LocaleKey {
        let mut primary = Vec::new();
        let mut accent = Vec::new();
        let mut case = Vec::new();
        for original in text
            .chars()
            .filter(|ch| !ch.is_control() || matches!(ch, '\t'..='\r'))
        {
            let mark = match original {
                '\u{301}' => 1,
                '\u{300}' => 2,
                '\u{302}' => 3,
                '\u{308}' => 4,
                '\u{303}' => 5,
                '\u{30a}' => 6,
                '\u{327}' => 7,
                '\u{338}' => 8,
                _ => 0,
            };
            if mark != 0
                && let Some(previous) = accent.last_mut()
            {
                *previous = mark;
                continue;
            }
            for lower in original.to_lowercase() {
                let (base, mark) = letter(lower);
                primary.push(weight(base));
                accent.push(mark);
                case.push(original.is_uppercase());
            }
        }
        (primary, accent, case)
    }
    key(a).cmp(&key(b))
}

pub fn js_whitespace(ch: char) -> bool {
    matches!(ch, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
