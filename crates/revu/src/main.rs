mod cli;

fn main() -> std::process::ExitCode {
    // Keep the full shipped data set in the standalone binary, including
    // companion notices and the prompt for the separately ported docs lane.
    std::hint::black_box([
        include_bytes!("../../../prompts/README.md").as_slice(),
        revu_engine::stages::prompts::DOCS_CONTRACT.as_bytes(),
        include_bytes!("../../../themes/NOTICE.md").as_slice(),
    ]);
    cli::run()
}
