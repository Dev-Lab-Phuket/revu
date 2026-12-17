//! Owned fixtures; available only to tests and explicit test-support consumers.

mod child;
pub use child::{ChildLimits, TEST_WATCHDOG, TestChild};

use std::fs;
use std::io;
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
        let root = tempfile::Builder::new().prefix("revu-test-").tempdir()?;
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
