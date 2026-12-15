use revu_core::input::declarations::{DeclarationParse, parse_declarations};
use serde_json::{Value, json};

#[test]
fn core_declarations_match_typescript_capture() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/core_behavior/declarations.json")).unwrap();
    let actual = parse_declarations("src/example.TS", fixture["source"].as_str().unwrap());
    assert_eq!(json!(actual), fixture["expected"]);
}

#[test]
fn core_declarations_never_return_partial_results() {
    for (path, source) in [
        ("example.py", "const x = 1;"),
        ("example.ts", "export function ok() {}\nconst broken = {"),
        ("example.ts", "const x = 1;\nconst x = 2;"),
        ("example.ts", "const x = 1;\ncall();"),
        ("example.ts", "const x = 1;\n/* unclosed"),
        ("example.ts", "const x = 1;\nconst y = 'unclosed;"),
        ("example.ts", "const x = 1\nconst y = 2;"),
        ("example.ts", "const x = 1, y = 2;"),
        ("example.ts", "class X {}\nconst item = 🦀;"),
        ("example.ts", "// heading"),
    ] {
        assert_eq!(
            parse_declarations(path, source),
            DeclarationParse::Unsupported,
            "{source}"
        );
    }
    for ext in ["ts", "js", "mts", "cts", "mjs", "cjs"] {
        assert_eq!(
            parse_declarations(&format!("example.{ext}"), "\u{feff} \r\n\t"),
            DeclarationParse::NoDeclarations
        );
    }
}
