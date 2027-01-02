//! Owned fixtures; available only to tests and explicit test-support consumers.

mod child;
pub use child::{ChildLimits, TEST_WATCHDOG, TestChild};

/// Install the checked-in launcher; only the generated body is opened for writing by tests.
pub fn shell_fixture(path: &Path, body: impl AsRef<[u8]>) -> io::Result<()> {
    let launcher = Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/shell-fixture-launcher.sh"
    ));
    match fs::read(path) {
        Ok(bytes) if bytes == fs::read(launcher)? => (),
        Ok(_) => return Err(io::Error::other("not a shell fixture launcher")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if matches!(
                path.file_name().and_then(|name| name.to_str()),
                Some("git" | "gh")
            ) {
                // A separate copy process avoids ETXTBSY from concurrent test forks.
                if !std::process::Command::new("/bin/cp")
                    .args([launcher, path])
                    .env_clear()
                    .status()?
                    .success()
                {
                    return Err(io::Error::other("could not copy shell fixture launcher"));
                }
            } else {
                std::os::unix::fs::symlink(launcher, path)?;
            }
        }
        Err(error) => return Err(error),
    }
    let mut data = path.as_os_str().to_owned();
    data.push(".body");
    fs::write(PathBuf::from(data), body)
}

/// Install a child-PATH Git shim that records calls and intercepts only the origin query.
pub fn origin_git_shim(bin: &Path, action: &str) -> io::Result<()> {
    fs::create_dir_all(bin)?;
    shell_fixture(
        &bin.join("git"),
        format!(
            "touch \"${{0%/*}}/git-called\"\n\
             if [ \"$7 $8 $9\" = 'config --get remote.origin.url' ]; then\n\
             {action}\n\
             fi\nexec /usr/bin/git \"$@\"\n"
        ),
    )
}

use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};
use tempfile::TempDir;

pub struct TestContext {
    root: TempDir,
    owned_root: PathBuf,
    pub home: PathBuf,
    pub xdg_config: PathBuf,
    pub xdg_data: PathBuf,
    pub state: PathBuf,
    pub repo: PathBuf,
}

impl TestContext {
    pub fn new() -> io::Result<Self> {
        Self::from_root(Self::builder().tempdir()?)
    }

    /// Credential fixtures need real, non-writable ancestors all the way to `/`.
    /// If TMPDIR is below a sticky directory (such as Linux /tmp), use a new
    /// owned temporary directory under the host home instead. Never inspect or
    /// modify the host credential store or change any ancestor permissions.
    pub fn new_private_ancestors() -> io::Result<Self> {
        use std::os::unix::fs::MetadataExt;

        let safe = |root: &TempDir| -> io::Result<bool> {
            let path = root.path().canonicalize()?;
            let uid = fs::metadata(&path)?.uid();
            for ancestor in path.ancestors() {
                let metadata = fs::metadata(ancestor)?;
                if !metadata.is_dir()
                    || metadata.mode() & 0o022 != 0
                    || ![0, uid].contains(&metadata.uid())
                {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        let builder = Self::builder();
        let root = builder.tempdir()?;
        if safe(&root)? {
            return Self::from_root(root);
        }
        root.close()?;
        let home = std::env::home_dir()
            .ok_or_else(|| io::Error::other("no host home for private test sandbox"))?;
        let root = builder.tempdir_in(home)?;
        if !safe(&root)? {
            return Err(io::Error::other(
                "no safe ancestors for private test sandbox; set TMPDIR to a suitable directory",
            ));
        }
        Self::from_root(root)
    }

    fn builder() -> tempfile::Builder<'static, 'static> {
        let mut builder = tempfile::Builder::new();
        builder
            .prefix("revu-test-")
            .permissions(fs::Permissions::from_mode(0o700));
        builder
    }

    fn from_root(root: TempDir) -> io::Result<Self> {
        let owned = root.path().canonicalize()?;
        let context = Self {
            root,
            home: owned.join("home"),
            xdg_config: owned.join("config"),
            xdg_data: owned.join("data"),
            state: owned.join("state.db"),
            repo: owned.join("repo"),
            owned_root: owned,
        };
        for dir in [
            &context.home,
            &context.xdg_config,
            &context.xdg_data,
            &context.repo,
        ] {
            fs::create_dir(dir)?;
        }
        Ok(context)
    }

    pub fn root(&self) -> &Path {
        // tempfile retains ownership of the original (possibly aliased) path.
        &self.owned_root
    }

    pub fn assert_owned(&self, path: &Path) -> io::Result<()> {
        let deny = || {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("test resource escaped owned sandbox: {}", path.display()),
            )
        };
        let relative = path.strip_prefix(self.root()).map_err(|_| deny())?;
        if relative.as_os_str().is_empty()
            || relative.components().any(|c| c == Component::ParentDir)
        {
            return Err(deny());
        }
        let mut cursor = self.root().to_path_buf();
        for component in relative.components() {
            cursor.push(component);
            match fs::symlink_metadata(&cursor) {
                Ok(_) => {
                    cursor = cursor.canonicalize()?;
                    if !cursor.starts_with(self.root()) {
                        return Err(deny());
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub fn close(self) -> io::Result<()> {
        self.root.close()
    }
}
