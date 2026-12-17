//! Signed webhook intake and explicitly selected service modes.

mod acknowledgement;
mod execution;
mod intake;
mod lifecycle;
mod retirement;
mod server;
mod service;
mod types;
mod verify;
mod worker;

pub use lifecycle::{HEARTBEAT, RetryCoordinates, RetryResult, SERVICE_LEASE, retry_delivery};
pub use retirement::retire_unconfigured;
pub use server::{WebhookHandler, WebhookOptions};
pub use service::serve_listener;
pub use worker::{WorkerPolicy, run_command_worker, run_worker};

pub fn new_service_owner() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub use types::{RepositoryIdentity, WebhookMode, WebhookRequest, WebhookResponse};
pub use verify::{WebhookSecret, WebhookSecretError, load_webhook_secret, verify_signature};
