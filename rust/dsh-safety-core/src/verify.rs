use crate::ziputil::{long_path, sha256_bytes};
use crate::Cli;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use zip::ZipArchive;

type Reader = BufReader<File>;

#[derive(Serialize)]
struct VerifyReport {
    ok: bool,
    archive: String,
    entries: usize,
    files: usize,
    files_checked: usize,
    hashes_verified: usize,
    links: usize,
    manifest_mode: Option<String>,
    files_before_manifest: Option<u64>,
    errors: Vec<String>,
    has_file_hashes: bool,
}

fn open_archive(path: &Path) -> Result<ZipArchive<Reader>, String> {
    let file = File::open(long_path(path)).map_err(|e| format!("open {}: {e}", path.display()))?;
    ZipArchive::new(BufReader::with_capacity(1024 * 1024, file)).map_err(|e| format!("open zip {}: {e}", path.display()))
}

fn safe_relative(name: &str) -> Result<PathBuf, String> {
    let normalized = name.replace('\\', "/");
    if normalized.is_empty() || normalized.starts_with('/') || normalized.contains(':') || normalized.contains('\0') {
        return Err(format!("unsafe archive entry name: {name}"));
    }
    let mut out = PathBuf::new();
    for part in normalized.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(format!("unsafe archive entry name: {name}"));
        }
        out.push(part);
    }
    if out.as_os_str().is_empty() {
        return Err(format!("empty archive entry name: {name}"));
    }
    Ok(out)
}

fn is_plain_credentials(name: &str) -> bool {
    name == ".credentials.yaml" || name.ends_with("/.credentials.yaml")
}

fn read_manifest(archive: &mut ZipArchive<Reader>) -> Result<Option<Value>, String> {
    let mut file = match archive.by_name("manifest.json") {
        Ok(file) => file,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(error) => return Err(format!("read manifest.json: {error}")),
    };
    let mut text = String::new();
    file.read_to_string(&mut text).map_err(|e| format!("read manifest.json: {e}"))?;
    let value: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("parse manifest.json: {e}"))?;
    Ok(Some(value))
}

fn manifest_hashes(manifest: &Option<Value>) -> Option<BTreeMap<String, String>> {
    let map = manifest.as_ref()?.get("fileSha256")?.as_object()?;
    let mut out = BTreeMap::new();
    for (name, value) in map {
        if let Some(hash) = value.as_str() {
            out.insert(name.clone(), hash.to_ascii_uppercase());
        }
    }
    Some(out)
}

fn verify_archive(path: &Path) -> Result<VerifyReport, String> {
    let mut archive = open_archive(path)?;
    let manifest = read_manifest(&mut archive)?;
    let hashes = manifest_hashes(&manifest);
    let mut errors: Vec<String> = Vec::new();
    let entries = archive.len();
    let mut files = 0usize;
    let mut links = 0usize;
    let mut files_before_manifest = None;
    let mut manifest_mode = None;
    let mut has_manifest = false;
    let mut has_links = false;
    let mut has_credentials = false;
    if let Some(value) = &manifest {
        has_manifest = true;
        manifest_mode = value.get("mode").and_then(Value::as_str).map(str::to_string);
        files_before_manifest = value.get("filesBeforeManifest").and_then(Value::as_u64);
        if let Some(items) = value.get("reparseLinks").and_then(Value::as_u64) {
            links = items as usize;
        }
    } else {
        errors.push("manifest.json missing".to_string());
    }
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| format!("read zip entry {i}: {e}"))?;
        let name = file.name().replace('\\', "/");
        if name.ends_with('/') || file.is_dir() {
            continue;
        }
        files += 1;
        if name == "manifest.json" {
            continue;
        }
        if name == "links.json" {
            has_links = true;
            let mut text = String::new();
            file.read_to_string(&mut text).map_err(|e| format!("read links.json: {e}"))?;
            match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
                Ok(Value::Array(items)) => {
                    if items.len() != links {
                        errors.push(format!("links.json count {} != manifest.reparseLinks {}", items.len(), links));
                    }
                }
                Ok(Value::Object(map)) => {
                    if links != 1 || map.is_empty() {
                        errors.push(format!("links.json single object is inconsistent with manifest.reparseLinks {links}"));
                    }
                }
                Ok(_) => errors.push("links.json has unexpected JSON type".to_string()),
                Err(error) => errors.push(format!("links.json parse error: {error}")),
            }
            continue;
        }
        if is_plain_credentials(&name) {
            errors.push(format!("ZIP_PLAINTEXT_CREDENTIALS_FOUND: {name}"));
            continue;
        }
        if name == "credentials.dpapi" {
            has_credentials = true;
        }
        if safe_relative(&name).is_err() {
            errors.push(format!("unsafe archive entry name: {name}"));
        }
        if let Some(map) = &hashes {
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes).map_err(|e| format!("read {name}: {e}"))?;
            let actual = sha256_bytes(&bytes);
            match map.get(&name) {
                Some(expected) if expected.eq_ignore_ascii_case(&actual) => {}
                Some(expected) => errors.push(format!("sha256 mismatch for {name}: expected {expected}, got {actual}")),
                None => errors.push(format!("hash missing in manifest for {name}")),
            }
        } else {
            let mut sink = std::io::sink();
            std::io::copy(&mut file, &mut sink).map_err(|e| format!("CRC/decompress {name}: {e}"))?;
        }
    }
    if !has_links {
        errors.push("links.json missing".to_string());
    }
    if let Some(value) = &manifest {
        let creds_included = value.get("credentialsIncluded").and_then(Value::as_bool).unwrap_or(false);
        if creds_included && !has_credentials {
            errors.push("credentials.dpapi missing although credentialsIncluded=true".to_string());
        }
        if let Some(expected) = files_before_manifest {
            let actual = files.saturating_sub(if has_manifest { 1 } else { 0 }) as u64;
            if expected != actual {
                errors.push(format!("filesBeforeManifest {expected} != files in archive {actual}"));
            }
        }
    }
    let files_without_manifest = files.saturating_sub(if has_manifest { 1 } else { 0 });
    if let Some(map) = &hashes {
        if map.len() != files_without_manifest {
            errors.push(format!("fileSha256 count {} != archive files excluding manifest {}", map.len(), files_without_manifest));
        }
    }
    Ok(VerifyReport {
        ok: errors.is_empty(),
        archive: path.to_string_lossy().to_string(),
        entries,
        files,
        files_checked: files_without_manifest,
        hashes_verified: if hashes.is_some() { files_without_manifest } else { 0 },
        links,
        manifest_mode,
        files_before_manifest,
        errors,
        has_file_hashes: hashes.is_some(),
    })
}

