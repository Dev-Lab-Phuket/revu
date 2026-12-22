//! Reject unknown or contradictory Docker configuration before attaching stdin.

use super::{HostedResult, OWNER_LABEL, PLATFORM_USER, Path, UNAVAILABLE, Value, WORKER};
use serde_json::json;

const MIB: u64 = 1024 * 1024;
pub(super) const PATH_ENV: &str =
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const LABEL: &str = "io.revu.hosted.worker";

pub(super) fn daemon(value: &Value) -> HostedResult<()> {
    require(value["OSType"] == "linux" && value["CgroupVersion"] == "2")?;
    for field in [
        "MemoryLimit",
        "SwapLimit",
        "PidsLimit",
        "CpuCfsPeriod",
        "CpuCfsQuota",
    ] {
        require(value[field] == true)?;
    }
    let security = value["SecurityOptions"].as_array().ok_or(UNAVAILABLE)?;
    require(
        security
            .iter()
            .any(|option| option == "name=seccomp,profile=builtin"),
    )?;
    require(value["DefaultRuntime"] == "runc")
}

pub(super) fn image(value: &Value, reference: &str) -> HostedResult<String> {
    let image = single(value)?;
    let id = image["Id"].as_str().ok_or(UNAVAILABLE)?;
    let (_, digest) = reference.split_once('@').ok_or(UNAVAILABLE)?;
    require(image["Os"] == "linux" && id.strip_prefix("sha256:").is_some_and(hex64))?;
    // A tag-qualified input may resolve to a digest with a canonicalized repository
    // name. Both the exact lookup and its immutable manifest digest must be present.
    require(image["RepoDigests"].as_array().is_some_and(|refs| {
        refs.iter().any(|r| {
            r.as_str()
                .and_then(|s| s.split_once('@'))
                .is_some_and(|(_, actual)| actual == digest)
        })
    }))?;
    let config = &image["Config"];
    require(config.is_object())?;
    empty(config, "Volumes")?;
    empty(config, "ExposedPorts")?;
    empty(config, "Healthcheck")?;
    env(config, false)?;
    Ok(id.to_owned())
}

