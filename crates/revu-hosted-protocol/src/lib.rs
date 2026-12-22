//! Bounded wire contract shared by the controller and its isolated worker.

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::io::{self, Read, Write};

pub const VERSION: u16 = 1;
pub const MAX_FILES: usize = 100;
pub const MAX_SOURCE_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_DIFF_BYTES: usize = 512 * 1024;
pub const MAX_INPUT_FRAME: usize = 64 * 1024 * 1024;
pub const MAX_OUTPUT_FRAME: usize = 2 * 1024 * 1024;
pub const MAX_JOB_SECONDS: u64 = 15 * 60;
/// Worker exit status when runtime containment could not be verified. No frame
/// is written, so the status alone tells a refusal from a broken protocol.
pub const CONTAINMENT_REFUSED_EXIT: u8 = 78;
pub const MAX_GITHUB_ID: u64 = (1 << 53) - 1;

pub fn valid_id(id: u64) -> bool {
    (1..=MAX_GITHUB_ID).contains(&id)
}

pub fn valid_sha(sha: &str) -> bool {
    sha.len() == 40
        && sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && sha.bytes().any(|b| b != b'0')
}

pub fn valid_source_path(path: &str) -> bool {
    path.len() <= 512
        && path.split('/').all(|part| {
            (1..=255).contains(&part.len())
                && !matches!(part, "." | "..")
                && !part.eq_ignore_ascii_case(".git")
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunIdentity {
    pub run_id: String,
    pub installation_id: u64,
    pub repository_id: u64,
    pub pr: u64,
    pub base: String,
    pub head: String,
}

impl RunIdentity {
    pub fn is_valid(&self) -> bool {
        self.run_id.len() == 36
            && self.run_id.bytes().enumerate().all(|(i, b)| match i {
                8 | 13 | 18 | 23 => b == b'-',
                14 => b == b'4',
                19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
                _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
            })
            && [self.installation_id, self.repository_id, self.pr]
                .into_iter()
                .all(valid_id)
            && valid_sha(&self.base)
            && valid_sha(&self.head)
            && self.base != self.head
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Blob {
    pub sha: String,
    pub content_base64: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceFile {
    pub path: String,
    pub kind: ChangeKind,
    pub before: Option<Blob>,
    pub after: Option<Blob>,
    pub patch: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceInput {
    pub run: RunIdentity,
    pub merge_base: String,
    pub files: Vec<SourceFile>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerEvidence {
    pub run: RunIdentity,
    pub diff: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "message", rename_all = "snake_case", deny_unknown_fields)]
pub enum ControllerMessage {
    Materialize { version: u16, input: SourceInput },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "message", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkerMessage {
    Ready {
        version: u16,
    },
    Evidence {
        version: u16,
        evidence: WorkerEvidence,
    },
    Failed {
        version: u16,
        run: RunIdentity,
        code: WorkerFailure,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerFailure {
    InvalidSource,
    UnsupportedSource,
    LimitExceeded,
}

/// Check the advertised length before allocating a body. The caller sets the
/// direction-specific cap and enforces stream ordering and terminal EOF.
pub fn read_frame<T: DeserializeOwned>(mut reader: impl Read, cap: usize) -> io::Result<T> {
    let mut length = [0; 4];
    reader.read_exact(&mut length)?;
    let n = u32::from_be_bytes(length) as usize;
    if n == 0 || n > cap {
        return Err(invalid_frame());
    }
    let mut body = vec![0; n];
    reader.read_exact(&mut body)?;
    decode_frame(&body, cap)
}

pub fn decode_frame<T: DeserializeOwned>(body: &[u8], cap: usize) -> io::Result<T> {
    if body.is_empty() || body.len() > cap {
        return Err(invalid_frame());
    }
    serde_json::from_slice(body).map_err(|_| invalid_frame())
}

pub fn encode_frame<T: Serialize>(message: &T, cap: usize) -> io::Result<Vec<u8>> {
    struct Bounded {
        frame: Vec<u8>,
        cap: usize,
    }
    impl Write for Bounded {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if buf.len() > self.cap - (self.frame.len() - 4) {
                return Err(invalid_frame());
            }
            self.frame.extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut writer = Bounded {
        frame: vec![0; 4],
        cap: cap.min(u32::MAX as usize),
    };
    serde_json::to_writer(&mut writer, message).map_err(|_| invalid_frame())?;
    let n = (writer.frame.len() - 4) as u32;
    writer.frame[..4].copy_from_slice(&n.to_be_bytes());
    Ok(writer.frame)
}

pub fn write_frame<T: Serialize>(
    mut writer: impl Write,
    message: &T,
    cap: usize,
) -> io::Result<()> {
    writer.write_all(&encode_frame(message, cap)?)?;
    writer.flush()
}

fn invalid_frame() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid hosted worker frame")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_unambiguous_in_unquoted_diff_headers() {
        assert!(valid_source_path("src/generated-test.rs"));
        for path in [
            "",
            "/root",
            "x//y",
            "../x",
            "x/.Git/config",
            "x\\y",
            "a b",
            "./src",
        ] {
            assert!(!valid_source_path(path), "accepted {path:?}");
        }
    }

    #[test]
    fn bounded_frames_round_trip_and_refuse_truncation() {
        let frame =
            encode_frame(&WorkerMessage::Ready { version: VERSION }, MAX_OUTPUT_FRAME).unwrap();
        assert!(matches!(
            read_frame(&frame[..], MAX_OUTPUT_FRAME).unwrap(),
            WorkerMessage::Ready { version: VERSION }
        ));
        assert!(encode_frame(&WorkerMessage::Ready { version: VERSION }, 1).is_err());
        assert!(read_frame::<WorkerMessage>(&frame[..frame.len() - 1], MAX_OUTPUT_FRAME).is_err());
        assert_eq!(
            read_frame::<WorkerMessage>(&u32::MAX.to_be_bytes()[..], MAX_OUTPUT_FRAME)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert!(
            decode_frame::<WorkerMessage>(
                br#"{"message":"ready","version":1,"extra":true}"#,
                MAX_OUTPUT_FRAME
            )
            .is_err()
        );
    }
}
