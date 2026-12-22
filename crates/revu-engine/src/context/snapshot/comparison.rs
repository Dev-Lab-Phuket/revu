//! Bind the public comparison to independently verified private Git endpoints.

use super::{
    Budget, Git, ReviewInput, ReviewMode, SNAPSHOT_MAX_BLOB_BYTES, SNAPSHOT_MAX_OUTPUT_BYTES, fs,
    is_git_object_id, missing,
};
use std::path::Path;

pub(super) struct Comparison {
    pub(super) repo_key: String,
    pub(super) mode: ReviewMode,
    base: String,
    head: String,
    pub(super) tree: String,
    empty_base: bool,
}

pub(super) struct PrivateEndpoints {
    pub(super) base: String,
    pub(super) head: String,
}

impl Comparison {
    pub(super) fn resolve(
        git: &Git,
        budget: &mut Budget<'_>,
        input: &ReviewInput,
        repo: &Path,
        source: &Path,
        reviewed_tree: Option<&str>,
    ) -> Result<Self, &'static str> {
        let common_dir = |budget: &mut Budget<'_>, cwd| {
            let common = budget.git(
                git,
                cwd,
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
                None,
            )?;
            super::absolute_canonical(Path::new(common.trim_end_matches('\n')))
        };
        let common = common_dir(budget, repo)?;
        if common_dir(budget, source)? != common {
            return Err("snapshot source repository mismatch");
        }
        if !missing(&common.join("objects/info/alternates")) {
            return Err("snapshot object alternates rejected");
        }
        let tree = match reviewed_tree {
            Some(tree) if is_git_object_id(tree) => tree.to_owned(),
            Some(_) => return Err("snapshot tree unavailable"),
            None => object(git, budget, source, &["rev-parse", "HEAD^{tree}"], None)?,
        };
        let empty_base = if input.mode == ReviewMode::Branch {
            // Historical root input records the empty tree, not a synthetic base.
            let empty = object(
                git,
                budget,
                source,
                &["hash-object", "-t", "tree", "--stdin"],
                Some(b""),
            )?;
            if input.base_sha == empty {
                expect(
                    git,
                    budget,
                    source,
                    &["rev-list", "--parents", "-n", "1", &input.head_sha],
                    &input.head_sha,
                    "snapshot root comparison mismatch",
                )?;
                true
            } else {
                false
            }
        } else {
            false
        };
        if input.mode == ReviewMode::Staged && input.base_sha != input.head_sha {
            return Err("snapshot patch base mismatch");
        }
        let comparison = Self {
            repo_key: input.repo.clone(),
            mode: input.mode,
            base: input.base_sha.clone(),
            head: input.head_sha.clone(),
            tree,
            empty_base,
        };
        comparison.verify_source(git, budget, source)?;
        Ok(comparison)
    }

    pub(super) fn matches(&self, input: &ReviewInput, repository: &Path) -> bool {
        self.mode == input.mode
            && self.head == input.head_sha
            && self.base == input.base_sha
            && if self.mode == ReviewMode::Pr {
                fs::canonicalize(&input.repo).is_ok_and(|path| path == repository)
            } else {
                self.repo_key == input.repo
            }
    }

    pub(super) fn verify_source(
        &self,
        git: &Git,
        budget: &mut Budget<'_>,
        source: &Path,
    ) -> Result<(), &'static str> {
        let reason = "snapshot source worktree/head/tree mismatch";
        expect(
            git,
            budget,
            source,
            &["rev-parse", "HEAD"],
            &self.head,
            reason,
        )?;
        if self.mode == ReviewMode::Staged {
            // Read only: write-tree could update the source index/object database.
            expect(
                git,
                budget,
                source,
                &[
                    "diff-index",
                    "--cached",
                    "--raw",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--ignore-submodules=none",
                    &self.tree,
                    "--",
                ],
                "",
                reason,
            )
        } else {
            expect(
                git,
                budget,
                source,
                &["rev-parse", "HEAD^{tree}"],
                &self.tree,
                reason,
            )
        }
    }

    pub(super) fn private_endpoints(
        &self,
        git: &Git,
        budget: &mut Budget<'_>,
        source: &Path,
        graph: &Path,
    ) -> Result<PrivateEndpoints, &'static str> {
        let head = if self.mode == ReviewMode::Staged {
            if !tree_objects_present(git, budget, graph, &self.tree)? {
                // Local clone normally copies even unreachable common objects. If
                // the captured tree is absent, transfer just its delta from the
                // pinned HEAD tree, without creating refs or objects in source.
                let head_tree = object(
                    git,
                    budget,
                    graph,
                    &["rev-parse", "--verify", &format!("{}^{{tree}}", self.head)],
                    None,
                )?;
                transfer_tree(git, budget, source, graph, &self.tree, &head_tree)?;
            }
            private_commit(git, budget, graph, &self.tree, &self.head)?
        } else {
            self.head.clone()
        };
        if self.empty_base {
            let empty = object(
                git,
                budget,
                graph,
                &["hash-object", "-t", "tree", "-w", "--stdin"],
                Some(b""),
            )?;
            if empty != self.base {
                return Err("snapshot empty tree mismatch");
            }
        }
        let endpoints = PrivateEndpoints {
            base: self.base.clone(),
            head,
        };
        self.verify_endpoints(git, budget, graph, &endpoints)?;
        Ok(endpoints)
    }

    pub(super) fn verify_endpoints(
        &self,
        git: &Git,
        budget: &mut Budget<'_>,
        graph: &Path,
        endpoints: &PrivateEndpoints,
    ) -> Result<(), &'static str> {
        let base_type = if self.empty_base { "tree" } else { "commit" };
        expect(
            git,
            budget,
            graph,
            &[
                "rev-parse",
                "--verify",
                &format!("{}^{{{base_type}}}", endpoints.base),
            ],
            &endpoints.base,
            "snapshot private base unavailable",
        )?;
        expect(
            git,
            budget,
            graph,
            &[
                "rev-parse",
                "--verify",
                &format!("{}^{{tree}}", endpoints.head),
            ],
            &self.tree,
            "snapshot private head tree mismatch",
        )?;
        if self.mode == ReviewMode::Staged {
            expect(
                git,
                budget,
                graph,
                &["rev-parse", "--verify", &format!("{}^1", endpoints.head)],
                &self.head,
                "snapshot private head parent mismatch",
            )?;
        }
        Ok(())
    }
}