pub(super) fn container(
    value: &Value,
    name: &str,
    id: &str,
    image: &str,
    image_id: &str,
    marker: Option<&Path>,
) -> HostedResult<()> {
    let item = single(value)?;
    require(item["Id"] == id && item["Name"] == format!("/{name}") && item["Image"] == image_id)?;
    require(item["State"]["Status"] == "created" && item["State"]["Running"] == false)?;
    require(item["Path"] == WORKER)?;
    let args = if let Some(marker) = marker {
        json!([
            "--qualification-marker",
            marker.to_str().ok_or(UNAVAILABLE)?
        ])
    } else {
        json!([])
    };
    require(item["Args"] == args || (marker.is_none() && item["Args"] == Value::Null))?;
    empty(item, "Mounts")?;
    let config = &item["Config"];
    require(
        config["Image"] == image && config["User"] == PLATFORM_USER && config["WorkingDir"] == "/",
    )?;
    require(config["Tty"] == false && config["StdinOnce"] == true)?;
    for field in ["OpenStdin", "AttachStdin", "AttachStdout", "AttachStderr"] {
        require(config[field] == true)?;
    }
    let (label, version) = OWNER_LABEL.split_once('=').ok_or(UNAVAILABLE)?;
    require(label == LABEL && config["Labels"][LABEL] == version)?;
    for field in ["Volumes", "ExposedPorts", "Healthcheck"] {
        empty(config, field)?;
    }
    env(config, true)?;

    let host = &item["HostConfig"];
    for field in ["Privileged", "AutoRemove", "PublishAllPorts"] {
        require(host[field] == false)?;
    }
    require(host["ReadonlyRootfs"] == true)?;
    for (field, expected) in [
        ("NetworkMode", "none"),
        ("IpcMode", "private"),
        ("CgroupnsMode", "private"),
        ("Runtime", "runc"),
        ("PidMode", ""),
        ("UTSMode", ""),
        ("UsernsMode", ""),
        ("CgroupParent", ""),
    ] {
        require(host[field] == expected)?;
    }
    for field in [
        "Binds",
        "Mounts",
        "Tmpfs",
        "VolumesFrom",
        "CapAdd",
        "Devices",
        "DeviceRequests",
        "DeviceCgroupRules",
        "PortBindings",
        "Links",
        "ExtraHosts",
        "Dns",
        "DnsOptions",
        "DnsSearch",
        "Sysctls",
        "GroupAdd",
        "StorageOpt",
    ] {
        empty(host, field)?;
    }
    require(host["CapDrop"].as_array().is_some_and(|caps| {
        caps.len() == 1
            && caps[0]
                .as_str()
                .is_some_and(|cap| cap.eq_ignore_ascii_case("all"))
    }))?;
    require(host["SecurityOpt"] == json!(["no-new-privileges=true"]))?;
    require(
        host["Memory"] == 1024 * MIB
            && host["MemorySwap"] == 1024 * MIB
            && host["NanoCpus"] == 2_000_000_000_u64
            && host["PidsLimit"] == 64
            && host["ShmSize"] == 16 * MIB,
    )?;
    require(host["LogConfig"]["Type"] == "none" && host["RestartPolicy"]["Name"] == "no")?;
    let limits = host["Ulimits"].as_array().ok_or(UNAVAILABLE)?;
    require(
        limits.len() == 4
            && [("nofile", 64), ("core", 0), ("fsize", 0), ("msgqueue", 0)]
                .into_iter()
                .all(|(name, value)| {
                    limits.iter().any(|limit| {
                        limit["Name"] == name && limit["Hard"] == value && limit["Soft"] == value
                    })
                }),
    )?;
    let networks = item["NetworkSettings"]["Networks"]
        .as_object()
        .ok_or(UNAVAILABLE)?;
    require(networks.is_empty() || (networks.len() == 1 && networks.contains_key("none")))?;
    Ok(())
}

fn env(config: &Value, container: bool) -> HostedResult<()> {
    if !container && config["Env"].is_null() {
        return Ok(());
    }
    let vars = config["Env"].as_array().ok_or(UNAVAILABLE)?;
    let path = vars.iter().filter(|entry| *entry == PATH_ENV).count();
    let home = vars.iter().filter(|entry| *entry == "HOME=/").count();
    require(
        path <= 1
            && home <= 1
            && vars.len() == path + home
            && (!container || (path == 1 && home == 1)),
    )
}

fn empty(parent: &Value, key: &str) -> HostedResult<()> {
    let value = &parent[key];
    require(
        value.is_null()
            || value.as_array().is_some_and(Vec::is_empty)
            || value.as_object().is_some_and(serde_json::Map::is_empty),
    )
}

fn single(value: &Value) -> HostedResult<&Value> {
    value
        .as_array()
        .filter(|items| items.len() == 1)
        .and_then(|items| items.first())
        .filter(|item| item.is_object())
        .ok_or(UNAVAILABLE)
}

pub(super) fn hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && s.bytes().any(|b| b != b'0')
}

