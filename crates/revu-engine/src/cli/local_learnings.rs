//! Read-through legacy learning projection for local repository identities.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use revu_core::{input::repo_identity::repo_key, types::Learning};

use crate::{
    cli::local_repo::{legacy_review_directories, local_review_root},
    input::git::{Git, GitOptions},
    memory::{MemoryProvider, learnings::LearningStore},
};

#[derive(Default)]
pub struct Projection {
    pub learnings: Vec<Learning>,
    routes: BTreeMap<String, (LearningStore, String)>,
}

impl Projection {
    pub fn load(
        primary: &dyn MemoryProvider,
        git: &Git,
        repo: &str,
        paths: (&Path, &Path),
        config_home: &Path,
        include_legacy: bool,
        diagnostic: &dyn Fn(&str),
    ) -> Self {
        let (root, current) = paths;
        let store = primary.learning_store();
        let loaded = store.load();
        for message in loaded.diagnostics {
            diagnostic(&format!("Learning ignored: {message}"));
        }
        let mut result = Self {
            learnings: loaded.learnings,
            ..Self::default()
        };
        if !include_legacy
            || !repo.starts_with("local/")
            || !local_review_root(git, current, GitOptions::default())
                .is_ok_and(|path| path == root)
        {
            return result;
        }
        let mut used: BTreeSet<_> = result
            .learnings
            .iter()
            .map(|item| item.id.clone())
            .collect();
        let mut seen = BTreeSet::from([store.path().to_owned()]);
        let mut ids = (0..=9999).rev().map(|n| format!("L-{n:04}"));
        for alias in std::iter::once(current.to_owned()).chain(legacy_review_directories(git, root))
        {
            if alias == root
                || !alias.is_dir()
                || !alias.canonicalize().is_ok_and(|path| path == alias)
            {
                continue;
            }
            let Ok(store) = LearningStore::for_repo(
                crate::memory::learning_context::LearningMode::User,
                &repo_key(&alias, None),
                &alias,
                config_home,
            ) else {
                continue;
            };
            if !seen.insert(store.path().to_owned()) {
                continue;
            }
            for mut item in store.load().learnings {
                let Some(id) = ids.find(|id| used.insert(id.clone())) else {
                    return result;
                };
                let original = std::mem::replace(&mut item.id, id.clone());
                result.routes.insert(id, (store.clone(), original));
                result.learnings.push(item);
            }
        }
        result
    }

    pub fn record_hits<'a>(
        &'a self,
        primary: &'a dyn MemoryProvider,
        ids: impl IntoIterator<Item = &'a str>,
        warn: &dyn Fn(&str),
    ) {
        let mut batches = BTreeMap::new();
        for id in ids {
            let (store, original) = self
                .routes
                .get(id)
                .map_or((primary.learning_store(), id), |(store, original)| {
                    (store, original.as_str())
                });
            let (_, ids) = batches
                .entry(store.path())
                .or_insert_with(|| (store, BTreeSet::new()));
            ids.insert(original);
        }
        for (store, ids) in batches.into_values() {
            if let Err(error) = store.record_hits(&ids.into_iter().collect::<Vec<_>>()) {
                warn(&format!("Learning hit update failed: {error}"));
            }
        }
    }
}
