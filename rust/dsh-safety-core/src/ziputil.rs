use chrono::{DateTime, Datelike, Local, Timelike};
use flate2::write::DeflateEncoder;
use flate2::Compression;
use rayon::prelude::*;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub fn long_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy().replace('/', "\\");
        if s.starts_with(r"\\?\") {
            return PathBuf::from(s);
        }
        if s.starts_with(r"\\") {
            return PathBuf::from(format!(r"\\?\UNC\{}", &s[2..]));
        }
        if s.len() >= 3 && s.as_bytes()[1] == b':' {
            return PathBuf::from(format!(r"\\?\{}", s));
        }
        PathBuf::from(s)
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

pub fn strip_long_prefix(value: &str) -> String {
    if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{}", rest);
    }
    if let Some(rest) = value.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    value.to_string()
}

pub fn hex_upper(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    hex_upper(&Sha256::digest(bytes))
}

pub fn sha256_file(path: &Path) -> Result<(String, u64), String> {
    let mut file = File::open(long_path(path)).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buffer).map_err(|e| format!("read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
        total += n as u64;
    }
    Ok((hex_upper(&hasher.finalize()), total))
}

pub fn iso_local(now: DateTime<Local>) -> String {
    now.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, false)
}

pub fn iso_utc(now: DateTime<Local>) -> String {
    now.with_timezone(&chrono::Utc).to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)
}

pub fn log_time() -> String {
    Local::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, false)
}

fn dos_from_system_time(time: SystemTime) -> (u16, u16) {
    let dt: DateTime<Local> = time.into();
    let year = dt.year().clamp(1980, 2107) as u16;
    let month = dt.month().clamp(1, 12) as u16;
    let day = dt.day().clamp(1, 31) as u16;
    let hour = dt.hour().min(23) as u16;
    let minute = dt.minute().min(59) as u16;
    let second = dt.second().min(59) as u16;
    let dos_date = ((year - 1980) << 9) | (month << 5) | day;
    let dos_time = (hour << 11) | (minute << 5) | (second / 2);
    (dos_time, dos_date)
}

#[derive(Clone)]
pub enum EntrySource {
    Path(PathBuf),
    Bytes(Vec<u8>),
}

#[derive(Clone)]
pub struct FileEntry {
    pub name: String,
    pub source: EntrySource,
    pub mtime: SystemTime,
    pub uncompressed_size: u64,
}

pub struct PreparedEntry {
    pub name: String,
    pub method: u16,
    pub crc: u32,
    pub uncomp_size: u32,
    pub comp_size: u32,
    pub data: Vec<u8>,
    pub dos_time: u16,
    pub dos_date: u16,
}

pub fn prepare_one(entry: &FileEntry, level: u32) -> Result<(PreparedEntry, String), String> {
    let bytes = match &entry.source {
        EntrySource::Path(path) => fs::read(long_path(path)).map_err(|e| format!("read {}: {e}", path.display()))?,
        EntrySource::Bytes(bytes) => bytes.clone(),
    };
    let hash = sha256_bytes(&bytes);
    let crc = crc32fast::hash(&bytes);
    let uncomp_size = u32::try_from(bytes.len()).map_err(|_| format!("file too large for ZIP: {}", entry.name))?;
    let (method, data) = if bytes.is_empty() {
        (0u16, Vec::new())
    } else {
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::new(level));
        encoder.write_all(&bytes).map_err(|e| format!("deflate {}: {e}", entry.name))?;
        let compressed = encoder.finish().map_err(|e| format!("deflate finish {}: {e}", entry.name))?;
        if compressed.len() < bytes.len() {
            (8u16, compressed)
        } else {
            (0u16, bytes)
        }
    };
    let comp_size = u32::try_from(data.len()).map_err(|_| format!("compressed file too large: {}", entry.name))?;
    let (dos_time, dos_date) = dos_from_system_time(entry.mtime);
    Ok((PreparedEntry {
        name: entry.name.clone(),
        method,
        crc,
        uncomp_size,
        comp_size,
        data,
        dos_time,
        dos_date,
    }, hash))
}

pub fn prepare_entries(entries: &[FileEntry], threads: usize, level: u32) -> Result<Vec<(PreparedEntry, String)>, String> {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads.max(1))
        .build()
        .map_err(|e| format!("thread pool: {e}"))?;
    let mut out = pool.install(|| {
        entries
            .par_iter()
            .map(|entry| prepare_one(entry, level))
            .collect::<Result<Vec<_>, String>>()
    })?;
    out.sort_by(|a, b| a.0.name.cmp(&b.0.name));
    Ok(out)
}

