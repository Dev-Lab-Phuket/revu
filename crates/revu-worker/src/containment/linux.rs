use std::{fs, io, path::Path};

const USER: &str = "65532";
const MEMORY: u64 = 1 << 30;

pub(super) fn verify() -> io::Result<()> {
    let status = fs::read_to_string("/proc/self/status")?;
    let field = |key: &str| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(key))
            .map(str::trim)
    };
    for key in ["Uid:", "Gid:"] {
        require(field(key).is_some_and(|v| v.split_whitespace().eq([USER; 4])))?;
    }
    require(field("Groups:").is_some_and(|v| v.split_whitespace().all(|gid| gid == USER)))?;
    for key in ["CapInh:", "CapPrm:", "CapEff:", "CapBnd:", "CapAmb:"] {
        require(field(key) == Some("0000000000000000"))?;
    }
    require(field("NoNewPrivs:") == Some("1") && field("Seccomp:") == Some("2"))?;
    require(std::process::id() == 1)?;
    let limits = fs::read_to_string("/proc/self/limits")?;
    for (key, cap) in [
        ("Max open files", "64"),
        ("Max core file size", "0"),
        ("Max file size", "0"),
        ("Max msgqueue size", "0"),
    ] {
        require(
            limits
                .lines()
                .find_map(|line| line.strip_prefix(key))
                .is_some_and(|line| line.split_whitespace().take(2).eq([cap, cap])),
        )?;
    }
    for (key, value) in std::env::vars_os() {
        require(match key.to_str() {
            Some("PATH") => value == "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            Some("HOME") => value == "/",
            Some("HOSTNAME") => value.to_str().is_some_and(|v| {
                v.len() == 12
                    && v.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            }),
            _ => false,
        })?;
    }
    let interfaces = fs::read_to_string("/proc/net/dev")?;
    require(
        interfaces
            .lines()
            .skip(2)
            .map(|line| line.split_once(':').map(|(name, _)| name.trim()))
            .eq([Some("lo")]),
    )?;
    require(fs::read_to_string("/proc/net/route")?.lines().count() == 1)?;
    // Host sockets and device mounts are not part of this image profile.
    for path in [
        "/run/docker.sock",
        "/var/run/docker.sock",
        "/dev/kvm",
        "/dev/fuse",
    ] {
        require(fs::symlink_metadata(path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound))?;
    }
    mounts(&fs::read_to_string("/proc/self/mountinfo")?)?;
    require(fs::read_to_string("/proc/self/cgroup")?.trim() == "0::/")?;
    let quota = fs::read_to_string("/sys/fs/cgroup/cpu.max")?;
    let mut cpu = quota.split_whitespace();
    let quota = cpu.next().and_then(|n| n.parse::<u64>().ok());
    let period = cpu.next().and_then(|n| n.parse::<u64>().ok());
    require(
        matches!((quota, period), (Some(q), Some(p)) if q > 0 && p > 0 && q <= p.saturating_mul(2))
            && cpu.next().is_none(),
    )?;
    require((1..=MEMORY).contains(&limit("memory.max")?) && limit("memory.swap.max")? == 0)?;
    require((1..=64).contains(&limit("pids.max")?))?;

    let mut args = std::env::args_os().skip(1);
    if let Some(option) = args.next() {
        require(option == "--qualification-marker")?;
        let marker = args.next().ok_or(io::ErrorKind::InvalidInput)?;
        let path = Path::new(&marker);
        require(args.next().is_none() && path.is_absolute())?;
        require(fs::symlink_metadata(path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound))?;
    }
    Ok(())
}

fn limit(name: &str) -> io::Result<u64> {
    fs::read_to_string(Path::new("/sys/fs/cgroup").join(name))?
        .trim()
        .parse()
        .map_err(|_| io::ErrorKind::InvalidData.into())
}

