use std::{fs, path::Path};

#[track_caller]
pub fn fixture(name: &str) -> Vec<u8> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/wire")
        .join(name);
    fs::read(&path)
        .unwrap_or_else(|error| panic!("cannot read wire fixture {}: {error}", path.display()))
}

#[track_caller]
pub fn compare(name: &str, actual: &[u8]) {
    let expected = fixture(name);
    if actual != expected {
        let offset = expected
            .iter()
            .zip(actual)
            .position(|(left, right)| left != right)
            .unwrap_or(expected.len().min(actual.len()));
        let excerpt = |bytes: &[u8]| {
            String::from_utf8_lossy(
                &bytes[offset.saturating_sub(30)..(offset + 60).min(bytes.len())],
            )
            .into_owned()
        };
        panic!(
            "wire fixture {name} differs at byte {offset} (expected {} bytes, got {}):\nexpected: {:?}\n  actual: {:?}",
            expected.len(),
            actual.len(),
            excerpt(&expected),
            excerpt(actual),
        );
    }
}
