mod golden_harness;

#[test]
fn golden() {
    golden_harness::run().unwrap_or_else(|e| panic!("{e:#}"));
}

// The base milestone's acceptance name; both entry points use the same inventory.
#[test]
fn cli_surface() {
    golden_harness::run_group("cli_surface").unwrap_or_else(|e| panic!("{e:#}"));
}