fn tree_objects_present(
    git: &Git,
    budget: &Budget<'_>,
    graph: &Path,
    tree: &str,
) -> Result<bool, &'static str> {
    // The exit status reports a missing object, including the tree itself,
    // without listing every object that is present.
    let complete = budget
        .git_bytes(
            git,
            graph,
            &["rev-list", "--objects", "--quiet", tree],
            None,
            SNAPSHOT_MAX_OUTPUT_BYTES,
        )
        .is_ok();
    budget.check()?;
    Ok(complete)
}

fn transfer_tree(
    git: &Git,
    budget: &mut Budget<'_>,
    source: &Path,
    graph: &Path,
    tree: &str,
    base_tree: &str,
) -> Result<(), &'static str> {
    // The leaf/blob preflight bounds uncompressed content; allow pack and tree
    // overhead separately without increasing the diagnostic output allowance.
    let revisions = format!("{tree}\n^{base_tree}\n");
    let pack = budget.git_bytes(
        git,
        source,
        &[
            "pack-objects",
            "--stdout",
            "--revs",
            "--no-reuse-delta",
            "--window=0",
            "--threads=1",
        ],
        Some(revisions.as_bytes()),
        SNAPSHOT_MAX_BLOB_BYTES + SNAPSHOT_MAX_OUTPUT_BYTES,
    )?;
    budget.git(git, graph, &["unpack-objects", "-q"], Some(&pack))?;
    Ok(())
}

fn private_commit(
    git: &Git,
    budget: &mut Budget<'_>,
    graph: &Path,
    tree: &str,
    parent: &str,
) -> Result<String, &'static str> {
    const AUTHOR: &str = "Revu Snapshot <snapshot@revu.invalid> 946684800 +0000";
    let bytes = format!(
        "tree {tree}\nparent {parent}\nauthor {AUTHOR}\ncommitter {AUTHOR}\n\nRevu captured review tree\n"
    );
    object(
        git,
        budget,
        graph,
        &["hash-object", "-t", "commit", "-w", "--stdin"],
        Some(bytes.as_bytes()),
    )
}

fn object(
    git: &Git,
    budget: &mut Budget<'_>,
    cwd: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
) -> Result<String, &'static str> {
    let value = budget.git(git, cwd, args, stdin)?;
    let oid = value.trim();
    is_git_object_id(oid)
        .then(|| oid.to_owned())
        .ok_or("snapshot object identity unavailable")
}

fn expect(
    git: &Git,
    budget: &mut Budget<'_>,
    cwd: &Path,
    args: &[&str],
    expected: &str,
    reason: &'static str,
) -> Result<(), &'static str> {
    if budget
        .git(git, cwd, args, None)
        .is_ok_and(|value| value.trim() == expected)
    {
        Ok(())
    } else {
        // A cancelled or expired check says nothing about the comparison.
        budget.check()?;
        Err(reason)
    }
}
