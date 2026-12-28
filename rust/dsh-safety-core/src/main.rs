mod backup;
mod verify;
mod ziputil;

use std::collections::{HashMap, HashSet};
use std::env;
use std::process::ExitCode;

#[derive(Debug, Default)]
pub struct Cli {
    pub cmd: String,
    pub values: HashMap<String, String>,
    pub flags: HashSet<String>,
}

impl Cli {
    pub fn value(&self, key: &str) -> Option<&str> {
        self.values.get(key).map(String::as_str)
    }
    pub fn required(&self, key: &str) -> Result<&str, String> {
        self.value(key)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| format!("missing required option --{key}"))
    }
    pub fn flag(&self, key: &str) -> bool {
        self.flags.contains(key)
    }
    pub fn usize_or(&self, key: &str, default: usize) -> Result<usize, String> {
        match self.value(key) {
            Some(raw) => raw
                .parse::<usize>()
                .map_err(|_| format!("invalid number for --{key}: {raw}")),
            None => Ok(default),
        }
    }
    pub fn u32_or(&self, key: &str, default: u32) -> Result<u32, String> {
        match self.value(key) {
            Some(raw) => raw
                .parse::<u32>()
                .map_err(|_| format!("invalid number for --{key}: {raw}")),
            None => Ok(default),
        }
    }
}

fn parse_cli() -> Result<Cli, String> {
    let mut args = env::args().skip(1);
    let cmd = args.next().ok_or_else(|| "usage: dsh-safety-core <backup|verify|extract|version> [options]".to_string())?;
    let mut cli = Cli { cmd, ..Cli::default() };
    let bool_flags = ["force", "json"];
    while let Some(arg) = args.next() {
        if !arg.starts_with("--") {
            return Err(format!("unexpected positional argument: {arg}"));
        }
        let raw = &arg[2..];
        if let Some((key, value)) = raw.split_once('=') {
            cli.values.insert(key.to_string(), value.to_string());
            continue;
        }
        if bool_flags.contains(&raw) {
            cli.flags.insert(raw.to_string());
            continue;
        }
        let value = args
            .next()
            .ok_or_else(|| format!("option --{raw} requires a value"))?;
        cli.values.insert(raw.to_string(), value);
    }
    Ok(cli)
}

fn main() -> ExitCode {
    let cli = match parse_cli() {
        Ok(cli) => cli,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(2);
        }
    };
    let result = match cli.cmd.as_str() {
        "backup" => backup::run(&cli),
        "verify" => verify::verify_cli(&cli),
        "extract" => verify::extract_cli(&cli),
        "version" => {
            println!("dsh-safety-core {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        other => Err(format!("unknown command: {other}")),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            if cli.cmd == "backup" {
                println!("BACKUP_FAIL {error}");
                println!("DSH_SAFETY_BACKUP_FAILED");
            } else if cli.cmd == "extract" {
                println!("RESTORE_FAIL {error}");
            } else {
                eprintln!("{error}");
            }
            ExitCode::from(1)
        }
    }
}
