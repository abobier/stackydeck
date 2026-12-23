use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Serialize)]
struct ComposeFile {
    services: BTreeMap<String, ComposeService>,
    #[serde(skip_serializing_if = "Option::is_none")]
    networks: Option<BTreeMap<String, ComposeNetwork>>,
}

#[derive(Serialize)]
struct ComposeNetwork {
    external: bool,
}

#[derive(Default, Serialize)]
struct ComposeService {
    image: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    container_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hostname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    restart: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    working_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    privileged: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stdin_open: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tty: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    network_mode: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    networks: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    ports: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    volumes: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    environment: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    env_file: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    labels: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    cap_add: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    cap_drop: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    devices: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    extra_hosts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    entrypoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mem_limit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpus: Option<f64>,
}

pub struct ConvertedCompose {
    pub suggested_name: String,
    pub yaml: String,
    pub warnings: Vec<String>,
}

pub fn convert_docker_run(raw: &str) -> Result<ConvertedCompose, String> {
    // Join bash line continuations (`\` + newline)
    let normalized = raw.replace("\\\r\n", " ").replace("\\\n", " ");
    let tokens = shell_words::split(&normalized)
        .map_err(|e| format!("Invalid command syntax: {e}"))?;

    if tokens.is_empty() {
        return Err("Command is empty.".to_string());
    }

    let mut idx = 0;
    if tokens.get(idx).map(|s| s.as_str()) == Some("sudo") {
        idx += 1;
    }
    if tokens.get(idx).map(|s| s.as_str()) == Some("docker") {
        idx += 1;
    }
    if tokens.get(idx).map(|s| s.as_str()) == Some("container") {
        idx += 1;
    }
    if tokens.get(idx).map(|s| s.as_str()) == Some("run") {
        idx += 1;
    }

    let mut svc = ComposeService::default();
    let mut warnings = Vec::new();
    let mut external_networks: BTreeMap<String, ComposeNetwork> = BTreeMap::new();
    let mut image: Option<String> = None;
    let mut cmd_args: Vec<String> = Vec::new();

    while idx < tokens.len() {
        let tok = &tokens[idx];

        if image.is_some() {
            cmd_args.push(tok.clone());
            idx += 1;
            continue;
        }

        if tok == "--" {
            idx += 1;
            if idx < tokens.len() {
                image = Some(tokens[idx].clone());
                idx += 1;
            }
            continue;
        }

        if !tok.starts_with('-') {
            image = Some(tok.clone());
            idx += 1;
            continue;
        }

        // Split --flag=value if present
        let (flag, inline_val) = match tok.split_once('=') {
            Some((f, v)) => (f, Some(v.to_string())),
            None => (tok.as_str(), None),
        };

        let next_val = |idx: &mut usize, inline: Option<String>| -> Result<String, String> {
            if let Some(v) = inline {
                return Ok(v);
            }
            *idx += 1;
            tokens
                .get(*idx)
                .cloned()
                .ok_or_else(|| format!("Missing value for option {flag}"))
        };

        match flag {
            "-d" | "--detach" | "--rm" => {}
            "-i" | "--interactive" => svc.stdin_open = Some(true),
            "-t" | "--tty" => svc.tty = Some(true),
            "-it" | "-ti" => {
                svc.stdin_open = Some(true);
                svc.tty = Some(true);
            }
            "-dit" | "-dti" | "-itd" | "-tid" => {
                svc.stdin_open = Some(true);
                svc.tty = Some(true);
            }
            "--privileged" => svc.privileged = Some(true),
            "--name" => svc.container_name = Some(next_val(&mut idx, inline_val)?),
            "-h" | "--hostname" => svc.hostname = Some(next_val(&mut idx, inline_val)?),
            "-p" | "--publish" => svc.ports.push(next_val(&mut idx, inline_val)?),
            "-v" | "--volume" => svc.volumes.push(next_val(&mut idx, inline_val)?),
            "-e" | "--env" => svc.environment.push(next_val(&mut idx, inline_val)?),
            "--env-file" => svc.env_file.push(next_val(&mut idx, inline_val)?),
            "--restart" => svc.restart = Some(next_val(&mut idx, inline_val)?),
            "-l" | "--label" => svc.labels.push(next_val(&mut idx, inline_val)?),
            "-u" | "--user" => svc.user = Some(next_val(&mut idx, inline_val)?),
            "-w" | "--workdir" => svc.working_dir = Some(next_val(&mut idx, inline_val)?),
            "--cap-add" => svc.cap_add.push(next_val(&mut idx, inline_val)?),
            "--cap-drop" => svc.cap_drop.push(next_val(&mut idx, inline_val)?),
            "--device" => svc.devices.push(next_val(&mut idx, inline_val)?),
            "--add-host" => svc.extra_hosts.push(next_val(&mut idx, inline_val)?),
            "--entrypoint" => svc.entrypoint = Some(next_val(&mut idx, inline_val)?),
            "-m" | "--memory" => svc.mem_limit = Some(next_val(&mut idx, inline_val)?),
            "--cpus" => {
                let v = next_val(&mut idx, inline_val)?;
                if let Ok(parsed) = v.parse::<f64>() {
                    svc.cpus = Some(parsed);
                } else {
                    warnings.push(format!("Ignored --cpus value: {v}"));
                }
            }
            "--network" | "--net" => {
                let net = next_val(&mut idx, inline_val)?;
                if matches!(net.as_str(), "host" | "none" | "bridge") || net.starts_with("container:") {
                    svc.network_mode = Some(net);
                } else {
                    svc.networks.push(net.clone());
                    external_networks.insert(net, ComposeNetwork { external: true });
                }
            }
            "--mount" => {
                let spec = next_val(&mut idx, inline_val)?;
                let mut src = None;
                let mut dst = None;
                let mut ro = false;
                for part in spec.split(',') {
                    if let Some((k, v)) = part.split_once('=') {
                        match k {
                            "source" | "src" => src = Some(v),
                            "target" | "dst" | "destination" => dst = Some(v),
                            "readonly" | "ro" if v == "true" || v == "1" => ro = true,
                            _ => {}
                        }
                    } else if part == "readonly" || part == "ro" {
                        ro = true;
                    }
                }
                if let (Some(s), Some(d)) = (src, dst) {
                    let suffix = if ro { ":ro" } else { "" };
                    svc.volumes.push(format!("{s}:{d}{suffix}"));
                } else {
                    warnings.push(format!("Ignored complex --mount option: {spec}"));
                }
            }
            other => {
                // Consume value if looks like `--opt val`
                if inline_val.is_none()
                    && tokens
                        .get(idx + 1)
                        .map(|n| !n.starts_with('-'))
                        .unwrap_or(false)
                    && tokens.len() > idx + 2
                {
                    warnings.push(format!("Ignored unsupported option: {other}"));
                } else {
                    warnings.push(format!("Ignored unsupported option: {other}"));
                }
            }
        }
        idx += 1;
    }

    let img = image.ok_or_else(|| "No Docker image found in command.".to_string())?;
    svc.image = img.clone();
    if svc.restart.is_none() {
        svc.restart = Some("unless-stopped".to_string());
    }
    if !cmd_args.is_empty() {
        svc.command = Some(cmd_args);
    }

    let suggested_name = svc
        .container_name
        .clone()
        .unwrap_or_else(|| derive_service_name(&img));

    let mut services = BTreeMap::new();
    services.insert(suggested_name.clone(), svc);

    let compose = ComposeFile {
        services,
        networks: if external_networks.is_empty() {
            None
        } else {
            Some(external_networks)
        },
    };

    let yaml = serde_yaml::to_string(&compose).map_err(|e| format!("YAML serialization error: {e}"))?;

    Ok(ConvertedCompose {
        suggested_name,
        yaml,
        warnings,
    })
}

