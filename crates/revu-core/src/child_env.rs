use std::collections::BTreeMap;
use std::ffi::OsString;

pub type ChildEnv = BTreeMap<OsString, OsString>;

pub fn sanitized_child_env(env: &ChildEnv) -> ChildEnv {
    env.iter()
        .filter(|(key, _)| *key != "CONTEXT7_API_KEY")
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

pub fn sanitized_git_env(env: &ChildEnv) -> ChildEnv {
    let mut env = sanitized_child_env(env);
    env.retain(|key, _| !key.as_encoded_bytes().starts_with(b"GIT_"));
    env
}
