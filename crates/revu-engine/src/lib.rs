//! Review engine and persistent state.

pub mod bench {
    pub mod golden {}
    pub mod record {}
    pub mod snapshot {}
}
pub mod cli;
pub mod context;
pub mod diff;
pub mod feedback;
pub mod github_app;
pub mod input;
pub mod memory;
pub mod output;
pub mod providers;
pub mod rules;
pub mod runner;
pub mod stages;
pub mod state;
pub mod tools;
pub mod vcs;
