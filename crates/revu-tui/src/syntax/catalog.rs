use serde_json::Value;
use std::sync::LazyLock;
use tree_sitter::Language;

pub const FILENAMES: &str = include_str!("../../assets/syntax/filenames.tsv");
pub(super) const REFERENCE_JSON: &str = include_str!("../../assets/syntax/parser-catalog.json");
static REFERENCE: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(REFERENCE_JSON).expect("checked-in reference catalog"));

#[cfg(test)]
pub(super) fn reference() -> &'static Value {
    &REFERENCE
}

pub const EXCLUDED: &[&str] = &["gdscript", "latex", "typst", "vimdoc", "vue", "xml"];
pub fn canonical_filetype(name: &str) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    let normalized = match lower.as_str() {
        "javascriptreact" => "javascript",
        "typescriptreact" => "tsx",
        "csharp" | "c#" => "c_sharp",
        "shell" | "sh" => "bash",
        "assembly" => "asm",
        "c++" => "cpp",
        "common lisp" => "commonlisp",
        "emacs lisp" => "elisp",
        "objective-c" | "objective c" | "objective-c++" => "objc",
        "protocol buffer" => "proto",
        "ssh config" => "ssh_config",
        "git config" => "git_config",
        "godot resource" => "godot_resource",
        "qml" => "qmljs",
        "tree-sitter query" => "query",
        "pip requirements" => "requirements",
        "microsoft visual studio solution" => "sln",
        "html+erb" | "html+ecr" => "embedded_template",
        "git rebase todo" => "git_rebase",
        _ => &lower,
    }
    .replace('-', "_");
    if EXCLUDED.contains(&normalized.as_str()) || REFERENCE["assets"].get(&normalized).is_none() {
        return None;
    }
    Some(if normalized == "tsx" {
        "typescriptreact".to_owned()
    } else {
        normalized
    })
}

pub fn filetype_for_path(path: &str) -> Option<&'static str> {
    let basename = path.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
    let mut extension = None;
    for line in FILENAMES.lines() {
        let mut fields = line.split('\t');
        let (kind, pattern, language) = (fields.next()?, fields.next()?, fields.next()?);
        if kind == "F" && basename == pattern {
            return Some(language);
        }
        if kind == "E"
            && basename.ends_with(pattern)
            && extension.is_none_or(|(len, _)| pattern.len() > len)
        {
            extension = Some((pattern.len(), language));
        }
    }
    extension.map(|(_, language)| language)
}

pub fn ref_query_closure(language: &str) -> Option<Vec<&str>> {
    let language = if language == "typescriptreact" {
        "tsx"
    } else {
        language
    };
    REFERENCE["assets"].get(language)?;
    let parents: &[&str] = match language {
        "angular" => &["html"],
        "arduino" => &["cpp"],
        "cpp" | "glsl" | "objc" => &["c"],
        "cuda" => &["cpp"],
        "razor" => &["c_sharp"],
        "templ" => &["go"],
        "terraform" => &["hcl"],
        _ => &[],
    };
    let mut result = Vec::new();
    for &parent in parents {
        result.extend(ref_query_closure(parent)?);
    }
    result.push(language);
    Some(result)
}

#[derive(Clone, Copy)]
pub struct QuerySource {
    pub name: &'static str,
    pub text: &'static str,
}

pub struct Grammar {
    pub id: &'static str,
    pub language: fn() -> Language,
    pub queries: &'static [QuerySource],
    pub example: &'static str,
}

macro_rules! grammar {
    ($id:literal, $language:path, $source:literal, $( $name:literal => $query:expr ),+ $(,)?) => {
        Grammar { id: $id, language: || $language.into(), example: $source, queries: &[$(QuerySource { name: $name, text: $query }),+] }
    };
}

