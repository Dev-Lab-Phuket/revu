//! Adapter for the existing gh/GitHub App write fence. It runs after provider
//! authentication and immediately before transport dispatch.

use super::{GhError, Operation};

pub fn command_write_fence<'a>(
    owns: &'a (dyn Fn() -> bool + Sync),
) -> impl Fn() -> Operation<'a, ()> + Copy + Sync + 'a {
    move || {
        Box::pin(async {
            if !owns() {
                return Err(GhError::Failed(
                    "Command write ownership lost before transport dispatch",
                ));
            }
            Ok(())
        })
    }
}
