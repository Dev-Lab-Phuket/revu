//! Disposable worker. Repository content never leaves memory or becomes executable input.

mod containment;
mod materialize;

use revu_hosted_protocol::{
    CONTAINMENT_REFUSED_EXIT, ControllerMessage, MAX_INPUT_FRAME, MAX_JOB_SECONDS,
    MAX_OUTPUT_FRAME, VERSION, WorkerMessage, read_frame, write_frame,
};
use std::{
    io::{self, Read, Write},
    process::ExitCode,
    time::Duration,
};

fn main() -> ExitCode {
    // Also expires a running container if the controller and its Docker CLI disappear.
    if std::thread::Builder::new()
        .spawn(|| {
            std::thread::sleep(Duration::from_secs(MAX_JOB_SECONDS));
            std::process::exit(1);
        })
        .is_err()
        || containment::verify().is_err()
    {
        return ExitCode::from(CONTAINMENT_REFUSED_EXIT);
    }
    if exchange(io::stdin().lock(), io::stdout().lock()).is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn exchange(mut input: impl Read, mut output: impl Write) -> io::Result<()> {
    write_frame(
        &mut output,
        &WorkerMessage::Ready { version: VERSION },
        MAX_OUTPUT_FRAME,
    )?;
    let ControllerMessage::Materialize {
        version,
        input: source,
    } = read_frame(&mut input, MAX_INPUT_FRAME)?;
    if version != VERSION || !source.run.is_valid() || input.read(&mut [0])? != 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let run = source.run.clone();
    let message = match materialize::materialize(source) {
        Ok(evidence) => WorkerMessage::Evidence { version, evidence },
        Err(code) => WorkerMessage::Failed { version, run, code },
    };
    write_frame(output, &message, MAX_OUTPUT_FRAME)
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_hosted_protocol::{SourceInput, encode_frame};

    #[test]
    fn exchange_refuses_trailing_frame_bytes_without_returning_a_terminal_message() {
        let message = ControllerMessage::Materialize {
            version: VERSION,
            input: SourceInput {
                run: materialize::tests::run(),
                merge_base: "a".repeat(40),
                files: vec![],
            },
        };
        let mut frame = encode_frame(&message, MAX_INPUT_FRAME).unwrap();
        let mut output = vec![];
        exchange(&frame[..], &mut output).unwrap();
        let mut remainder = &output[..];
        assert!(matches!(
            read_frame(&mut remainder, MAX_OUTPUT_FRAME).unwrap(),
            WorkerMessage::Ready { version: VERSION }
        ));
        assert!(matches!(
            read_frame(&mut remainder, MAX_OUTPUT_FRAME).unwrap(),
            WorkerMessage::Failed { .. }
        ));
        assert!(remainder.is_empty());
        frame.push(0);
        output.clear();
        assert!(exchange(&frame[..], &mut output).is_err());
        let mut remainder = &output[..];
        assert!(matches!(
            read_frame(&mut remainder, MAX_OUTPUT_FRAME).unwrap(),
            WorkerMessage::Ready { .. }
        ));
        assert!(remainder.is_empty());
    }
}