// The required native query closure is explicit. Every query must compile against
// the same grammar before any spans are published. TSX shares the TS grammar
// family's highlight query and JavaScript's JSX/base queries.
pub const GRAMMARS: &[Grammar] = &[
    grammar!("c", tree_sitter_c::LANGUAGE, "// comment\nif (x) return 1;", "c" => tree_sitter_c::HIGHLIGHT_QUERY),
    grammar!("cpp", tree_sitter_cpp::LANGUAGE, "// comment\nif (x) return 1;", "c" => tree_sitter_c::HIGHLIGHT_QUERY, "cpp" => tree_sitter_cpp::HIGHLIGHT_QUERY),
    grammar!("c_sharp", tree_sitter_c_sharp::LANGUAGE, "// comment\nclass Foo {}", "c_sharp" => include_str!("../../assets/syntax/c-sharp.scm")),
    grammar!("elixir", tree_sitter_elixir::LANGUAGE, "# comment\ndefmodule Demo do\nend", "elixir" => tree_sitter_elixir::HIGHLIGHTS_QUERY),
    grammar!("go", tree_sitter_go::LANGUAGE, "// comment\npackage main", "go" => tree_sitter_go::HIGHLIGHTS_QUERY),
    grammar!("java", tree_sitter_java::LANGUAGE, "// comment\nclass Demo {}", "java" => tree_sitter_java::HIGHLIGHTS_QUERY),
    grammar!("javascript", tree_sitter_javascript::LANGUAGE, "// comment\nconst value = <Tag/>;", "javascript" => tree_sitter_javascript::HIGHLIGHT_QUERY, "jsx" => tree_sitter_javascript::JSX_HIGHLIGHT_QUERY),
    grammar!("lua", tree_sitter_lua::LANGUAGE, "-- comment\nlocal value = 1", "lua" => tree_sitter_lua::HIGHLIGHTS_QUERY),
    grammar!("php", tree_sitter_php::LANGUAGE_PHP, "<?php\n// comment\nif ($a) { return 1; }", "php" => tree_sitter_php::HIGHLIGHTS_QUERY),
    grammar!("python", tree_sitter_python::LANGUAGE, "# comment\ndef foo():\n    pass", "python" => tree_sitter_python::HIGHLIGHTS_QUERY),
    grammar!("ruby", tree_sitter_ruby::LANGUAGE, "# comment\ndef foo\nend", "ruby" => tree_sitter_ruby::HIGHLIGHTS_QUERY),
    grammar!("rust", tree_sitter_rust::LANGUAGE, "// comment\nfn main() {}", "rust" => tree_sitter_rust::HIGHLIGHTS_QUERY),
    grammar!("scala", tree_sitter_scala::LANGUAGE, "// comment\nobject Main {}", "scala" => tree_sitter_scala::HIGHLIGHTS_QUERY),
    grammar!("swift", tree_sitter_swift::LANGUAGE, "// comment\nlet value = 1", "swift" => tree_sitter_swift::HIGHLIGHTS_QUERY),
    grammar!("typescript", tree_sitter_typescript::LANGUAGE_TYPESCRIPT, "// comment\nconst value: string = 'x';", "javascript" => tree_sitter_javascript::HIGHLIGHT_QUERY, "typescript" => tree_sitter_typescript::HIGHLIGHTS_QUERY),
    grammar!("typescriptreact", tree_sitter_typescript::LANGUAGE_TSX, "// comment\nconst value = <Tag/>;", "javascript" => tree_sitter_javascript::HIGHLIGHT_QUERY, "jsx" => tree_sitter_javascript::JSX_HIGHLIGHT_QUERY, "typescript" => tree_sitter_typescript::HIGHLIGHTS_QUERY),
    grammar!("zig", tree_sitter_zig::LANGUAGE, "// comment\nconst x = 1;", "zig" => tree_sitter_zig::HIGHLIGHTS_QUERY),
];

pub fn grammar(filetype: &str) -> Option<&'static Grammar> {
    GRAMMARS.iter().find(|grammar| grammar.id == filetype)
}

pub fn entries() -> impl Iterator<Item = (&'static str, Option<&'static Grammar>)> {
    REFERENCE["assets"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(name, _)| {
            let filetype = if name == "tsx" {
                "typescriptreact"
            } else {
                name.as_str()
            };
            (name.as_str(), grammar(filetype))
        })
}
