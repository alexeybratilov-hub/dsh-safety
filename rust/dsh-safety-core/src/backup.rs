use crate::ziputil::{
    iso_local, iso_utc, log_time, long_path, prepare_entries, prepare_one, sha256_file, strip_long_prefix,
    EntrySource, FileEntry, ZipStreamWriter,
};
use crate::Cli;
use chrono::Local;
use serde::Serialize;
use std::collections::BTreeMap;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::SystemTime;

#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

#[derive(Clone, Serialize)]
pub struct LinkInfo {
    pub path: String,
    #[serde(rename = "linkType")]
    pub link_type: String,
    pub target: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema_version: u32,
    mode: String,
    reason: String,
    created_at_utc: String,
    created_at_local: String,
    computer: String,
    user: String,
    profile_name: String,
    dsh_home: String,
    credentials_included: bool,
    credential_protection: String,
    config_manager_sync_included: bool,
    reparse_links: usize,
    files_before_manifest: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_sha256: Option<BTreeMap<String, String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    schema_version: u32,
    status: String,
    mode: String,
    reason: String,
    created_at_utc: String,
    created_at_local: String,
    zip_path: String,
    zip_bytes: u64,
    zip_sha256: String,
    entries: usize,
    files_before_manifest: usize,
    links: usize,
    credentials_included: bool,
    credential_protection: String,
    config_manager_sync_included: bool,
    keep_limit: usize,
}

fn default_dsh_home() -> PathBuf {
    if let Some(value) = env::var_os("DSH_HOME") {
        return PathBuf::from(value);
    }
    let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    home.join(".dsh")
}

fn default_safety_root() -> PathBuf {
    if let Some(value) = env::var_os("DSH_SAFETY_ROOT") {
        return PathBuf::from(value);
    }
    let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    home.join("Documents").join("DSH-Safety")
}

fn append_log(path: &Path, message: &str) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(long_path(parent));
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(long_path(path)) {
        let _ = writeln!(file, "[{}] {}", log_time(), message);
    }
}

fn is_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn collect_dir(
    root: &Path,
    zip_prefix: &str,
    record_links: bool,
    entries: &mut Vec<FileEntry>,
    links: &mut Vec<LinkInfo>,
) -> Result<(), String> {
    fn rec(
        dir: &Path,
        rel: &Path,
        zip_prefix: &str,
        record_links: bool,
        entries: &mut Vec<FileEntry>,
        links: &mut Vec<LinkInfo>,
    ) -> Result<(), String> {
        let mut children = Vec::new();
        let iter = fs::read_dir(dir).map_err(|e| format!("read_dir {}: {e}", strip_long_prefix(&dir.to_string_lossy())))?;
        for item in iter {
            children.push(item.map_err(|e| format!("read_dir item: {e}"))?);
        }
        children.sort_by_key(|item| item.file_name());
        for item in children {
            let name = item.file_name();
            let full = item.path();
            let meta = fs::symlink_metadata(&full).map_err(|e| format!("metadata {}: {e}", strip_long_prefix(&full.to_string_lossy())))?;
            if is_reparse_point(&meta) {
                if record_links {
                    let target = fs::read_link(&full)
                        .map(|p| strip_long_prefix(&p.to_string_lossy()))
                        .unwrap_or_default();
                    let link_type = if fs::metadata(&full).map(|m| m.is_dir()).unwrap_or(false) {
                        "Junction"
                    } else {
                        "SymbolicLink"
                    };
                    let rel_path = rel.join(&name).to_string_lossy().replace('/', "\\");
                    links.push(LinkInfo { path: rel_path, link_type: link_type.to_string(), target });
                }
                continue;
            }
            if meta.is_dir() {
                rec(&full, &rel.join(&name), zip_prefix, record_links, entries, links)?;
            } else if meta.is_file() {
                let relative = rel.join(&name).to_string_lossy().replace('\\', "/");
                let prefix = zip_prefix.trim_end_matches('/');
                let archive_name = if relative.is_empty() { prefix.to_string() } else { format!("{prefix}/{relative}") };
                entries.push(FileEntry {
                    name: archive_name,
                    source: EntrySource::Path(full),
                    mtime: meta.modified().unwrap_or_else(|_| SystemTime::now()),
                    uncompressed_size: meta.len(),
                });
            }
        }
        Ok(())
    }
    let root_lp = long_path(root);
    rec(&root_lp, Path::new(""), zip_prefix.trim_end_matches('/'), record_links, entries, links)
}