pub fn verify_cli(cli: &Cli) -> Result<(), String> {
    let archive = cli.required("archive").map(PathBuf::from)?;
    let report = verify_archive(&archive)?;
    let text = serde_json::to_string_pretty(&report).map_err(|e| format!("serialize verify report: {e}"))?;
    println!("{text}");
    if !report.ok {
        std::process::exit(1);
    }
    Ok(())
}

pub fn extract_cli(cli: &Cli) -> Result<(), String> {
    let archive_path = cli.required("archive").map(PathBuf::from)?;
    let destination = cli.required("destination").map(PathBuf::from)?;
    let force = cli.flag("force");
    if destination.exists() {
        if !force {
            return Err(format!("DESTINATION_EXISTS: {}", destination.display()));
        }
        fs::remove_dir_all(long_path(&destination)).map_err(|e| format!("remove {}: {e}", destination.display()))?;
    }
    fs::create_dir_all(long_path(&destination)).map_err(|e| format!("create {}: {e}", destination.display()))?;
    let mut archive = open_archive(&archive_path)?;
    let manifest = read_manifest(&mut archive)?;
    let hashes = manifest_hashes(&manifest);
    let mut extracted = 0usize;
    let mut dirs = 0usize;
    for i in 0..archive.len() {
        let mut file = archive.by_index(i).map_err(|e| format!("read entry {i}: {e}"))?;
        let raw_name = file.name().replace('\\', "/");
        let rel = safe_relative(&raw_name)?;
        let out_path = destination.join(&rel);
        if raw_name.ends_with('/') || file.is_dir() {
            fs::create_dir_all(long_path(&out_path)).map_err(|e| format!("create dir {}: {e}", out_path.display()))?;
            dirs += 1;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(long_path(parent)).map_err(|e| format!("create dir {}: {e}", parent.display()))?;
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|e| format!("read {raw_name}: {e}"))?;
        if let Some(map) = &hashes {
            if raw_name != "manifest.json" {
                let actual = sha256_bytes(&bytes);
                match map.get(&raw_name) {
                    Some(expected) if expected.eq_ignore_ascii_case(&actual) => {}
                    Some(expected) => return Err(format!("sha256 mismatch for {raw_name}: expected {expected}, got {actual}")),
                    None => return Err(format!("hash missing in manifest for {raw_name}")),
                }
            }
        }
        let mut out = File::create(long_path(&out_path)).map_err(|e| format!("create {}: {e}", out_path.display()))?;
        out.write_all(&bytes).map_err(|e| format!("write {}: {e}", out_path.display()))?;
        extracted += 1;
    }
    let mode = manifest.as_ref().and_then(|v| v.get("mode")).and_then(Value::as_str).unwrap_or("?");
    let reason = manifest.as_ref().and_then(|v| v.get("reason")).and_then(Value::as_str).unwrap_or("");
    let created = manifest.as_ref().and_then(|v| v.get("createdAtLocal")).and_then(Value::as_str).unwrap_or("");
    let links = manifest.as_ref().and_then(|v| v.get("reparseLinks")).and_then(Value::as_u64).unwrap_or(0);
    println!("RESTORE_OK {}", destination.display());
    println!("manifest: mode={mode} reason={reason} createdAt={created} linksInArchive={links} filesExtracted={extracted} dirs={dirs} credentialsRestored=false linksCreated=0");
    Ok(())
}
