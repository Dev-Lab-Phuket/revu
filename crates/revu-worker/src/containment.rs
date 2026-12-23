//! Check effective Linux controls before emitting Ready. Inspect metadata alone is not proof.

use std::io;

#[cfg(target_os = "linux")]
mod linux;

pub fn verify() -> io::Result<()> {
    #[cfg(target_os = "linux")]
    return linux::verify();
    #[cfg(not(target_os = "linux"))]
    Err(io::ErrorKind::Unsupported.into())
}