fn is_plain_credentials(name: &str) -> bool {
    name == ".credentials.yaml" || name.ends_with("/.credentials.yaml")
}

fn default_protect_script() -> Result<PathBuf, String> {
    let exe = env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let dir = exe.parent().ok_or_else(|| "executable has no parent".to_string())?;
    Ok(dir.join("..").join("scripts").join("protect-credentials.ps1"))
}

fn protect_credentials(input: &Path, output: &Path, script: &Path) -> Result<(), String> {
    if !script.exists() {
        return Err(format!("DPAPI helper not found: {}", script.display()));
    }
    let result = Command::new("powershell.exe")
        .arg("-NoProfile")
        .arg("-ExecutionPolicy")
        .arg("Bypass")
        .arg("-File")
        .arg(script)
        .arg("-InputPath")
        .arg(input)
        .arg("-OutputPath")
        .arg(output)
        .output()
        .map_err(|e| format!("start DPAPI helper: {e}"))?;
    if !result.status.success() {
        let stderr = String::from_utf8_lossy(&result.stderr);
        let stdout = String::from_utf8_lossy(&result.stdout);
        return Err(format!("DPAPI helper failed: {} {}", stderr.trim(), stdout.trim()).trim().to_string());
    }
    if !output.exists() {
        return Err("DPAPI helper did not create credentials.dpapi".to_string());
    }
    Ok(())
}

fn acquire_lock(path: &Path) -> Result<File, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(long_path(parent)).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(windows)]
    options.share_mode(0);
    options.open(long_path(path)).map_err(|_| "BACKUP_BUSY: другой запуск Backup-DshProfile уже выполняется".to_string())
}

pub fn run(cli: &Cli) -> Result<(), String> {
    let safety_root = cli
        .value("safety-root")
        .map(PathBuf::from)
        .unwrap_or_else(default_safety_root);
    let log_path = safety_root.join("logs").join("backup.log");
    let mut partial: Option<PathBuf> = None;
    let result = run_inner(cli, &safety_root, &log_path, &mut partial);
    if let Err(error) = &result {
        if let Some(path) = partial.as_ref() {
            let _ = fs::remove_file(long_path(path));
        }
        append_log(&log_path, &format!("BACKUP_FAIL {error}"));
    }
    result
}