fn mounts(info: &str) -> io::Result<()> {
    let mut root = false;
    let mut dev = false;
    let mut shm = false;
    let mut cgroup = false;
    for entry in info.lines() {
        let (mount, superblock) = entry.split_once(" - ").ok_or(io::ErrorKind::InvalidData)?;
        let mut mount = mount.split_whitespace();
        let path = mount.nth(4).ok_or(io::ErrorKind::InvalidData)?;
        let opts = mount.next().ok_or(io::ErrorKind::InvalidData)?;
        let mut superblock = superblock.split_whitespace();
        let kind = superblock.next().ok_or(io::ErrorKind::InvalidData)?;
        let source = superblock.next().ok_or(io::ErrorKind::InvalidData)?;
        let superopts = superblock.next().ok_or(io::ErrorKind::InvalidData)?;
        let ro = opts.split(',').any(|v| v == "ro");
        match path {
            "/" => {
                require(!root && ro)?;
                root = true;
            }
            "/dev" => {
                require(!dev && kind == "tmpfs" && bounded_tmpfs(superopts))?;
                dev = true;
            }
            "/dev/shm" => {
                require(!shm && kind == "tmpfs" && bounded_tmpfs(superopts))?;
                shm = true;
            }
            "/sys/fs/cgroup" => {
                require(!cgroup && ro && kind == "cgroup2")?;
                cgroup = true;
            }
            "/proc" => require(kind == "proc")?,
            "/dev/pts" => require(kind == "devpts")?,
            "/dev/mqueue" => require(kind == "mqueue")?,
            "/sys" => require(kind == "sysfs" && ro)?,
            // Daemon-generated container identity files and runtime-owned masks.
            "/etc/hostname" | "/etc/hosts" | "/etc/resolv.conf" => require(ro)?,
            "/proc/bus" | "/proc/fs" | "/proc/irq" | "/proc/sys" | "/proc/sysrq-trigger" => {
                require(kind == "proc" && ro)?
            }
            "/proc/acpi"
            | "/proc/asound"
            | "/proc/scsi"
            | "/sys/firmware"
            | "/sys/devices/virtual/powercap" => require(kind == "tmpfs" && ro)?,
            "/proc/interrupts"
            | "/proc/kcore"
            | "/proc/keys"
            | "/proc/latency_stats"
            | "/proc/sched_debug"
            | "/proc/timer_list"
            | "/proc/timer_stats" => require(kind == "tmpfs" && source == "tmpfs")?,
            path if thermal_throttle(path) => require(kind == "tmpfs" && ro)?,
            _ => return Err(io::ErrorKind::PermissionDenied.into()),
        }
    }
    require(root && dev && shm && cgroup)
}

fn thermal_throttle(path: &str) -> bool {
    path.strip_prefix("/sys/devices/system/cpu/cpu")
        .and_then(|rest| rest.strip_suffix("/thermal_throttle"))
        .is_some_and(|cpu| !cpu.is_empty() && cpu.bytes().all(|b| b.is_ascii_digit()))
}

fn bounded_tmpfs(opts: &str) -> bool {
    // Linux mountinfo emits the size in KiB. At most two such writable tmpfs mounts.
    opts.split(',')
        .find_map(|v| {
            v.strip_prefix("size=")?
                .strip_suffix('k')?
                .parse::<u64>()
                .ok()
        })
        .is_some_and(|ki_b| (1..=64 * 1024).contains(&ki_b))
}

fn require(check: bool) -> io::Result<()> {
    if check {
        Ok(())
    } else {
        Err(io::ErrorKind::PermissionDenied.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mount_verifier_refuses_writable_root_unknown_mounts_and_unbounded_shm() {
        let good = "1 0 0:1 / / ro - overlay overlay rw\n2 1 0:2 / /dev rw - tmpfs tmpfs rw,size=65536k\n3 2 0:3 / /dev/shm rw - tmpfs shm rw,size=16384k\n4 1 0:4 / /sys/fs/cgroup ro - cgroup2 cgroup rw";
        assert!(mounts(good).is_ok());
        assert!(mounts(&good.replace("/ / ro", "/ / rw")).is_err());
        assert!(mounts(&good.replace("size=16384k", "size=65537k")).is_err());
        assert!(
            mounts(&format!(
                "{good}\n5 1 0:5 / /var/run/docker.sock ro - ext4 /dev/sda rw"
            ))
            .is_err()
        );
    }
}
