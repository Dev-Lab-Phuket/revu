use super::{super::contracts::*, PROTOCOL, UNAVAILABLE};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

async fn read(
    reader: &mut (impl AsyncRead + Unpin),
    empty: HostedError,
) -> HostedResult<WorkerMessage> {
    let mut header = [0; 4];
    if reader.read(&mut header[..1]).await.map_err(|_| PROTOCOL)? == 0 {
        return Err(empty);
    }
    reader
        .read_exact(&mut header[1..])
        .await
        .map_err(|_| PROTOCOL)?;
    let length = u32::from_be_bytes(header) as usize;
    if !(1..=MAX_OUTPUT_FRAME).contains(&length) {
        return Err(PROTOCOL);
    }
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes).await.map_err(|_| PROTOCOL)?;
    decode_frame(&bytes, MAX_OUTPUT_FRAME).map_err(|_| PROTOCOL)
}

pub(super) async fn ready(reader: &mut (impl AsyncRead + Unpin)) -> HostedResult<()> {
    if matches!(
        read(reader, UNAVAILABLE).await?,
        WorkerMessage::Ready { version: VERSION }
    ) {
        Ok(())
    } else {
        Err(PROTOCOL)
    }
}

pub(super) async fn exchange(
    mut writer: impl AsyncWrite + Unpin,
    reader: &mut (impl AsyncRead + Unpin),
    input: SourceInput,
) -> HostedResult<WorkerEvidence> {
    let run = input.run.clone();
    let bytes = encode_frame(
        &ControllerMessage::Materialize {
            version: VERSION,
            input,
        },
        MAX_INPUT_FRAME,
    )
    .map_err(|_| PROTOCOL)?;
    writer.write_all(&bytes).await.map_err(|_| PROTOCOL)?;
    writer.shutdown().await.map_err(|_| PROTOCOL)?;
    drop(writer);
    drop(bytes);
    // Judge the reply first: a worker that sent an invalid one is not owed the
    // rest of the job deadline to close its stream.
    let outcome = match read(reader, PROTOCOL).await? {
        WorkerMessage::Evidence {
            version: VERSION,
            evidence,
        } if evidence.run == run && (1..=MAX_DIFF_BYTES).contains(&evidence.diff.len()) => {
            Ok(evidence)
        }
        WorkerMessage::Failed {
            version: VERSION,
            run: actual,
            code,
        } if actual == run => Err(HostedError(match code {
            WorkerFailure::InvalidSource => "hosted worker refused inconsistent source",
            WorkerFailure::UnsupportedSource => "hosted worker refused unsupported source",
            WorkerFailure::LimitExceeded => "hosted worker source limit exceeded",
        })),
        _ => return Err(PROTOCOL),
    };
    if reader.read(&mut [0]).await.map_err(|_| PROTOCOL)? != 0 {
        return Err(PROTOCOL);
    }
    outcome
}