fn run_inner(cli: &Cli, safety_root: &Path, log_path: &Path, partial_slot: &mut Option<PathBuf>) -> Result<(), String> {
    let mode = cli.value("mode").unwrap_or("Manual").to_string();
    let reason = cli.value("reason").unwrap_or("manual").to_string();
    let dsh_home = cli.value("dsh-home").map(PathBuf::from).unwrap_or_else(default_dsh_home);
    let profile_name = cli.value("profile-name").unwrap_or("desktop").to_string();
    let keep_manual = cli.usize_or("keep-manual", 20)?;
    let keep_daily = cli.usize_or("keep-daily", 14)?;
    let keep_prechange = cli.usize_or("keep-prechange", 20)?;
    let threads = cli.usize_or("threads", std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(8))?.max(1);
    let level = cli.u32_or("level", 6)?.min(9);
    let force = cli.flag("force");
    let mode_lower = mode.to_lowercase();
    let mode_dir = safety_root.join("backups").join(&mode_lower);
    let tmp_dir = safety_root.join("tmp");
    let lock_dir = safety_root.join("locks");
    for dir in [&mode_dir, &tmp_dir, &lock_dir] {
        fs::create_dir_all(long_path(dir)).map_err(|e| format!("create {}: {e}", dir.display()))?;
    }
    let _lock = acquire_lock(&lock_dir.join("backup.lock"))?;
    let profile_dir = dsh_home.join("profiles").join(&profile_name);
    if !profile_dir.join("package.json").exists() {
        return Err(format!("PROFILE_NOT_FOUND: {}", profile_dir.display()));
    }
    let now = Local::now();
    let created_at_utc = iso_utc(now);
    let created_at_local = iso_local(now);
    let stamp = now.format("%Y%m%d-%H%M%S").to_string();
    let base_name = format!("{mode_lower}-{stamp}");
    let final_path = mode_dir.join(format!("{base_name}.zip"));
    let summary_path = mode_dir.join(format!("{base_name}.summary.json"));
    let partial_path = mode_dir.join(format!("{base_name}.zip.partial-{}", std::process::id()));
    *partial_slot = Some(partial_path.clone());
    append_log(log_path, &format!("BACKUP_START {mode} reason={reason}"));
    println!("BACKUP_START {mode} reason={reason}");
    if let Ok(entries) = fs::read_dir(long_path(&mode_dir)) {
        for item in entries.flatten() {
            let name = item.file_name().to_string_lossy().to_string();
            if name.starts_with(&format!("{mode_lower}-")) && name.contains(".zip.partial-") {
                if fs::remove_file(item.path()).is_ok() {
                    let message = format!("STALE_PARTIAL_REMOVED {name}");
                    append_log(log_path, &message);
                    println!("{message}");
                }
            }
        }
    }
    if final_path.exists() && !force {
        return Err(format!("BACKUP_EXISTS: {}", final_path.display()));
    }
    let mut entries: Vec<FileEntry> = Vec::new();
    let mut links: Vec<LinkInfo> = Vec::new();
    let profile_prefix = format!("profiles/{profile_name}");
    collect_dir(&profile_dir, &profile_prefix, true, &mut entries, &mut links)?;
    let cm_src = dsh_home.join("dsh-config-manager").join("sync");
    let mut cm_included = false;
    if cm_src.exists() {
        let mut ignored_links = Vec::new();
        collect_dir(&cm_src, "dsh-config-manager/sync", false, &mut entries, &mut ignored_links)?;
        cm_included = true;
    }
    let now_system = SystemTime::now();
    let mut credentials_included = false;
    let credentials_src = dsh_home.join(".credentials.yaml");
    if credentials_src.exists() {
        let protect_script = cli.value("protect-script").map(PathBuf::from).unwrap_or(default_protect_script()?);
        let protected_path = tmp_dir.join(format!("credentials-{}-{}.dpapi", stamp, std::process::id()));
        if protected_path.exists() {
            let _ = fs::remove_file(long_path(&protected_path));
        }
        let protect_result = protect_credentials(&credentials_src, &protected_path, &protect_script);
        if let Err(error) = protect_result {
            let _ = fs::remove_file(long_path(&protected_path));
            return Err(error);
        }
        let bytes = fs::read(long_path(&protected_path)).map_err(|e| format!("read DPAPI helper output: {e}"))?;
        let bytes_len = bytes.len() as u64;
        let _ = fs::remove_file(long_path(&protected_path));
        entries.push(FileEntry { name: "credentials.dpapi".to_string(), source: EntrySource::Bytes(bytes), mtime: now_system, uncompressed_size: bytes_len });
        credentials_included = true;
    } else {
        let message = "WARN credentials file not found; snapshot continues without credentials";
        append_log(log_path, message);
        println!("{message}");
    }
    let links_bytes = serde_json::to_vec_pretty(&links).map_err(|e| format!("serialize links.json: {e}"))?;
    let links_len = links_bytes.len() as u64;
    entries.push(FileEntry { name: "links.json".to_string(), source: EntrySource::Bytes(links_bytes), mtime: now_system, uncompressed_size: links_len });
    if let Some(bad) = entries.iter().find(|entry| is_plain_credentials(&entry.name)) {
        return Err(format!("ZIP_PLAINTEXT_CREDENTIALS_FOUND: {}", bad.name));
    }
    let files_before_manifest = entries.len();
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    let mut hashes: BTreeMap<String, String> = BTreeMap::new();
    let partial_file = File::create(long_path(&partial_path)).map_err(|e| format!("create {}: {e}", partial_path.display()))?;
    let mut zip_writer = ZipStreamWriter::new(BufWriter::with_capacity(1024 * 1024, partial_file));
    let batch_limit: u64 = 32 * 1024 * 1024;
    let mut index = 0usize;
    while index < entries.len() {
        let start = index;
        let mut total = 0u64;
        while index < entries.len() {
            let size = entries[index].uncompressed_size;
            if index > start && total.saturating_add(size) > batch_limit {
                break;
            }
            total = total.saturating_add(size);
            index += 1;
        }
        let prepared_batch = prepare_entries(&entries[start..index], threads, level)?;
        for (prepared_entry, hash) in prepared_batch {
            hashes.insert(prepared_entry.name.clone(), hash);
            zip_writer.add_prepared(&prepared_entry)?;
        }
    }
    let computer = env::var("COMPUTERNAME").unwrap_or_else(|_| "unknown".to_string());
    let user = env::var("USERNAME").or_else(|_| env::var("USER")).unwrap_or_else(|_| "unknown".to_string());
    let manifest = Manifest {
        schema_version: 1,
        mode: mode.clone(),
        reason: reason.clone(),
        created_at_utc: created_at_utc.clone(),
        created_at_local: created_at_local.clone(),
        computer,
        user,
        profile_name: profile_name.clone(),
        dsh_home: dsh_home.to_string_lossy().to_string(),
        credentials_included,
        credential_protection: "Windows DPAPI CurrentUser (entropy DSH-Safety|credentials|v1)".to_string(),
        config_manager_sync_included: cm_included,
        reparse_links: links.len(),
        files_before_manifest,
        file_sha256: Some(hashes),
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| format!("serialize manifest.json: {e}"))?;
    let manifest_len = manifest_bytes.len() as u64;
    let manifest_entry = FileEntry { name: "manifest.json".to_string(), source: EntrySource::Bytes(manifest_bytes), mtime: now_system, uncompressed_size: manifest_len };
    let (manifest_prepared, _manifest_hash) = prepare_one(&manifest_entry, level)?;
    zip_writer.add_prepared(&manifest_prepared)?;
    let buffered = zip_writer.finish()?;
    buffered.get_ref().sync_all().map_err(|e| format!("sync zip: {e}"))?;
    drop(buffered);
    let entries_count = files_before_manifest + 1;
    if final_path.exists() {
        fs::remove_file(long_path(&final_path)).map_err(|e| format!("remove existing {}: {e}", final_path.display()))?;
    }
    fs::rename(long_path(&partial_path), long_path(&final_path)).map_err(|e| format!("finalize {}: {e}", final_path.display()))?;
    *partial_slot = None;
    let (zip_sha256, zip_bytes) = sha256_file(&final_path)?;
    let keep_limit = match mode_lower.as_str() { "daily" => keep_daily, "prechange" => keep_prechange, _ => keep_manual }.max(1);
    let summary = Summary {
        schema_version: 1,
        status: "success".to_string(),
        mode: mode.clone(),
        reason: reason.clone(),
        created_at_utc,
        created_at_local,
        zip_path: final_path.to_string_lossy().to_string(),
        zip_bytes,
        zip_sha256: zip_sha256.clone(),
        entries: entries_count,
        files_before_manifest,
        links: links.len(),
        credentials_included,
        credential_protection: "DPAPI-CurrentUser".to_string(),
        config_manager_sync_included: cm_included,
        keep_limit,
    };
    let summary_bytes = serde_json::to_vec_pretty(&summary).map_err(|e| format!("serialize summary: {e}"))?;
    fs::write(long_path(&summary_path), summary_bytes).map_err(|e| format!("write summary: {e}"))?;
    let ok_line = format!("BACKUP_OK {mode} {} sha256={zip_sha256} entries={entries_count} bytes={zip_bytes}", final_path.display());
    append_log(log_path, &ok_line);
    println!("SUMMARY_PATH {}", summary_path.display());
    println!("{ok_line}");
    println!("DSH_SAFETY_BACKUP_OK");
    if let Ok(items) = fs::read_dir(long_path(&mode_dir)) {
        let mut old: Vec<(String, PathBuf)> = Vec::new();
        for item in items.flatten() {
            let name = item.file_name().to_string_lossy().to_string();
            if name.starts_with(&format!("{mode_lower}-")) && name.ends_with(".zip") {
                old.push((name, item.path()));
            }
        }
        old.sort_by(|a, b| b.0.cmp(&a.0));
        for (name, path) in old.into_iter().skip(keep_limit) {
            if fs::remove_file(long_path(&path)).is_ok() {
                let summary_name = format!("{}.summary.json", name.trim_end_matches(".zip"));
                let _ = fs::remove_file(long_path(&mode_dir.join(summary_name)));
            }
        }
    }
    Ok(())
}