fn validate_entry_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.contains('\0') || name.starts_with('/') || name.contains('\\') || name.contains(':') {
        return Err(format!("invalid archive entry name: {name}"));
    }
    if name.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
        return Err(format!("unsafe archive entry name: {name}"));
    }
    Ok(())
}

pub fn write_zip(path: &Path, entries: &[PreparedEntry]) -> Result<(), String> {
    if entries.len() > u16::MAX as usize {
        return Err("archive has more than 65535 entries".to_string());
    }
    let parent = path.parent().ok_or_else(|| "archive path has no parent".to_string())?;
    fs::create_dir_all(long_path(parent)).map_err(|e| format!("create {}: {e}", parent.display()))?;
    let file = File::create(long_path(path)).map_err(|e| format!("create {}: {e}", path.display()))?;
    let mut writer = BufWriter::with_capacity(1024 * 1024, file);
    let mut central: Vec<u8> = Vec::new();
    let mut offset = 0u64;
    for entry in entries {
        validate_entry_name(&entry.name)?;
        let name = entry.name.as_bytes();
        if entry.comp_size != entry.data.len() as u32 || entry.uncomp_size > u32::MAX {
            return Err(format!("size mismatch for {}", entry.name));
        }
        let mut local = Vec::with_capacity(30);
        local.extend_from_slice(&0x04034b50u32.to_le_bytes());
        local.extend_from_slice(&20u16.to_le_bytes());
        local.extend_from_slice(&0x0800u16.to_le_bytes());
        local.extend_from_slice(&entry.method.to_le_bytes());
        local.extend_from_slice(&entry.dos_time.to_le_bytes());
        local.extend_from_slice(&entry.dos_date.to_le_bytes());
        local.extend_from_slice(&entry.crc.to_le_bytes());
        local.extend_from_slice(&entry.comp_size.to_le_bytes());
        local.extend_from_slice(&entry.uncomp_size.to_le_bytes());
        local.extend_from_slice(&(name.len() as u16).to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes());
        writer.write_all(&local).map_err(|e| format!("write zip header {}: {e}", entry.name))?;
        writer.write_all(name).map_err(|e| format!("write zip name {}: {e}", entry.name))?;
        writer.write_all(&entry.data).map_err(|e| format!("write zip data {}: {e}", entry.name))?;
        let local_offset = u32::try_from(offset).map_err(|_| "archive exceeds 4 GiB limit".to_string())?;
        central.extend_from_slice(&0x02014b50u32.to_le_bytes());
        central.extend_from_slice(&0x031eu16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&entry.method.to_le_bytes());
        central.extend_from_slice(&entry.dos_time.to_le_bytes());
        central.extend_from_slice(&entry.dos_date.to_le_bytes());
        central.extend_from_slice(&entry.crc.to_le_bytes());
        central.extend_from_slice(&entry.comp_size.to_le_bytes());
        central.extend_from_slice(&entry.uncomp_size.to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0x81a40000u32.to_le_bytes());
        central.extend_from_slice(&local_offset.to_le_bytes());
        central.extend_from_slice(name);
        offset += 30u64 + name.len() as u64 + entry.data.len() as u64;
    }
    let central_offset = u32::try_from(offset).map_err(|_| "archive exceeds 4 GiB limit".to_string())?;
    let central_size = u32::try_from(central.len()).map_err(|_| "central directory exceeds 4 GiB".to_string())?;
    writer.write_all(&central).map_err(|e| format!("write central directory: {e}"))?;
    let mut eocd = Vec::with_capacity(22);
    eocd.extend_from_slice(&0x06054b50u32.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    eocd.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    eocd.extend_from_slice(&central_size.to_le_bytes());
    eocd.extend_from_slice(&central_offset.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    writer.write_all(&eocd).map_err(|e| format!("write EOCD: {e}"))?;
    writer.flush().map_err(|e| format!("flush zip: {e}"))?;
    writer.get_ref().sync_all().map_err(|e| format!("sync zip: {e}"))?;
    Ok(())
}

pub fn copy_file_sha(path: &Path, out: &mut impl Write) -> io::Result<u64> {
    let mut file = File::open(long_path(path))?;
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 { break; }
        out.write_all(&buffer[..n])?;
        total += n as u64;
    }
    Ok(total)
}

/// Incremental ZIP writer: keeps only the central directory in memory,
/// so compressed data can be written and dropped batch by batch.
pub struct ZipStreamWriter<W: Write> {
    writer: W,
    offset: u64,
    central: Vec<u8>,
    entries: usize,
    finished: bool,
}

impl<W: Write> ZipStreamWriter<W> {
    pub fn new(writer: W) -> Self {
        Self { writer, offset: 0, central: Vec::new(), entries: 0, finished: false }
    }

    pub fn add_prepared(&mut self, entry: &PreparedEntry) -> Result<(), String> {
        if self.finished {
            return Err("ZIP writer already finished".to_string());
        }
        if self.entries >= u16::MAX as usize {
            return Err("archive has more than 65535 entries".to_string());
        }
        validate_entry_name(&entry.name)?;
        let name = entry.name.as_bytes();
        if entry.comp_size != entry.data.len() as u32 {
            return Err(format!("size mismatch for {}", entry.name));
        }
        let mut local = Vec::with_capacity(30);
        local.extend_from_slice(&0x04034b50u32.to_le_bytes());
        local.extend_from_slice(&20u16.to_le_bytes());
        local.extend_from_slice(&0x0800u16.to_le_bytes());
        local.extend_from_slice(&entry.method.to_le_bytes());
        local.extend_from_slice(&entry.dos_time.to_le_bytes());
        local.extend_from_slice(&entry.dos_date.to_le_bytes());
        local.extend_from_slice(&entry.crc.to_le_bytes());
        local.extend_from_slice(&entry.comp_size.to_le_bytes());
        local.extend_from_slice(&entry.uncomp_size.to_le_bytes());
        local.extend_from_slice(&(name.len() as u16).to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes());
        self.writer.write_all(&local).map_err(|e| format!("write zip header {}: {e}", entry.name))?;
        self.writer.write_all(name).map_err(|e| format!("write zip name {}: {e}", entry.name))?;
        self.writer.write_all(&entry.data).map_err(|e| format!("write zip data {}: {e}", entry.name))?;
        let local_offset = u32::try_from(self.offset).map_err(|_| "archive exceeds 4 GiB limit".to_string())?;
        self.central.extend_from_slice(&0x02014b50u32.to_le_bytes());
        self.central.extend_from_slice(&0x031eu16.to_le_bytes());
        self.central.extend_from_slice(&20u16.to_le_bytes());
        self.central.extend_from_slice(&0x0800u16.to_le_bytes());
        self.central.extend_from_slice(&entry.method.to_le_bytes());
        self.central.extend_from_slice(&entry.dos_time.to_le_bytes());
        self.central.extend_from_slice(&entry.dos_date.to_le_bytes());
        self.central.extend_from_slice(&entry.crc.to_le_bytes());
        self.central.extend_from_slice(&entry.comp_size.to_le_bytes());
        self.central.extend_from_slice(&entry.uncomp_size.to_le_bytes());
        self.central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        self.central.extend_from_slice(&0u16.to_le_bytes());
        self.central.extend_from_slice(&0u16.to_le_bytes());
        self.central.extend_from_slice(&0u16.to_le_bytes());
        self.central.extend_from_slice(&0u16.to_le_bytes());
        self.central.extend_from_slice(&0x81a40000u32.to_le_bytes());
        self.central.extend_from_slice(&local_offset.to_le_bytes());
        self.central.extend_from_slice(name);
        self.offset += 30u64 + name.len() as u64 + entry.data.len() as u64;
        self.entries += 1;
        Ok(())
    }

    pub fn finish(mut self) -> Result<W, String> {
        if self.finished {
            return Err("ZIP writer already finished".to_string());
        }
        self.finished = true;
        let central_offset = u32::try_from(self.offset).map_err(|_| "archive exceeds 4 GiB limit".to_string())?;
        let central_size = u32::try_from(self.central.len()).map_err(|_| "central directory exceeds 4 GiB".to_string())?;
        self.writer.write_all(&self.central).map_err(|e| format!("write central directory: {e}"))?;
        let mut eocd = Vec::with_capacity(22);
        eocd.extend_from_slice(&0x06054b50u32.to_le_bytes());
        eocd.extend_from_slice(&0u16.to_le_bytes());
        eocd.extend_from_slice(&0u16.to_le_bytes());
        eocd.extend_from_slice(&(self.entries as u16).to_le_bytes());
        eocd.extend_from_slice(&(self.entries as u16).to_le_bytes());
        eocd.extend_from_slice(&central_size.to_le_bytes());
        eocd.extend_from_slice(&central_offset.to_le_bytes());
        eocd.extend_from_slice(&0u16.to_le_bytes());
        self.writer.write_all(&eocd).map_err(|e| format!("write EOCD: {e}"))?;
        self.writer.flush().map_err(|e| format!("flush zip: {e}"))?;
        Ok(self.writer)
    }
}
