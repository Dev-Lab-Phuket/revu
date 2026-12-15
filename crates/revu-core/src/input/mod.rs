//! Shared review input wire contracts.
pub mod declarations;
pub mod repo_contracts;
pub mod repo_identity;
pub use crate::types::snapshot_patch;
pub use crate::types::{
    DiffHunk, RecordedInputEntry, RecordedInputSnapshot, ReviewInput, ReviewMode,
};