fn derive_service_name(image: &str) -> String {
    let without_tag = image.split('@').next().unwrap_or(image);
    let without_tag = without_tag.split(':').next().unwrap_or(without_tag);
    let base = without_tag.rsplit('/').next().unwrap_or("app");
    let cleaned: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c.to_ascii_lowercase() } else { '-' })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "app".to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_typical_docker_run_command() {
        let cmd = r#"
            docker run -d \
              --name uptime-kuma \
              --restart always \
              -p 127.0.0.1:3001:3001 \
              -v ./uptime-kuma:/app/data \
              -e TZ=Europe/Brussels \
              --network stackydeck-net \
              louislam/uptime-kuma:1
        "#;
        let res = convert_docker_run(cmd).expect("conversion should succeed");
        assert_eq!(res.suggested_name, "uptime-kuma");
        assert!(res.yaml.contains("image: louislam/uptime-kuma:1"));
        assert!(res.yaml.contains("127.0.0.1:3001:3001"));
        assert!(res.yaml.contains("./uptime-kuma:/app/data"));
        assert!(res.yaml.contains("TZ=Europe/Brussels"));
        assert!(res.yaml.contains("stackydeck-net"));
        assert!(res.warnings.is_empty());
    }

    #[test]
    fn converts_mount_and_command_args() {
        let cmd = "docker run --mount type=bind,source=/data/db,target=/var/lib/postgresql/data,readonly postgres:16 -c max_connections=200";
        let res = convert_docker_run(cmd).expect("should parse");
        assert_eq!(res.suggested_name, "postgres");
        assert!(res.yaml.contains("/data/db:/var/lib/postgresql/data:ro"));
        assert!(res.yaml.contains("max_connections=200"));
    }

    #[test]
    fn rejects_empty_or_missing_image_command() {
        assert!(convert_docker_run("").is_err());
        assert!(convert_docker_run("docker run -d --name orphan").is_err());
    }

    #[test]
    fn preserves_quoted_env_equals_and_multiple_ports_volumes() {
        let cmd = r#"docker run -d -p 8080:80 -p 127.0.0.1:8443:443 -v ./conf:/etc/app:ro -v ./data:/data -e "DATABASE_URL=postgres://user:pass@db/app?sslmode=disable" --env="TOKEN=abc=def==" myorg/webapp:2.0"#;
        let res = convert_docker_run(cmd).expect("should parse complex run command");
        assert_eq!(res.suggested_name, "webapp");
        assert!(res.yaml.contains("8080:80"));
        assert!(res.yaml.contains("127.0.0.1:8443:443"));
        assert!(res.yaml.contains("./conf:/etc/app:ro"));
        assert!(res.yaml.contains("./data:/data"));
        assert!(res.yaml.contains("postgres://user:pass@db/app?sslmode=disable"));
        assert!(res.yaml.contains("TOKEN=abc=def=="));
    }
}