fn require(condition: bool) -> HostedResult<()> {
    if condition { Ok(()) } else { Err(UNAVAILABLE) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_missing_daemon_controls_and_unconfined_seccomp() {
        let complete = json!({"OSType":"linux", "CgroupVersion":"2", "DefaultRuntime":"runc", "MemoryLimit":true, "SwapLimit":true, "PidsLimit":true, "CpuCfsPeriod":true, "CpuCfsQuota":true, "SecurityOptions":["name=seccomp,profile=builtin"]});
        assert!(daemon(&complete).is_ok());
        for field in [
            "CgroupVersion",
            "MemoryLimit",
            "SwapLimit",
            "PidsLimit",
            "CpuCfsQuota",
            "SecurityOptions",
        ] {
            let mut drift = complete.clone();
            drift[field] = Value::Null;
            assert!(daemon(&drift).is_err(), "accepted missing {field}");
        }
        let mut drift = complete;
        drift["SecurityOptions"] = json!(["name=seccomp,profile=unconfined"]);
        assert!(daemon(&drift).is_err());
    }

    #[test]
    fn refuses_container_drift_before_start() {
        let id = "a".repeat(64);
        let pinned = format!("revu-worker@sha256:{}", "b".repeat(64));
        let image_id = format!("sha256:{}", "c".repeat(64));
        let name = "revu-hosted-00000000-0000-4000-8000-000000000001";
        let receipt = json!([{
            "Id":id, "Image":image_id, "Name":format!("/{name}"),
            "State":{"Status":"created", "Running":false}, "Path":WORKER, "Args":[],
            "Mounts":[], "Config":{"Image":pinned, "User":PLATFORM_USER, "WorkingDir":"/", "Tty":false,
                "StdinOnce":true, "OpenStdin":true, "AttachStdin":true, "AttachStdout":true,
                "AttachStderr":true, "Labels":{LABEL:"v1"}, "Env":[PATH_ENV,"HOME=/"]},
            "HostConfig":{"Privileged":false,"AutoRemove":false,"PublishAllPorts":false,"ReadonlyRootfs":true,
                "NetworkMode":"none","IpcMode":"private","CgroupnsMode":"private","Runtime":"runc",
                "PidMode":"","UTSMode":"","UsernsMode":"","CgroupParent":"","CapDrop":["ALL"],
                "SecurityOpt":["no-new-privileges=true"],"Memory":1024*MIB,"MemorySwap":1024*MIB,
                "NanoCpus":2_000_000_000_u64,"PidsLimit":64,"ShmSize":16*MIB,
                "LogConfig":{"Type":"none"},"RestartPolicy":{"Name":"no"},
                "Ulimits":[{"Name":"nofile","Soft":64,"Hard":64},{"Name":"core","Soft":0,"Hard":0},
                    {"Name":"fsize","Soft":0,"Hard":0},{"Name":"msgqueue","Soft":0,"Hard":0}]},
            "NetworkSettings":{"Networks":{"none":{}}}
        }]);
        let check = |value: &Value| container(value, name, &id, &pinned, &image_id, None);
        assert!(check(&receipt).is_ok());
        for (field, value) in [
            ("PidMode", json!("host")),
            ("MemorySwap", json!(null)),
            ("CapAdd", json!(["SYS_ADMIN"])),
            ("NetworkMode", json!("bridge")),
            ("Binds", json!(["/run/docker.sock:/socket"])),
            ("SecurityOpt", json!(["seccomp=unconfined"])),
            ("LogConfig", json!({"Type":"json-file"})),
        ] {
            let mut drift = receipt.clone();
            drift[0]["HostConfig"][field] = value;
            assert!(check(&drift).is_err(), "accepted drift in {field}");
        }
        assert!(container(&receipt, name, &id, &pinned, "wrong image", None).is_err());
    }

    #[test]
    fn refuses_image_secrets_mounts_health_checks_and_wrong_digest() {
        let reference = format!("revu-worker@sha256:{}", "a".repeat(64));
        let image_id = format!("sha256:{}", "b".repeat(64));
        let complete = json!([{"Id": image_id, "RepoDigests":[reference], "Os":"linux", "Config":{"Env":[PATH_ENV]}}]);
        assert_eq!(image(&complete, &reference).unwrap(), image_id);
        assert!(image(&complete, &reference.replace('a', "c")).is_err());
        for (field, value) in [
            ("Env", json!(["SECRET=x"])),
            ("Volumes", json!({"/data":{}})),
            ("Healthcheck", json!({"Test":["CMD", "x"]})),
        ] {
            let mut drift = complete.clone();
            drift[0]["Config"][field] = value;
            assert!(image(&drift, &reference).is_err(), "accepted {field}");
        }
    }
}
