use super::*;

#[test]
fn exact_container_arguments() {
    let actual = create_args(
        "name",
        "sha256:id",
        1,
        "marker",
        &["tool".into(), "a; b".into()],
    );
    assert_eq!(
        actual,
        [
            "container",
            "create",
            "--pull=never",
            "--name",
            "name",
            "--label",
            "io.revu.sandbox=1",
            "--network=none",
            "--ipc=private",
            "--cgroupns=private",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges=true",
            "--read-only",
            "--user=65532:65532",
            "--memory=4g",
            "--memory-swap=4g",
            "--cpus",
            "1",
            "--pids-limit=512",
            "--shm-size=64m",
            "--ulimit",
            "nofile=4096:4096",
            "--ulimit",
            "core=0:0",
            "--log-driver=none",
            "--no-healthcheck",
            "--init",
            "--interactive",
            "--workdir=/",
            "--tmpfs",
            "/app:rw,exec,nosuid,nodev,size=2147483648,nr_inodes=131072,uid=65532,gid=65532,mode=0755",
            "--tmpfs",
            "/tmp:rw,exec,nosuid,nodev,size=536870912,nr_inodes=65536,uid=65532,gid=65532,mode=0700",
            "--entrypoint=/bin/sh",
            "--env",
            "HOME=/tmp/home",
            "--env",
            "TMPDIR=/tmp",
            "--env",
            "LANG=C.UTF-8",
            "--env",
            "LC_ALL=C.UTF-8",
            "--env",
            "HTTP_PROXY=",
            "--env",
            "HTTPS_PROXY=",
            "--env",
            "FTP_PROXY=",
            "--env",
            "ALL_PROXY=",
            "--env",
            "NO_PROXY=",
            "--env",
            "http_proxy=",
            "--env",
            "https_proxy=",
            "--env",
            "ftp_proxy=",
            "--env",
            "all_proxy=",
            "--env",
            "no_proxy=",
            "sha256:id",
            "-c",
            SETUP,
            "revu-sandbox",
            "marker",
            "tool",
            "a; b",
        ]
    );
}

#[test]
fn rejects_each_unsupported_limit() {
    let fields = [
        "linux",
        "true",
        "true",
        "true",
        "true",
        "true",
        "8",
        "[\"name=seccomp,profile=builtin\"]",
    ];
    assert_eq!(readiness(&fields.join(" ")).unwrap(), 2);
    for index in 0..fields.len() {
        let mut bad = fields;
        bad[index] = "false";
        assert!(readiness(&bad.join(" ")).is_err(), "field {index}");
    }
    let mut one = fields;
    one[6] = "1";
    assert_eq!(readiness(&one.join(" ")).unwrap(), 1);
}
