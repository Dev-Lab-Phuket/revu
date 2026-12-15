mod golden_harness;

#[test]
fn auth_offline() {
    golden_harness::run_group("auth_offline").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn cli_surface() {
    golden_harness::run_group("cli_surface").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn direct_identity_cli_dispatch() {
    golden_harness::run_group("direct_identity").unwrap_or_else(|e| panic!("{e:#}"));
}
