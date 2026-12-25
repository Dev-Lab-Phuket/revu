use super::*;
use std::{
    fs,
    os::unix::{
        fs::{PermissionsExt, symlink},
        net::UnixListener,
    },
    process::Command,
};

#[test]
fn archive_is_filtered_and_normalized() {
    let base = tempfile::tempdir().unwrap();
    let root = base.path().join("checkout");
    fs::create_dir_all(root.join("nested/.git")).unwrap();
    fs::write(root.join(".git"), "gitdir: /secret").unwrap();
    fs::write(root.join("nested/.git/secret"), "secret").unwrap();
    fs::write(base.path().join("secret"), "host only").unwrap();
    fs::write(root.join("script"), "echo ok").unwrap();
    fs::set_permissions(root.join("script"), fs::Permissions::from_mode(0o6755)).unwrap();
    fs::write(root.join("nested/plain"), "text").unwrap();
    symlink(base.path().join("secret"), root.join("outside")).unwrap();
    symlink(base.path(), root.join("outside-dir")).unwrap();
    let long_name = "long-name".repeat(20);
    let long_target = base.path().join("long-target".repeat(20));
    symlink(&long_target, root.join(&long_name)).unwrap();
    let _socket = UnixListener::bind(root.join("socket")).unwrap();
    let archive_file = base.path().join("archive.tar");
    let mut bytes = Vec::new();
    archive(
        &root.canonicalize().unwrap(),
        &mut bytes,
        MAX_BYTES,
        MAX_ENTRIES,
        &CancellationToken::new(),
    )
    .unwrap();
    fs::write(&archive_file, &bytes).unwrap();
    let extracted = base.path().join("extracted");
    fs::create_dir(&extracted).unwrap();
    // Independent host tar reader checks portability, including GNU long records.
    let result = Command::new("/usr/bin/tar")
        .args(["-xf"])
        .arg(&archive_file)
        .arg("-C")
        .arg(&extracted)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        fs::read_to_string(extracted.join("script")).unwrap(),
        "echo ok"
    );
    assert_eq!(
        fs::metadata(extracted.join("script")).unwrap().mode() & 0o7777,
        0o755
    );
    assert_eq!(
        fs::read_to_string(extracted.join("nested/plain")).unwrap(),
        "text"
    );
    assert_eq!(
        fs::read_link(extracted.join("outside")).unwrap(),
        base.path().join("secret")
    );
    assert_eq!(
        fs::read_link(extracted.join("outside-dir")).unwrap(),
        base.path()
    );
    assert_eq!(
        fs::read_link(extracted.join(&long_name)).unwrap(),
        long_target
    );
    assert_eq!(fs::read_dir(&extracted).unwrap().count(), 5);
    assert!(!extracted.join("nested/.git").exists());
    // Check normalized ownership and timestamp directly in each physical header.
    let mut offset = 0;
    let mut count = 0;
    while bytes[offset..offset + BLOCK].iter().any(|&b| b != 0) {
        let header = &bytes[offset..offset + BLOCK];
        assert_eq!(&header[108..116], b"0000000\0");
        assert_eq!(&header[116..124], b"0000000\0");
        assert_eq!(&header[136..148], b"00000000000\0");
        let size =
            usize::from_str_radix(std::str::from_utf8(&header[124..135]).unwrap(), 8).unwrap();
        offset += BLOCK + size.div_ceil(BLOCK) * BLOCK;
        count += 1;
    }
    assert_eq!(count, 8);
    assert_eq!(bytes.len() - offset, 2 * BLOCK);
}

#[test]
fn archive_limits_are_real() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    fs::write(root.join("a"), [0; 1024]).unwrap();
    fs::write(root.join("b"), [0; 1024]).unwrap();
    let cancel = CancellationToken::new();
    let mut bytes = Vec::new();
    assert!(
        archive(&root, &mut bytes, 1024, 10, &cancel)
            .unwrap_err()
            .to_string()
            .contains("byte limit")
    );
    assert!(bytes.len() <= 1024);
    assert!(
        archive(&root, io::sink(), MAX_BYTES, 1, &cancel)
            .unwrap_err()
            .to_string()
            .contains("entry limit")
    );
    cancel.cancel();
    assert!(archive(&root, io::sink(), MAX_BYTES, MAX_ENTRIES, &cancel).is_err());
}
