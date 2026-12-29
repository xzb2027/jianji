#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! 简记 Tauri 后端：文本读写（编码/换行保真）、路径白名单、配置与崩溃快照、窗口几何与文件关联。
//!
//! 安全边界：前端经 IPC 调用的文件读写只接受本会话登记过的路径；会话路径集合与展示用的
//! 最近文件列表分开维护。数据保真：未修改保存时优先逐字节写回读取到的原始字节（有界 LRU
//! 缓存）；修改内容或切换编码/换行后按目标格式归一。

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use encoding_rs::{UTF_8, GBK};
use serde::{Deserialize, Serialize};
use tauri::{Manager, PhysicalPosition, PhysicalSize, Position, Size, WindowEvent};

mod workarea;
mod window_pos;
use window_pos::{sane_window_pos, window_visible_on_monitors};

// ===== 文本编码与换行 =====

/// 后端认可的全部编码标识（与前端 state.encoding 的取值一致）。
const ENCODINGS: &[&str] = &["utf-8", "utf-8-bom", "gbk", "utf-16le", "utf-16be"];
/// 后端认可的换行风格标识。
const NEWLINES: &[&str] = &["LF", "CRLF", "CR"];
const WORD_MODES: &[&str] = &["word", "char", "auto", "auto-char"];
const LANG_MODES: &[&str] = &["auto", "md", "text"];

/// 无法解码时的统一提示：宁可不打开，也不让乱码进入编辑器后被 Ctrl+S 写回覆盖原文。
const DECODE_FAILED_MESSAGE: &str = "无法识别或解码该文件（非 UTF-8 / GBK，或含非法 UTF-8 / UTF-16 字节），为避免保存时损坏原文件，已拒绝打开。请先用其他工具转为 UTF-8。";

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct FileInfo {
    path: String,
    /// 内部统一为 UTF-8 文本。换行按 `normalize_content` 的规则归一（主风格换行 → LF），
    /// 但 `newline == "CRLF"` 或 `"LF"` 时的 lone CR 属于数据，原样保留。
    content: String,
    /// utf-8 | utf-8-bom | gbk | utf-16le | utf-16be
    encoding: String,
    /// LF | CRLF | CR
    newline: String,
    size: u64,
    /// 文件修改时间（Unix 毫秒），保存前供前端比对是否被外部改动。
    #[serde(default)]
    mtime: u64,
}

/// 保存类命令只回传元数据：把整篇 content 再经 IPC 回传一遍会让每次保存的载荷翻倍，
/// 并在 WebView 里多解析一次全文。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct SaveResult {
    path: String,
    encoding: String,
    newline: String,
    size: u64,
    mtime: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
struct AppConfig {
    theme: String,
    font_family: String,
    font_size: i32,
    newline_default: String,
    encoding_default: String,
    word_mode: String,
    lang_mode: String,
    tab_size: i32,
    line_numbers: bool,
    auto_wrap: bool,
    snapshot_interval: i32,
    recent_limit: i32,
    recent_files: Vec<String>,
    last_file: String,
    window_state: WindowState,
    custom_editor_theme: String,
    custom_render_theme: String,
    #[serde(default)]
    follow_system: bool,
    /// 后端维护的会话路径集合：只由 open_file / save_as / 原生拖放 / 启动参数追加，
    /// 前端 write_config 不写它（沿用磁盘原值）。与展示用的 recent_files 解耦：后者可被
    /// 用户设为 0 条或被挤出，不能作为"崩溃恢复页签能否保存"的信任源。
    #[serde(default)]
    session_paths: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
// 缺字段的旧 window_state.json 用默认值补齐，不再整体解析失败。
#[serde(rename_all = "camelCase", default)]
struct WindowState {
    width: i32,
    height: i32,
    x: i32,
    y: i32,
    maximized: bool,
    /// 新记录用 `Some(true/false)` 明确标记 x/y 是否为合法位置（false 时 x/y 是占位 0）。
    /// 旧版本写的 window_state.json 没有该字段（None），恢复时退回旧的数值范围判据。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    has_pos: Option<bool>,
}

/// 判断字节流能否被无损解码；返回 `(编码标识, 文本)`，失败时编码为 `"decode-failed"`。
///
/// 顺序：UTF-8 BOM → UTF-32 BOM（明确拒绝）→ UTF-16LE/BE BOM → 严格 UTF-8 → GBK。
/// 带 BOM 的 UTF-8 与 UTF-16 都要求严格解码（非法序列、未配对代理项一律拒绝），
/// GBK 解码出现错误也拒绝，避免把乱码当成正文保存回去。
fn detect_and_decode(bytes: &[u8]) -> (String, String) {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        let (s, _, had_errors) = UTF_8.decode(rest);
        if had_errors {
            return ("decode-failed".into(), String::new());
        }
        return ("utf-8-bom".into(), s.into_owned());
    }
    // 先判 UTF-32 BOM，避免 FF FE 00 00 被误判成 UTF-16LE。
    if bytes.starts_with(&[0xFF, 0xFE, 0x00, 0x00]) || bytes.starts_with(&[0x00, 0x00, 0xFE, 0xFF]) {
        return ("decode-failed".into(), String::new());
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return match decode_utf16le(rest) {
            Some(s) => ("utf-16le".into(), s),
            None => ("decode-failed".into(), String::new()),
        };
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return match decode_utf16be(rest) {
            Some(s) => ("utf-16be".into(), s),
            None => ("decode-failed".into(), String::new()),
        };
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => ("utf-8".into(), s.to_string()),
        Err(_) => {
            let (s, _, had_errors) = GBK.decode(bytes);
            if had_errors {
                ("decode-failed".into(), String::new())
            } else {
                ("gbk".into(), s.into_owned())
            }
        }
    }
}

/// UTF-16LE 解码（不含 BOM）。奇数长度或未配对代理项返回 None（拒绝解码）：
/// 合法 UTF-16 文件不会有奇数长度，宁可拒绝打开也不静默丢掉最后一个字节。
fn decode_utf16le(bytes: &[u8]) -> Option<String> {
    if bytes.len() % 2 != 0 {
        return None;
    }
    let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    String::from_utf16(&units).ok()
}

/// UTF-16BE 解码（不含 BOM），规则同 `decode_utf16le`。
fn decode_utf16be(bytes: &[u8]) -> Option<String> {
    if bytes.len() % 2 != 0 {
        return None;
    }
    let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
    String::from_utf16(&units).ok()
}

fn encode_utf16le(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + s.len() * 2);
    out.extend_from_slice(&[0xFF, 0xFE]);
    for u in s.encode_utf16() {
        out.extend_from_slice(&u.to_le_bytes());
    }
    out
}

fn encode_utf16be(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + s.len() * 2);
    out.extend_from_slice(&[0xFE, 0xFF]);
    for u in s.encode_utf16() {
        out.extend_from_slice(&u.to_be_bytes());
    }
    out
}

/// 按出现次数判断主要换行风格；并列时优先 CRLF，其次 CR，否则 LF。
fn detect_newline(s: &str) -> String {
    let crlf = s.matches("\r\n").count();
    let lf = s.matches('\n').count() - crlf;
    let cr = s.matches('\r').count() - crlf;
    if crlf >= lf && crlf >= cr && crlf > 0 {
        "CRLF".to_string()
    } else if cr > lf && cr > 0 {
        "CR".to_string()
    } else {
        "LF".to_string()
    }
}

/// 读取归一：先把 CRLF 一律并成 LF；仅当主风格是 CR 时，才把剩余的 lone CR 也当作换行。
///
/// LF / CRLF 主风格里的 lone CR 视为数据保留（与 `apply_newline` 的契约一致）。
/// 对 CR 主风格含 CRLF 的文件，先并 CRLF 再并 lone CR，不会像旧实现那样把 CRLF 变成两个 LF
/// （打开就多出空行）。读取时的原始字节布局由 `BASELINE_CACHE` 记住，未修改保存时逐字节写回。
fn normalize_content(raw: &str, newline: &str) -> String {
    let lf = raw.replace("\r\n", "\n");
    if newline == "CR" {
        lf.replace('\r', "\n")
    } else {
        lf
    }
}

/// 写出归一：先把任何 CRLF 并成一个 LF（防止直接 IPC 传入 CRLF 被再套成 `\r\r\n`），
/// 再按目标风格把 LF 展开；**绝不**改写 lone CR —— 它属于用户数据。
///
/// 修改内容或切换换行风格后的保存都走这里；未修改的"原样保存"由读取基线逐字节写回，不经过它。
fn apply_newline(s: &str, newline: &str) -> String {
    let lf = s.replace("\r\n", "\n");
    match newline {
        "CRLF" => lf.replace('\n', "\r\n"),
        "CR" => lf.replace('\n', "\r"),
        _ => lf,
    }
}

/// 校验编码 / 换行标识是否在支持列表内；未知值明确报错，不静默按 UTF-8 / LF 处理。
fn validate_format(encoding: &str, newline: &str) -> Result<(), String> {
    if !ENCODINGS.contains(&encoding) {
        return Err(format!("不支持的编码: {}", encoding));
    }
    if !NEWLINES.contains(&newline) {
        return Err(format!("不支持的换行风格: {}", newline));
    }
    Ok(())
}

fn encode_text(s: &str, encoding: &str) -> Result<Vec<u8>, String> {
    match encoding {
        "utf-8" => Ok(s.as_bytes().to_vec()),
        "utf-8-bom" => {
            let mut out = Vec::with_capacity(s.len() + 3);
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            out.extend_from_slice(s.as_bytes());
            Ok(out)
        }
        "utf-16le" => Ok(encode_utf16le(s)),
        "utf-16be" => Ok(encode_utf16be(s)),
        "gbk" => {
            let (b, _, had_errors) = GBK.encode(s);
            // GBK 无法表示的字符（emoji、生僻字等）默认会被 WHATWG 编码器静默写成
            // "&#NNNN;" 字面文本——保存后内容被污染且难以察觉。这里改为明确报错。
            if had_errors {
                return Err("内容包含 GBK 无法表示的字符（如 emoji 或生僻字），请改用 UTF-8 编码保存".into());
            }
            Ok(b.into_owned())
        }
        _ => Err(format!("不支持的编码: {}", encoding)),
    }
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 返回文件的修改时间（Unix 毫秒）；不存在/异常返回 0。
fn file_mtime_ms(path: &Path) -> u64 {
    fs::metadata(path).map(|m| mtime_ms(&m)).unwrap_or(0)
}

// ===== 读取基线与原始布局缓存 =====
//
// 归一后的正文无法区分"CRLF 主风格里的 lone LF"与普通 LF，也区分不了 LF 主风格里混入的
// CRLF 与普通 LF；因此"打开 → 不改 → 保存"若只靠正文重编码，必然改变字节。
// 方案：read 时把原始字节按 path_key 放进有界 LRU；save 时仅当编码、换行风格都相同且
// "用同一套解码/归一函数从原始字节重新得到的内容"与当前 content 完全相等时，才写回原始字节。
// 任何内容修改、编码切换、换行风格切换都会 miss，走 `apply_newline` + `encode_text` 归一。
// 超过容量上限的文件（默认 32 MiB）不缓存，退化为普通归一保存；调用方不需要改协议。

/// 最多缓存多少个文件的读取基线。
const BASELINE_CACHE_MAX_ENTRIES: usize = 16;
/// 读取基线原始字节总量上限（32 MiB）；单文件超过该值不缓存。
const BASELINE_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone)]
struct BaselineEntry {
    key: String,
    raw: Arc<Vec<u8>>,
    encoding: String,
    newline: String,
    last_used: u64,
}

/// 读取基线 LRU。`entries` 很小（≤16），线性查找即可，不必引入额外依赖。
struct BaselineCache {
    entries: Vec<BaselineEntry>,
    bytes: usize,
    tick: u64,
    max_entries: usize,
    max_bytes: usize,
}

impl BaselineCache {
    fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self { entries: Vec::new(), bytes: 0, tick: 0, max_entries, max_bytes }
    }

    fn next_tick(&mut self) -> u64 {
        self.tick = self.tick.wrapping_add(1);
        self.tick
    }

    fn remove(&mut self, key: &str) {
        if let Some(i) = self.entries.iter().position(|e| e.key == key) {
            let e = self.entries.remove(i);
            self.bytes = self.bytes.saturating_sub(e.raw.len());
        }
    }

    /// 记录一份读取基线；同一路径的新基线覆盖旧的。超出容量上限的原始字节不缓存。
    fn put(&mut self, key: &str, raw: Arc<Vec<u8>>, encoding: &str, newline: &str) {
        self.remove(key);
        if self.max_entries == 0 || raw.len() > self.max_bytes {
            return;
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= self.max_entries
                || self.bytes.saturating_add(raw.len()) > self.max_bytes)
        {
            let victim = self
                .entries
                .iter()
                .enumerate()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(i, _)| i)
                .unwrap_or(0);
            let e = self.entries.remove(victim);
            self.bytes = self.bytes.saturating_sub(e.raw.len());
        }
        let tick = self.next_tick();
        self.bytes += raw.len();
        self.entries.push(BaselineEntry {
            key: key.to_string(),
            raw,
            encoding: encoding.to_string(),
            newline: newline.to_string(),
            last_used: tick,
        });
    }

    /// 按路径查基线：编码相同、换行风格相同，且由原始字节重新归一出的内容与 `content` 精确相等。
    /// 命中会刷新 LRU 时间戳并返回原始字节；否则返回 None（调用方走归一编码）。
    fn match_exact(&mut self, key: &str, content: &str, encoding: &str, newline: &str) -> Option<Arc<Vec<u8>>> {
        let idx = self.entries.iter().position(|e| e.key == key)?;
        if self.entries[idx].encoding != encoding || self.entries[idx].newline != newline {
            return None;
        }
        if !baseline_content_matches(&self.entries[idx].raw, newline, content) {
            return None;
        }
        let tick = self.next_tick();
        self.entries[idx].last_used = tick;
        Some(self.entries[idx].raw.clone())
    }

    /// 为"另存为"寻找唯一的原始布局候选：所有编码/换行相同且内容匹配的条目原始字节必须一致。
    /// 有多个不同布局的候选时无法判断来源，返回 None（按目标格式归一写）。
    fn match_unique(&mut self, content: &str, encoding: &str, newline: &str) -> Option<Arc<Vec<u8>>> {
        let mut found: Option<Arc<Vec<u8>>> = None;
        for e in &self.entries {
            if e.encoding != encoding || e.newline != newline || !baseline_content_matches(&e.raw, newline, content) {
                continue;
            }
            match &found {
                Some(prev) if prev.as_slice() != e.raw.as_slice() => return None,
                Some(_) => {}
                None => found = Some(e.raw.clone()),
            }
        }
        found
    }
}

/// 用同一套规则（解码 + 按该基线的主风格归一）重算内容，再与当前 content 精确比较。
fn baseline_content_matches(raw: &[u8], newline: &str, content: &str) -> bool {
    let (encoding, decoded) = detect_and_decode(raw);
    if !ENCODINGS.contains(&encoding.as_str()) {
        return false;
    }
    normalize_content(&decoded, newline) == content
}

static BASELINE_CACHE: OnceLock<Mutex<BaselineCache>> = OnceLock::new();

fn baseline_cache() -> &'static Mutex<BaselineCache> {
    BASELINE_CACHE.get_or_init(|| Mutex::new(BaselineCache::new(BASELINE_CACHE_MAX_ENTRIES, BASELINE_CACHE_MAX_BYTES)))
}

fn remember_baseline(key: &str, raw: Arc<Vec<u8>>, encoding: &str, newline: &str) {
    let mut cache = baseline_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.put(key, raw, encoding, newline);
}

// ===== 原子写入 =====

/// 进程内自增序号，与 pid、纳秒时间戳一起组成唯一临时名，杜绝同进程并发写同一目标撞名。
static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

/// 删除临时文件的最佳努力：Windows 上先清只读属性，否则只读文件删不掉。
fn cleanup_temp(tmp: &Path) {
    #[cfg(windows)]
    {
        if let Ok(m) = fs::metadata(tmp) {
            let mut p = m.permissions();
            p.set_readonly(false);
            let _ = fs::set_permissions(tmp, p);
        }
    }
    let _ = fs::remove_file(tmp);
}

/// 原子写入：先写同目录临时文件并 fsync，再 `rename` 替换目标。
///
/// 任何一步失败都清理临时文件并保留原文件：绝不用 `fs::write` / `fs::copy` 回退，
/// 那会先截断目标，中途崩溃就把原文件变成空文件。临时文件创建之后的每条失败路径都显式
/// 走 `cleanup_temp`（写失败、刷盘失败、rename 失败）。
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?;
        }
    }
    let base = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!(".{}.{}.{}.{}.tmp", base, std::process::id(), nonce, seq));

    let mut f = match fs::File::create(&tmp) {
        Ok(f) => f,
        Err(e) => return Err(format!("创建临时文件失败: {}", e)),
    };
    if let Err(e) = f.write_all(bytes) {
        drop(f);
        cleanup_temp(&tmp);
        return Err(format!("写入临时文件失败: {}", e));
    }
    if let Err(e) = f.sync_all() {
        drop(f);
        cleanup_temp(&tmp);
        return Err(format!("刷盘失败: {}", e));
    }
    drop(f);

    // Unix 上 fsync 目录项，确保 rename 本身落盘；Windows 的 File::sync_all 已覆盖。
    #[cfg(unix)]
    {
        if let Some(parent) = path.parent() {
            if let Ok(dir) = fs::File::open(parent) {
                let _ = dir.sync_all();
            }
        }
    }

    // rename 前把原文件权限复制到临时文件，避免替换后权限丢失。
    // Unix：复制 mode。Windows：绝不把目标的只读属性复制给 tmp——那样 rename 会失败，
    // 失败清理也会因只读失败而残留 .tmp。这里只清掉 tmp 的只读，rename 后目标即普通属性。
    if let Ok(meta) = fs::metadata(path) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(meta.permissions().mode()));
        }
        #[cfg(windows)]
        {
            let _ = meta;
            if let Ok(m) = fs::metadata(&tmp) {
                let mut perms = m.permissions();
                perms.set_readonly(false);
                let _ = fs::set_permissions(&tmp, perms);
            }
        }
    }

    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            // 失败路径无条件清理临时文件；原文件保持不动。
            cleanup_temp(&tmp);
            Err(format!("替换目标文件失败（原文件未改动）: {}", e))
        }
    }
}

// ===== 数据目录 =====
//
// 数据目录默认放在「程序所在文件夹/data」：安装版在安装目录，绿色版在本体目录，配置、快照、
// 渲染缓存、窗口状态都在这里，随程序走、便于备份。该目录不可写（如装进 Program Files 且以
// 普通用户运行）时回退到系统用户数据目录，保证功能不受影响。

/// 数据目录（进程内缓存一次解析结果）：避免每次 read/write_config 都 create_dir_all + 写探测
/// 文件——装进 Program Files 时会反复失败回退，部分杀软也会对频繁探测报警。
fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use std::sync::OnceLock;
    static CACHE: OnceLock<PathBuf> = OnceLock::new();
    if let Some(d) = CACHE.get() {
        return Ok(d.clone());
    }
    let resolved = resolve_data_dir(app)?;
    let _ = CACHE.set(resolved.clone()); // 首次竞争失败也无害，各方解析结果一致
    Ok(resolved)
}

fn resolve_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf()));
    if let Some(dir) = exe_dir {
        let data = dir.join("data");
        if fs::create_dir_all(&data).is_ok() {
            // 写权限探测：可写才使用，否则走回退目录。
            let probe = data.join(".write_test");
            if fs::write(&probe, b"").is_ok() {
                let _ = fs::remove_file(&probe);
                migrate_legacy_data(app, &data); // 首次使用新目录时迁移旧数据
                return Ok(data);
            }
        }
    }
    let dir = app.path().app_data_dir().map_err(|e| format!("获取数据目录失败: {}", e))?;
    fs::create_dir_all(&dir).ok();
    Ok(dir)
}

/// 旧版本把数据放在系统用户目录；首次改用程序目录 data 时把旧配置/快照搬过去，
/// 避免升级后设置与快照"丢失"（只在目标尚无 config.json 时执行一次）。
fn migrate_legacy_data(app: &tauri::AppHandle, target: &PathBuf) {
    if target.join("config.json").exists() {
        return;
    }
    let old = match app.path().app_data_dir() {
        Ok(p) => p,
        Err(_) => return,
    };
    if old == *target {
        return;
    }
    for name in ["config.json", "render_cache.md", "window_state.json"] {
        let (src, dst) = (old.join(name), target.join(name));
        if src.exists() && !dst.exists() {
            let _ = fs::copy(&src, &dst);
        }
    }
    let (src_snaps, dst_snaps) = (old.join("snapshots"), target.join("snapshots"));
    if src_snaps.exists() && !dst_snaps.exists() {
        if fs::create_dir_all(&dst_snaps).is_ok() {
            if let Ok(entries) = fs::read_dir(&src_snaps) {
                for e in entries.flatten() {
                    if e.path().is_file() {
                        let _ = fs::copy(e.path(), dst_snaps.join(e.file_name()));
                    }
                }
            }
        }
    }
}

fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("config.json"))
}

fn snapshot_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let d = data_dir(app)?.join("snapshots");
    fs::create_dir_all(&d).ok();
    Ok(d)
}

// ===== 路径与白名单 =====
//
// 纵深防御：read_path / save_file 只接受已登记的路径，挡住"文档内注入脚本静默任意读写"。
// 登记来源：命令行启动文件、最近文件、崩溃快照里的历史路径（bootstrap 时一次填充），
// 以及 open_file / save_as_file 对话框返回值与原生拖放（用户显式选择）。

static ALLOWED_PATHS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn allowed() -> &'static Mutex<HashSet<String>> {
    ALLOWED_PATHS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 纯词法规范化：消掉 `.` 与可回退的 `..`，不访问文件系统（不解析符号链接）。
/// Windows 下还会去掉普通路径段末尾的 `.` 与空格——Win32 打开文件时会忽略它们，
/// 不归一会让 `C:\a\b.` 与 `C:\a\b` 在白名单里被当成两个路径。
fn lexical_normalize(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                // 只有前一个组件是普通名字才可回退；绝对路径在根上忽略多余的 `..`。
                let last_is_normal = matches!(out.components().next_back(), Some(Component::Normal(_)));
                if last_is_normal {
                    out.pop();
                } else if !p.is_absolute() {
                    out.push(comp.as_os_str());
                }
            }
            Component::RootDir => {
                // Windows 下 Prefix 只是 `C:` / UNC 前缀，本身不带分隔符；根分隔符必须照常推入，
                // 否则 `C:\a\b\..\c` 会被写成盘符相对路径 `C:a\c`，既与 `C:\a\c` 混淆，
                // 也让 `..` 回退后的拼接结果与规范写法不一致（测试 path_key_equates_* 曾抓到此问题）。
                out.push(comp.as_os_str());
            }
            Component::Normal(os) => {
                #[cfg(windows)]
                {
                    let s = os.to_string_lossy();
                    let trimmed = s.trim_end_matches(|c| c == '.' || c == ' ');
                    if !trimmed.is_empty() && trimmed.len() < s.len() {
                        out.push(trimmed);
                        continue;
                    }
                }
                out.push(os);
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 白名单/读取基线共用的路径键：绝对化 → 词法规范化 → Windows 统一小写与反斜杠。
/// 同义的相对写法、`.`/`..`、大小写、斜杠方向、Windows 尾随点/空格都会得到同一个键。
fn path_key(p: &str) -> String {
    let pb = PathBuf::from(p);
    let abs = if pb.is_absolute() {
        pb
    } else {
        std::env::current_dir().unwrap_or_default().join(pb)
    };
    let norm = lexical_normalize(&abs);
    let s = norm.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        s.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s
    }
}

fn allow_path(p: &str) {
    if p.is_empty() {
        return;
    }
    if let Ok(mut s) = allowed().lock() {
        s.insert(path_key(p));
    }
}

fn is_allowed(p: &str) -> bool {
    let k = path_key(p);
    allowed().lock().map(|s| s.contains(&k)).unwrap_or(false)
}

/// 所有"前端可写、后端会信任为路径"的字段统一走这个过滤函数：只保留本会话已通过可信途径
/// （对话框 / 拖放 / 启动参数 / 最近文件）登记过的路径；空串不是有效路径，直接剔除。
fn filter_allowed_paths(paths: &mut Vec<String>) {
    paths.retain(|p| !p.is_empty() && is_allowed(p));
}

// config.json 的读-改-写串行锁：track_session_path 与 write_config 都是"读整份配置 → 改字段 →
// 整份写回"，无锁并发会丢失更新。window_state.json 是独立文件，不在此锁内。
static CONFIG_IO: Mutex<()> = Mutex::new(());

/// 快照写入 / 清理的串行锁：多窗口并发 write_snapshot 时，"写新快照 + 删旧快照"以及
/// cleanup_data / clear_snapshots 的"读目录 → 删除"必须互斥，否则可能删掉对方刚写的最新快照。
static SNAPSHOT_IO: Mutex<()> = Mutex::new(());
/// 快照文件名进程内自增序号，低精度时钟下也绝不撞名（与 WRITE_SEQ 同理）。
static SNAPSHOT_SEQ: AtomicU64 = AtomicU64::new(0);

/// 待处理拖放队列：原生 Drop 事件登记路径时入队，read_dropped 消费。
/// 语义从"依赖 Rust/JS 事件到达顺序"变为"队列里有才读得到，否则确定性拒绝"。
static PENDING_DROPS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

fn pending_drops() -> &'static Mutex<Vec<String>> {
    PENDING_DROPS.get_or_init(|| Mutex::new(Vec::new()))
}

/// 把可信路径追加进后端维护的 session_paths 并落盘。
///
/// 只有后端在可信入口（对话框 / 拖放 / 启动参数）调用它；注入脚本无法经 IPC 触达。
/// 上限 32 条，超出丢最旧；空路径忽略。落盘失败不影响主流程（仅影响下次崩溃恢复的信任面）。
fn track_session_path(app: &tauri::AppHandle, p: &str) {
    if p.is_empty() {
        return;
    }
    allow_path(p);
    let _io = CONFIG_IO.lock().unwrap_or_else(|e| e.into_inner());
    let k = path_key(p);
    let mut cfg = match read_config_from(app) {
        Ok(c) => c,
        Err(_) => return,
    };
    if let Some(i) = cfg.session_paths.iter().position(|x| path_key(x) == k) {
        cfg.session_paths.remove(i);
    }
    cfg.session_paths.push(p.to_string());
    while cfg.session_paths.len() > 32 {
        cfg.session_paths.remove(0);
    }
    if let Ok(s) = serde_json::to_string(&cfg) {
        if let Ok(cfgp) = config_path(app) {
            let _ = atomic_write(&cfgp, s.as_bytes());
        }
    }
}

/// 读取基线键：与白名单同口径（path_key），所以 `a\..\b` 与 `b` 命中同一份缓存。
fn baseline_key(path: &Path) -> String {
    path_key(&path.to_string_lossy())
}

// ===== 文件读写命令 =====

/// 打开文件大小上限。整文件读入 + 解码 + 归一 + IPC JSON + 前端 CodeMirror 文档，内存放大数倍；
/// 不设上限时打开几百 MB 的日志会把界面冻住并吃满内存。
const MAX_OPEN_BYTES: u64 = 100 * 1024 * 1024;

fn too_large_message(size: u64) -> String {
    format!(
        "文件过大（{:.1} MB），超过 {} MB 的打开上限",
        size as f64 / 1048576.0,
        MAX_OPEN_BYTES / 1048576
    )
}

/// 打开并解码文件，同时记录读取基线供未修改保存时逐字节写回。
///
/// 用同一个 `File` 句柄先取 metadata 再读内容（并以 `take(MAX_OPEN_BYTES + 1)` 兜底），
/// 避免"先查大小、再按路径重新打开"之间被替换/增长的 TOCTOU 尖峰。
fn read_file_info(path: &Path) -> Result<FileInfo, String> {
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(|e| format!("读取失败: {}", e))?;
    let meta = file.metadata().map_err(|e| format!("读取失败: {}", e))?;
    if meta.len() > MAX_OPEN_BYTES {
        return Err(too_large_message(meta.len()));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    let read_result = {
        let mut limited = (&mut file).take(MAX_OPEN_BYTES + 1);
        limited.read_to_end(&mut bytes)
    };
    read_result.map_err(|e| format!("读取失败: {}", e))?;
    if bytes.len() as u64 > MAX_OPEN_BYTES {
        return Err(too_large_message(bytes.len() as u64));
    }
    let size = bytes.len() as u64;
    let mtime = file.metadata().map(|m| mtime_ms(&m)).unwrap_or(0);
    let (encoding, raw) = detect_and_decode(&bytes);
    if encoding == "decode-failed" {
        return Err(DECODE_FAILED_MESSAGE.into());
    }
    let newline = detect_newline(&raw);
    let content = normalize_content(&raw, &newline);
    remember_baseline(&baseline_key(path), Arc::new(bytes), &encoding, &newline);
    Ok(FileInfo {
        path: path.to_string_lossy().to_string(),
        content,
        encoding,
        newline,
        size,
        mtime,
    })
}

/// 写文件并维护读取基线（save_file 与 save_as_file 共用）。
///
/// - 命中基线（同路径、同编码、同换行、内容与基线归一结果精确相等）→ 逐字节写回原始字节；
/// - 未命中 → `apply_newline` + `encode_text` 按目标格式归一；
/// - `search_unique`（另存为）在按目标路径未命中时，允许在缓存里找唯一匹配的原始布局；
/// - 写成功后把"实际写出的字节"记为新的基线：之后未修改再存会逐字节写回这份字节。
///   （旧布局基线因此被覆盖，切换编码/换行写出后再存不会回滚到旧布局。）
fn write_text_file(path: &Path, content: &str, encoding: &str, newline: &str, search_unique: bool) -> Result<u64, String> {
    validate_format(encoding, newline)?;
    let key = baseline_key(path);
    let cached = {
        let mut cache = baseline_cache().lock().unwrap_or_else(|e| e.into_inner());
        let exact = cache.match_exact(&key, content, encoding, newline);
        if exact.is_some() || !search_unique {
            exact
        } else {
            cache.match_unique(content, encoding, newline)
        }
    };
    enum Payload {
        Raw(Arc<Vec<u8>>),
        Encoded(Vec<u8>),
    }
    let payload = match cached {
        Some(raw) => Payload::Raw(raw),
        None => Payload::Encoded(encode_text(&apply_newline(content, newline), encoding)?),
    };
    let size = match &payload {
        Payload::Raw(raw) => raw.len(),
        Payload::Encoded(bytes) => bytes.len(),
    };
    let bytes: &[u8] = match &payload {
        Payload::Raw(raw) => raw.as_slice(),
        Payload::Encoded(bytes) => bytes.as_slice(),
    };
    atomic_write(path, bytes)?;
    let written = match payload {
        Payload::Raw(raw) => raw,
        Payload::Encoded(bytes) => Arc::new(bytes),
    };
    remember_baseline(&key, written, encoding, newline);
    Ok(size as u64)
}

#[tauri::command]
async fn open_file(app: tauri::AppHandle) -> Result<FileInfo, String> {
    // 阻塞式对话框与整文件读取都放进 blocking 池：对话框可能开几分钟，
    // 直接跑在异步运行时的工作线程上会把其它异步命令一起拖住。
    let path = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .add_filter("文本/Markdown", &["md", "markdown", "mdown", "txt", "log", "py", "ps1", "bat", "ini", "json"])
            .add_filter("所有文件", &["*"])
            .pick_file()
    })
    .await
    .map_err(|e| format!("打开对话框失败: {}", e))?
    .ok_or("未选择文件")?;
    let p = path.to_string_lossy().to_string();
    // 对话框打开既登记白名单，也纳入后端 session_paths，供崩溃恢复重建信任。
    track_session_path(&app, &p);
    tauri::async_runtime::spawn_blocking(move || read_file_info(&path))
        .await
        .map_err(|e| format!("读取失败: {}", e))?
}

#[tauri::command]
async fn read_path(app: tauri::AppHandle, path: String) -> Result<FileInfo, String> {
    if !is_allowed(&path) {
        return Err("拒绝读取未登记的路径（请通过「打开」或拖放文件）".into());
    }
    // 能走到这里说明路径已是白名单成员（bootstrap 时由 recent_files / launch / session_paths
    // 登记）。补记入 session_paths，覆盖"最近菜单打开""崩溃恢复重读"两个此前只登记内存
    // 白名单的入口，使下次崩溃仍能恢复保存能力。
    track_session_path(&app, &path);
    // 整文件读取 + 解码放进 blocking 池，与 open_file 一致，避免拖住异步运行时的工作线程。
    let p = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || read_file_info(&p))
        .await
        .map_err(|e| format!("读取失败: {}", e))?
}

/// 从启动参数里挑第一个真实存在的文件路径（用于双击文件 / 命令行带路径打开）。
fn launch_file_from<I: IntoIterator<Item = std::ffi::OsString>>(args: I) -> Option<String> {
    for arg in args {
        let lossy = arg.to_string_lossy();
        if lossy.starts_with('-') {
            continue;
        }
        let p = PathBuf::from(&arg);
        if p.is_file() {
            // 统一成绝对路径再交给前端/白名单，避免后续工作目录变化导致相对路径失效。
            let abs = if p.is_absolute() {
                p
            } else {
                std::env::current_dir().map(|d| d.join(&p)).unwrap_or(p)
            };
            return Some(abs.to_string_lossy().to_string());
        }
    }
    None
}

/// `args_os` 而不是 `args`：Windows 上非 UTF-8 参数会让 `args()` panic，`args_os` 不会。
fn launch_file() -> Option<String> {
    launch_file_from(std::env::args_os().skip(1))
}

#[tauri::command]
fn get_launch_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let f = launch_file();
    // 与 bootstrap 的启动参数分支保持一致：登记白名单并纳入 session_paths，
    // 否则走三次独立调用的兼容回退路径时，随后的 read_path 会被白名单拒绝。
    if let Some(p) = &f {
        track_session_path(&app, p);
    }
    Ok(f)
}

#[tauri::command]
async fn save_file(path: String, content: String, encoding: String, newline: String) -> Result<SaveResult, String> {
    // 只写已登记路径，防止注入脚本写进启动目录实现持久化。
    if !is_allowed(&path) {
        return Err("拒绝写入未登记的路径".into());
    }
    let p = PathBuf::from(&path);
    // 目标文件若为只读，明确拒绝保存，不静默清除只读属性突破保护标记。
    // 用户需自行去掉只读后再保存（另存为不受此限，save_as_file 走新路径）。
    if p.exists() {
        let ro = fs::metadata(&p).map(|m| m.permissions().readonly()).unwrap_or(false);
        if ro {
            return Err("目标文件为只读，已拒绝保存。请先在文件属性中取消只读后重试，或使用「另存为」。".into());
        }
    }
    // 编码 + 落盘放进 blocking 池，与 save_as_file 一致，避免大文件保存拖住异步工作线程。
    let p2 = p.clone();
    let enc = encoding.clone();
    let nl = newline.clone();
    let (size, mtime) = tauri::async_runtime::spawn_blocking(move || -> Result<(u64, u64), String> {
        let size = write_text_file(&p2, &content, &enc, &nl, false)?;
        Ok((size, file_mtime_ms(&p2)))
    })
    .await
    .map_err(|e| format!("保存失败: {}", e))??;
    Ok(SaveResult { path, encoding, newline, size, mtime })
}

#[tauri::command]
async fn save_as_file(
    app: tauri::AppHandle,
    content: String,
    encoding: String,
    newline: String,
    suggest_ext: Option<String>,
) -> Result<SaveResult, String> {
    let ext = suggest_ext.unwrap_or_else(|| "md".to_string()).trim().to_lowercase();
    // 支持脚本类新文件的默认扩展名与过滤器（仅影响新建保存对话框，不触碰文件关联）。
    let (filter_name, filter_ext): (&str, &str) = match ext.as_str() {
        "txt" => ("纯文本", "txt"),
        "py" => ("Python 脚本", "py"),
        "ps1" => ("PowerShell 脚本", "ps1"),
        "bat" => ("批处理", "bat"),
        "json" => ("JSON", "json"),
        "ini" => ("INI 配置", "ini"),
        "log" => ("日志", "log"),
        _ => ("Markdown", "md"),
    };
    let default_name = format!("未命名.{}", filter_ext);
    // 阻塞式对话框放进 blocking 池，避免长期占用异步运行时的工作线程。
    let path = tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_file_name(&default_name)
            .add_filter(filter_name, &[filter_ext])
            .add_filter("所有文件", &["*"])
            .save_file()
    })
    .await
    .map_err(|e| format!("保存对话框失败: {}", e))?
    .ok_or("未选择保存位置")?;
    // 另存覆盖只读目标也明确拒绝，与 save_file 语义一致：否则 atomic_write 在 Windows
    // 分支会静默突破只读保护标记。
    if path.exists() && fs::metadata(&path).map(|m| m.permissions().readonly()).unwrap_or(false) {
        return Err("目标文件为只读，无法覆盖。请换一个文件名，或先取消只读。".into());
    }
    let p = path.to_string_lossy().to_string();
    track_session_path(&app, &p);
    // 编码 + 落盘同样放进 blocking 池；另存为允许按唯一匹配复用读取时的原始布局。
    let (enc, nl) = (encoding.clone(), newline.clone());
    let (size, mtime) = tauri::async_runtime::spawn_blocking(move || -> Result<(u64, u64), String> {
        let size = write_text_file(&path, &content, &enc, &nl, true)?;
        Ok((size, file_mtime_ms(&path)))
    })
    .await
    .map_err(|e| format!("保存失败: {}", e))??;
    Ok(SaveResult { path: p, encoding, newline, size, mtime })
}

// ===== 导出（HTML / PDF） =====

/// 给保存对话框补上默认扩展名（用户手输的文件名没带扩展名时）。
fn ensure_ext(mut p: PathBuf, ext: &str) -> PathBuf {
    let has_ext = p.extension().map(|e| !e.is_empty()).unwrap_or(false);
    if !has_ext {
        let mut s = p.into_os_string();
        s.push(".");
        s.push(ext);
        p = PathBuf::from(s);
    }
    p
}

/// 保存对话框 + 只读检查（与 save_as_file 同一套语义）。
async fn pick_export_target(
    default_name: String,
    dir: Option<String>,
    filter_name: &'static str,
    filter_ext: &'static str,
    fallback_name: &'static str,
) -> Result<PathBuf, String> {
    let name = if default_name.trim().is_empty() { fallback_name.to_string() } else { default_name };
    let dir = dir.filter(|d| !d.is_empty() && Path::new(d).is_dir());
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dlg = rfd::FileDialog::new()
            .set_file_name(&name)
            .add_filter(filter_name, &[filter_ext]);
        if let Some(d) = dir {
            dlg = dlg.set_directory(d);
        }
        dlg.save_file()
    })
    .await
    .map_err(|e| format!("保存对话框失败: {}", e))?
    .ok_or("未选择保存位置")?;
    let target = ensure_ext(picked, filter_ext);
    if target.exists() && fs::metadata(&target).map(|m| m.permissions().readonly()).unwrap_or(false) {
        return Err("目标文件为只读，无法覆盖。请换一个文件名，或先取消只读。".into());
    }
    Ok(target)
}

/// 导出 HTML 网页：前端拼好完整单文件 HTML，这里只负责选位置并写入。
#[tauri::command]
async fn export_html(default_name: String, dir: Option<String>, html: String) -> Result<String, String> {
    let target = pick_export_target(default_name, dir, "HTML 网页", "html", "未命名.html").await?;
    let out = target.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        atomic_write(&target, html.as_bytes())
    })
    .await
    .map_err(|e| format!("导出失败: {}", e))??;
    Ok(out)
}

/// 把本地文件路径转成 file:/// URL（对非 ASCII、空格等按字节百分号编码）。
fn file_url(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let mut out = String::from("file:///");
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// 查找本机 Microsoft Edge（导出 PDF 用无头打印）。
fn find_msedge() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    for var in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(var) {
            if !base.is_empty() {
                candidates.push(Path::new(&base).join("Microsoft\\Edge\\Application\\msedge.exe"));
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// 导出 PDF：把单文件 HTML 写进临时文件，调用 Edge 无头打印成 PDF，再清理临时文件。
#[tauri::command]
async fn export_pdf(default_name: String, dir: Option<String>, html: String) -> Result<String, String> {
    let target = pick_export_target(default_name, dir, "PDF 文档", "pdf", "未命名.pdf").await?;
    let edge = find_msedge().ok_or("未找到 Microsoft Edge，无法导出 PDF；可改用「打印」或导出 HTML")?;
    let out = target.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let base = std::env::temp_dir().join(format!("mdnote-export-{}-{}", std::process::id(), stamp));
        let tmp_html = base.with_extension("html");
        let profile = base.with_extension("edge-profile");
        fs::write(&tmp_html, html.as_bytes()).map_err(|e| format!("写入临时文件失败: {}", e))?;
        let _ = fs::create_dir_all(&profile);
        // 目标已存在时先删掉：Edge 打印无法覆盖被占用/只读的文件，也让「是否生成成功」判据明确。
        if target.exists() {
            let _ = fs::remove_file(&target);
        }
        let url = file_url(&tmp_html);
        let mut cmd = std::process::Command::new(&edge);
        cmd.arg("--headless=new")
            .arg("--disable-gpu")
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--disable-extensions")
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("--no-pdf-header-footer")
            .arg("--print-to-pdf-no-header")
            .arg("--virtual-time-budget=2000")
            .arg(format!("--print-to-pdf={}", target.display()))
            .arg(&url);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| format!("启动 Edge 失败: {}", e))?;
        let mut finished = false;
        for _ in 0..300 {
            match child.try_wait() {
                Ok(Some(_)) => { finished = true; break; }
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(100)),
                Err(e) => return Err(format!("等待 Edge 失败: {}", e)),
            }
        }
        if !finished {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_file(&tmp_html);
        let _ = fs::remove_dir_all(&profile);
        if !finished {
            return Err("导出 PDF 超时（Edge 无头打印 30 秒未完成）".into());
        }
        let size = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        if size == 0 {
            return Err("Edge 未能生成 PDF，请重试或改用「打印」".into());
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("导出失败: {}", e))??;
    Ok(out)
}

#[tauri::command]
fn set_title(app: tauri::AppHandle, title: String) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.set_title(&title).map_err(|e| format!("设置标题失败: {}", e))?;
    }
    Ok(())
}

// ===== 外链打开 =====

/// 外链协议白名单：只放行 http/https/mailto/tel，拒绝 file:/javascript: 等。
///
/// 打开方式用 ShellExecuteW（Windows）/ open / xdg-open：URL 作为单个参数交给系统关联程序，
/// 不经过 shell 重新解析，& | < > % 与中文等合法 URL 字符不再有注入风险。仅拒绝控制字符：
/// 它们不可能出现在合法 URL 里，且可能干扰底层调用。
fn is_openable(u: &str) -> bool {
    let lower = u.to_ascii_lowercase();
    let scheme_ok = lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:");
    if !scheme_ok {
        return false;
    }
    !u.chars().any(|c| c.is_control())
}

/// 渲染视图的外链交给系统默认浏览器打开，绝不在应用 WebView 内导航。
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let u = url.trim();
    if !is_openable(u) {
        return Err("链接含不安全字符或协议，已拒绝打开".into());
    }
    #[cfg(windows)]
    {
        // 直接调 ShellExecuteW，不经过 cmd.exe：URL 作为单个参数交给系统关联程序，
        // 不存在 shell 重新解析，从根上消除 & | ^ 等字符的命令注入。
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: *mut std::ffi::c_void,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> *mut std::ffi::c_void;
        }
        let file: Vec<u16> = OsStr::new(u).encode_wide().chain(Some(0)).collect();
        let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let ret = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1, // SW_SHOWNORMAL
            )
        };
        // ShellExecuteW 返回值 > 32 表示成功；<= 32 是错误码。
        if ret as isize <= 32 {
            return Err(format!("打开浏览器失败（错误码 {}）", ret as isize));
        }
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(u)
            .spawn()
            .map_err(|e| format!("打开浏览器失败: {}", e))?;
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(u)
            .spawn()
            .map_err(|e| format!("打开浏览器失败: {}", e))?;
    }
    Ok(())
}

// ===== 配置 =====

/// 配置文件大小上限；超过视为损坏（备份后回退默认），避免异常文件一次读入巨量内存。
const MAX_CONFIG_BYTES: u64 = 4 * 1024 * 1024;
/// 自定义主题 CSS 的字段长度上限（字符边界安全截断）。
const MAX_THEME_FIELD_BYTES: usize = 64 * 1024;

fn default_config() -> AppConfig {
    AppConfig {
        theme: "yellow".into(),
        font_family: "Source Han Serif SC".into(),
        font_size: 14,
        newline_default: "LF".into(),
        encoding_default: "utf-8".into(),
        word_mode: "word".into(),
        lang_mode: "auto".into(),
        tab_size: 4,
        line_numbers: true,
        auto_wrap: true,
        snapshot_interval: 30,
        recent_limit: 10,
        recent_files: vec![],
        last_file: String::new(),
        session_paths: vec![],
        window_state: WindowState::default(),
        custom_editor_theme: String::new(),
        custom_render_theme: String::new(),
        follow_system: true, // 首次打开跟随系统，与前端默认一致
    }
}

fn truncate_to_bytes(s: &mut String, max_bytes: usize) {
    if s.len() <= max_bytes {
        return;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
}

/// 夹取/校验前端可写的配置字段：数值范围与前端 clamp 对齐，枚举值非法时回退默认，
/// 超长字符串截断，避免注入脚本写入极端值影响 UI / 快照预算 / 配置体积。
fn sanitize_config(c: &mut AppConfig) {
    c.recent_limit = c.recent_limit.clamp(0, 50);
    c.snapshot_interval = c.snapshot_interval.clamp(1, 3600);
    c.font_size = c.font_size.clamp(8, 72);
    c.tab_size = c.tab_size.clamp(1, 8);
    if !NEWLINES.contains(&c.newline_default.as_str()) {
        c.newline_default = "LF".into();
    }
    if !ENCODINGS.contains(&c.encoding_default.as_str()) {
        c.encoding_default = "utf-8".into();
    }
    if !WORD_MODES.contains(&c.word_mode.as_str()) {
        c.word_mode = "word".into();
    }
    if !LANG_MODES.contains(&c.lang_mode.as_str()) {
        c.lang_mode = "auto".into();
    }
    truncate_to_bytes(&mut c.theme, 64);
    truncate_to_bytes(&mut c.font_family, 256);
    truncate_to_bytes(&mut c.custom_editor_theme, MAX_THEME_FIELD_BYTES);
    truncate_to_bytes(&mut c.custom_render_theme, MAX_THEME_FIELD_BYTES);
    c.recent_files.truncate(50);
    c.session_paths.truncate(32);
    c.last_file.truncate(4096);
}

/// 配置损坏时把原文件改名为 `config.bad.json` 留作现场，避免下次写入静默覆盖。
fn backup_corrupt_config(path: &Path) {
    let bad = path.with_extension("bad.json");
    let _ = fs::rename(path, &bad);
}

/// 解析配置文本：用 `default_config()` 补齐缺失字段（含嵌套 windowState），未知字段忽略。
/// 类型不符或不是 JSON 对象时返回 None（调用方按损坏处理：备份 + 默认）。
fn parse_config_str(s: &str) -> Option<AppConfig> {
    let mut v: serde_json::Value = serde_json::from_str(s).ok()?;
    v.as_object_mut()?;
    let base = serde_json::to_value(default_config()).ok()?;
    if let (Some(obj), Some(def)) = (v.as_object_mut(), base.as_object()) {
        for (k, d) in def {
            if !obj.contains_key(k) {
                obj.insert(k.clone(), d.clone());
            }
        }
    }
    serde_json::from_value(v).ok()
}

/// 读配置文件（不依赖 Tauri AppHandle，方便单测）。
///
/// - 文件不存在 → 默认配置；
/// - 读失败且是内容非法（非 UTF-8）→ 备份 + 默认；其它 IO 错误（如权限）向上报错，
///   绝不用默认值悄悄覆盖原配置（尤其是 session_paths）；
/// - JSON 解析失败或文件超大 → 备份 + 默认。
fn read_config_file(path: &Path) -> Result<AppConfig, String> {
    if !path.exists() {
        return Ok(default_config());
    }
    let meta = fs::metadata(path).map_err(|e| format!("读取配置失败: {}", e))?;
    if meta.len() > MAX_CONFIG_BYTES {
        backup_corrupt_config(path);
        return Ok(default_config());
    }
    let s = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            backup_corrupt_config(path);
            return Ok(default_config());
        }
        Err(e) => return Err(format!("读取配置失败: {}", e)),
    };
    match parse_config_str(&s) {
        Some(c) => Ok(c),
        None => {
            backup_corrupt_config(path);
            Ok(default_config())
        }
    }
}

fn read_config_from(app: &tauri::AppHandle) -> Result<AppConfig, String> {
    let p = config_path(app)?;
    let mut c = read_config_file(&p)?;
    sanitize_config(&mut c);
    Ok(c)
}

#[tauri::command(async)]
fn read_config(app: tauri::AppHandle) -> Result<AppConfig, String> {
    read_config_from(&app)
}

#[tauri::command(async)]
fn write_config(app: tauri::AppHandle, mut config: AppConfig) -> Result<(), String> {
    // 与 track_session_path 共用 config.json 串行锁，避免丢失更新。
    let _io = CONFIG_IO.lock().unwrap_or_else(|e| e.into_inner());
    // session_paths 只由后端维护：忽略前端传值，沿用磁盘原值。
    // 读失败直接返回错误，绝不用空列表覆盖（否则一次瞬时读失败就清空整个会话信任链）。
    config.session_paths = read_config_from(&app)?.session_paths;
    // 截断 write_config → bootstrap 的路径注入链：recent_files / last_file 会被 bootstrap
    // 当作可信路径 allow_path，若前端可写任意值，注入脚本即可塞路径再 bootstrap 登记，
    // 绕过 read_path / save_file 的白名单门禁。这里只保留本会话已登记过的路径。
    filter_allowed_paths(&mut config.recent_files);
    if !config.last_file.is_empty() && !is_allowed(&config.last_file) {
        config.last_file.clear();
    }
    sanitize_config(&mut config);
    let p = config_path(&app)?;
    let s = serde_json::to_string_pretty(&config).map_err(|e| format!("序列化配置失败: {}", e))?;
    atomic_write(&p, s.as_bytes())
}

// ===== 崩溃快照 =====

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SnapshotDoc {
    path: String,
    encoding: String,
    newline: String,
    /// 内部 UTF-8 文本（换行与 FileInfo.content 同约定）。
    content: String,
    /// 未命名页签的默认扩展名（md / txt / py），崩溃恢复时用来保留页签类型。
    /// 序列化名为 defaultExt（camelCase）；旧快照没有该字段时为空串，前端按路径推断。
    #[serde(default)]
    default_ext: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    #[serde(default)]
    docs: Vec<SnapshotDoc>,
    // 兼容旧单文档格式的字段（旧快照没有 docs，前端按 path/content 读取）。
    #[serde(default)]
    path: String,
    #[serde(default)]
    encoding: String,
    #[serde(default)]
    newline: String,
    #[serde(default)]
    content: String,
    #[serde(default)]
    ts: u64,
}

/// 快照正文总量上限（UTF-16 码元，与前端 doc.length 预算同口径）。
const SNAPSHOT_TOTAL_MAX: usize = 64 * 1024 * 1024;
/// 最多保留最近几份快照。
const SNAPSHOT_KEEP: usize = 3;
/// 单份快照文件大小上限：读取时超过就直接跳过，不把超大/异常文件整个读进内存。
/// 64M 码元的正文 JSON 转义后可能到数百 MB，这里给足 256 MiB。
const MAX_SNAPSHOT_FILE_BYTES: u64 = 256 * 1024 * 1024;

/// 快照文件名：纳秒时间戳定宽 20 位、进程内序号定宽 10 位十六进制（与旧格式 `{:x}` 兼容解析）。
/// 定宽后按字典序即按 (时间, 序号) 排序；旧文件用 `snapshot_sort_key` 按数值重排，不受宽度影响。
fn snapshot_file_name(nanos: u128, seq: u64) -> String {
    format!("snap_{:020}_{:010x}.snap", nanos, seq)
}

/// 解析 `snap_<纳秒十进制>_<序号十六进制>.snap`；不符合命名约定的返回 None。
fn snapshot_sort_key(path: &Path) -> Option<(u128, u64)> {
    let name = path.file_name()?.to_str()?;
    let stem = name.strip_suffix(".snap")?;
    let mut parts = stem.split('_');
    if parts.next()? != "snap" {
        return None;
    }
    let nanos: u128 = parts.next()?.parse().ok()?;
    let seq = u64::from_str_radix(parts.next()?, 16).ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((nanos, seq))
}

/// 列出目录下的 `.snap` 普通文件，按 (纳秒, 序号) 数值升序排列（旧→新）。
/// 不符合命名约定的文件视为最旧；同键时按文件名兜底，保证全序。
fn snapshot_files(dir: &Path) -> Vec<PathBuf> {
    let mut snaps: Vec<PathBuf> = fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().map(|x| x == "snap").unwrap_or(false))
        .collect();
    snaps.sort_by(|a, b| {
        snapshot_sort_key(a)
            .cmp(&snapshot_sort_key(b))
            .then_with(|| a.file_name().cmp(&b.file_name()))
    });
    snaps
}

/// 只保留最近 `keep` 份快照（按数值排序，而不是文件名字典序），返回删除成功的数量。
fn prune_snapshots(dir: &Path, keep: usize) -> usize {
    let snaps = snapshot_files(dir);
    let mut removed = 0;
    if snaps.len() > keep {
        for p in &snaps[..snaps.len() - keep] {
            if fs::remove_file(p).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

#[tauri::command(async)]
fn write_snapshot(app: tauri::AppHandle, mut docs: Vec<SnapshotDoc>) -> Result<(), String> {
    // 快照 docs[].path 会被 bootstrap 当作可信路径登记：逐元素就地过滤，不可信路径降级为空
    // （未命名），正文原样保留。绝不能用 retain + zip——retain 会缩短数组，zip 再从下标 0
    // 配对会整体错位，把一个页签的 path 安到另一个页签上，恢复后保存会覆盖错文件。
    for d in docs.iter_mut() {
        if !d.path.is_empty() && !is_allowed(&d.path) {
            d.path.clear();
        }
    }
    let dir = snapshot_dir(&app)?;
    // 整个"写新快照 + 清理旧快照"段纳入互斥锁，杜绝并发互相删/覆盖。
    let _snap_io = SNAPSHOT_IO.lock().unwrap_or_else(|e| e.into_inner());
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let ts = now.as_secs();
    let nanos = now.as_nanos();
    // 纵深防御：前端已按总量上限筛选，这里再兜一层，避免异常调用把数据目录写爆。
    // 口径与前端一致（UTF-16 码元）：若按 UTF-8 字节计，中文 1 码元 = 3 字节会被误拒。
    let total: usize = docs.iter().map(|d| d.content.encode_utf16().count()).sum();
    if total > SNAPSHOT_TOTAL_MAX {
        return Err(format!("快照内容过大（{} MB），已跳过", total / 1048576));
    }
    let snap = Snapshot { docs, path: String::new(), encoding: String::new(), newline: String::new(), content: String::new(), ts };
    let json = serde_json::to_string(&snap).map_err(|e| format!("序列化快照失败: {}", e))?;
    let seq = SNAPSHOT_SEQ.fetch_add(1, Ordering::Relaxed);
    atomic_write(&dir.join(snapshot_file_name(nanos, seq)), json.as_bytes())?;
    prune_snapshots(&dir, SNAPSHOT_KEEP);
    Ok(())
}

/// 从已读取的字节解析快照；坏 JSON 返回 None。
fn parse_snapshot(bytes: &[u8]) -> Option<Snapshot> {
    let s = std::str::from_utf8(bytes).ok()?;
    serde_json::from_str::<Snapshot>(s).ok()
}

/// 读取单份快照文件，限制大小（先看 metadata，再以 `take(limit + 1)` 兜底避免读取中增长）。
fn read_snapshot_file(path: &Path, max_bytes: u64) -> Option<Snapshot> {
    use std::io::Read;
    let meta = fs::metadata(path).ok()?;
    if meta.len() > max_bytes {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    let mut limited = file.take(max_bytes.saturating_add(1));
    limited.read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    parse_snapshot(&buf)
}

/// 从最新往旧找可用快照：某份损坏/超大/写到一半时跳过它继续尝试更早的，而不是让整个
/// 崩溃恢复功能失效。`max_file_bytes` 作为单文件大小上限。
fn latest_snapshot_in(dir: &Path, max_file_bytes: u64) -> Option<Snapshot> {
    let snaps = snapshot_files(dir);
    for p in snaps.iter().rev() {
        if let Some(snap) = read_snapshot_file(p, max_file_bytes) {
            return Some(snap);
        }
    }
    None
}

fn latest_snapshot(app: &tauri::AppHandle) -> Result<Option<Snapshot>, String> {
    let dir = snapshot_dir(&app)?;
    Ok(latest_snapshot_in(&dir, MAX_SNAPSHOT_FILE_BYTES))
}

#[tauri::command(async)]
fn read_latest_snapshot(app: tauri::AppHandle) -> Result<Option<Snapshot>, String> {
    latest_snapshot(&app)
}

// ===== 启动引导 =====

/// 启动所需数据一次 IPC 拿齐：配置、启动文件、最近快照。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap {
    config: AppConfig,
    launch_file: Option<String>,
    snapshot: Option<Snapshot>,
}

/// 快照里的路径能否当作可信路径重新登记：空路径（未命名）恒可信；其余必须与后端维护的
/// session_paths、本次启动参数或 last_file 之一同键（path_key 口径：大小写/斜杠/`.`、`..` 归一）。
fn snapshot_path_trusted(p: &str, session_paths: &[String], launch: Option<&str>, last_file: &str) -> bool {
    if p.is_empty() {
        return true;
    }
    let k = path_key(p);
    session_paths.iter().any(|f| path_key(f) == k)
        || launch.map(|f| path_key(f) == k).unwrap_or(false)
        || (!last_file.is_empty() && path_key(last_file) == k)
}

#[tauri::command(async)]
fn bootstrap(app: tauri::AppHandle) -> Result<Bootstrap, String> {
    // 配置读失败不应让整个启动失败：回退默认配置，其余（启动文件、快照）照常恢复。
    let config = read_config_from(&app).unwrap_or_else(|_| default_config());
    let launch = launch_file();
    let snapshot = latest_snapshot(&app).unwrap_or(None);
    // 一次 IPC 内登记所有"已知可信路径"：命令行启动文件 + 最近文件 + 快照历史路径。
    // 启动参数文件（双击打开）在 allow_path 的同时持久化进 session_paths，
    // 否则本次会话崩溃恢复时虽靠 launch 判据能读，下次普通启动就不再信任它。
    if let Some(f) = &launch {
        allow_path(f);
        track_session_path(&app, f);
    }
    for f in &config.recent_files {
        allow_path(f);
    }
    if !config.last_file.is_empty() {
        allow_path(&config.last_file);
    }
    // 快照路径的信任源 = 后端维护的 session_paths ∪ 本次启动参数 ∪ last_file，
    // 与可配置的展示列表 recent_files 解耦：recent_limit=0 或列表被挤出都不影响崩溃恢复。
    if let Some(s) = &snapshot {
        if snapshot_path_trusted(&s.path, &config.session_paths, launch.as_deref(), &config.last_file) {
            if !s.path.is_empty() {
                allow_path(&s.path);
            }
        }
        for d in &s.docs {
            if snapshot_path_trusted(&d.path, &config.session_paths, launch.as_deref(), &config.last_file) {
                allow_path(&d.path);
            }
        }
    }
    Ok(Bootstrap { config, launch_file: launch, snapshot })
}

// ===== 拖放读取与 mtime 查询 =====

/// 拖放专用读取命令：消费"本次拖放队列"里的路径，而不是只查 is_allowed（那样与 read_path
/// 完全同构）。即使 JS 的 drag-drop 回调先于 Rust 登记到达，也会因队列里没有该项而确定性
/// 拒绝；先读成功再出队：读取失败不消耗队列项，用户重拖同一文件仍可成功。
#[tauri::command(async)]
fn read_dropped(path: String) -> Result<FileInfo, String> {
    let k = path_key(&path);
    let hit = pending_drops().lock().map(|q| q.iter().any(|x| *x == k)).unwrap_or(false);
    if !hit {
        return Err("没有待读取的拖放文件（请重新拖入）".into());
    }
    let info = read_file_info(&PathBuf::from(&path))?;
    if let Ok(mut q) = pending_drops().lock() {
        if let Some(i) = q.iter().position(|x| *x == k) {
            q.remove(i);
        }
    }
    Ok(info)
}

/// 保存前查询磁盘上文件的当前 mtime（毫秒），供前端比对是否被外部改动。
#[tauri::command(async)]
fn check_mtime(path: String) -> Result<u64, String> {
    if !is_allowed(&path) {
        return Err("拒绝访问未登记的路径".into());
    }
    Ok(file_mtime_ms(&PathBuf::from(&path)))
}

// ===== 数据清理 =====
//
// 只处理程序自身 data 目录内、明确白名单的缓存/临时文件。白名单逐文件删除，
// 绝不递归删目录、绝不碰 config.json / window_state.json 或任何用户笔记；
// 「预览占用」与「实际清理」共用同一份 cleanup_targets()，看到的集合永远一致。

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct DataUsage {
    files: usize,
    bytes: u64,
    snapshots: usize,
    caches: usize,
    temps: usize,
}

/// 本程序写临时文件用的命名约定：`.<name>.<pid>.<nonce>.<seq>.tmp`（见 `atomic_write`）。
fn is_tmp_name(name: &str) -> bool {
    name.starts_with('.') && name.ends_with(".tmp")
}

/// 5 分钟内写入的 tmp 视为可能正在被 atomic_write 使用，清理时跳过（否则保存会误报失败）。
fn tmp_is_fresh(p: &Path) -> bool {
    fs::metadata(p)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .map(|d| d.as_secs() < 300)
        .unwrap_or(false)
}

fn cleanup_targets(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    // 1) 崩溃快照：仅 snapshots 目录下的 .snap 普通文件（不递归、不删目录本身），
    //    以及其中遗留的过期 .tmp（异常中断留下的半成品）。
    if let Ok(entries) = fs::read_dir(dir.join("snapshots")) {
        for e in entries.flatten() {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(".snap") || (is_tmp_name(&name) && !tmp_is_fresh(&p)) {
                out.push(p);
            }
        }
    }
    // 2) data 根目录下本程序产生的缓存/探测/临时文件（精确白名单）。
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            let is_tmp = is_tmp_name(&name);
            if is_tmp && tmp_is_fresh(&p) {
                continue;
            }
            if name == "render_cache.md" || name == ".write_test" || is_tmp {
                out.push(p);
            }
        }
    }
    out
}

fn classify_target(p: &Path) -> &'static str {
    let name = p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    if name.ends_with(".snap") {
        "snapshot"
    } else if name == "render_cache.md" {
        "cache"
    } else {
        "temp"
    }
}

fn usage_add(u: &mut DataUsage, kind: &str, n: u64) {
    u.files += 1;
    u.bytes += n;
    match kind {
        "snapshot" => u.snapshots += 1,
        "cache" => u.caches += 1,
        _ => u.temps += 1,
    }
}

#[tauri::command(async)]
fn data_usage(app: tauri::AppHandle) -> Result<DataUsage, String> {
    let dir = data_dir(&app)?;
    let _snap_io = SNAPSHOT_IO.lock().unwrap_or_else(|e| e.into_inner());
    let mut u = DataUsage::default();
    for p in cleanup_targets(&dir) {
        let n = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        usage_add(&mut u, classify_target(&p), n);
    }
    Ok(u)
}

#[tauri::command(async)]
fn cleanup_data(app: tauri::AppHandle) -> Result<DataUsage, String> {
    let dir = data_dir(&app)?;
    let _snap_io = SNAPSHOT_IO.lock().unwrap_or_else(|e| e.into_inner());
    let mut u = DataUsage::default();
    for p in cleanup_targets(&dir) {
        let n = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        if fs::remove_file(&p).is_ok() {
            // 单个文件删除失败不影响其它项，也不计入释放量。
            usage_add(&mut u, classify_target(&p), n);
        }
    }
    Ok(u)
}

#[tauri::command(async)]
fn clear_snapshots(app: tauri::AppHandle) -> Result<(), String> {
    let dir = snapshot_dir(&app)?;
    let _snap_io = SNAPSHOT_IO.lock().unwrap_or_else(|e| e.into_inner());
    if let Ok(entries) = fs::read_dir(&dir) {
        for e in entries.flatten() {
            if e.path().extension().map(|x| x == "snap").unwrap_or(false) {
                fs::remove_file(e.path()).ok();
            }
        }
    }
    Ok(())
}

// ===== 窗口几何 =====
//
// 窗口大小/位置单独存 window_state.json，避免被前端保存主配置时覆盖。

fn window_state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("window_state.json"))
}

/// 当前所有显示器的物理矩形 `(x, y, width, height)`；允许负坐标（左侧/上方的副屏）。
fn monitor_rects(app: &tauri::AppHandle) -> Vec<(i32, i32, i32, i32)> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            (p.x, p.y, s.width as i32, s.height as i32)
        })
        .collect()
}

/// 主题 → 编辑器底色（与 styles.css 中各主题的 --c-*-editor-bg 保持一致）。
/// 只用于窗口亮出前 WebView 的兜底底色；未知/自定义主题回退默认护眼米黄。
fn theme_bg_rgb(theme: &str) -> (u8, u8, u8) {
    match theme {
        "white" => (0xff, 0xff, 0xff),
        "green" => (0xc9, 0xe6, 0xc3),
        "chinared" => (0xf6, 0xe6, 0xdc),
        "purple" => (0x1d, 0x19, 0x25),
        "black" => (0x0e, 0x0e, 0x11),
        "inkgreen" => (0x14, 0x20, 0x1a),
        _ => (0xf4, 0xed, 0xdb),
    }
}

/// 读取系统「应用使用浅色模式」开关（HKCU\...\Themes\Personalize\AppsUseLightTheme）。
/// 读不到时按浅色处理（与前端 prefers-color-scheme 的默认一致）。
fn system_prefers_dark() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize")
        .ok()
        .and_then(|k| k.get_value::<u32, _>("AppsUseLightTheme").ok())
        .map(|v| v == 0)
        .unwrap_or(false)
}

/// 本次启动「首帧前」应铺的窗口底色：按配置里的主题（跟随系统时查注册表）解析。
fn startup_background_rgb(app: &tauri::AppHandle) -> (u8, u8, u8) {
    let cfg = read_config_from(app).unwrap_or_else(|_| default_config());
    if cfg.follow_system {
        if system_prefers_dark() { (0x0e, 0x0e, 0x11) } else { (0xff, 0xff, 0xff) }
    } else {
        theme_bg_rgb(&cfg.theme)
    }
}

/// 启动时恢复窗口几何（显示时机由前端 frontend_ready 决定）；返回是否读到并应用了状态。
///
/// 位置只有在"落在某个当前显示器上、且标题栏有可抓取的可见部分"时才套用：既兼容负坐标副屏，
/// 也能在副屏被拔掉、多屏布局变化后安全退回系统默认位置，而不是把窗口放到屏幕外。
fn restore_window(app: &tauri::AppHandle) -> bool {
    // 先把 WebView 默认底色设成本次主题的编辑器底色：即使 1.5s 看门狗先于前端首帧亮窗，
    // 露出的也是主题底色而不是 WebView2 的默认白底（暗色主题不再闪白）。
    if let Some(win) = app.get_webview_window("main") {
        let (r, g, b) = startup_background_rgb(app);
        let _ = win.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
    }
    let p = match window_state_path(app) {
        Ok(p) => p,
        Err(_) => return false,
    };
    let s = match fs::read_to_string(&p) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let ws: WindowState = match serde_json::from_str(&s) {
        Ok(w) => w,
        Err(_) => return false,
    };
    let win = match app.get_webview_window("main") {
        Some(w) => w,
        None => return false,
    };
    if ws.width > 0 && ws.height > 0 {
        let _ = win.set_size(Size::Physical(PhysicalSize::new(ws.width as u32, ws.height as u32)));
    }
    // has_pos 为 Some(false) 表示保存时就不在可见范围内（占位 0,0），不恢复位置。
    // 旧文件没有该字段（None）时退回旧的数值范围判据，保持升级兼容。
    let recorded = ws.has_pos.unwrap_or(true);
    if recorded && sane_window_pos(ws.x, ws.y) {
        let stored = win.outer_size().ok().map(|s| (s.width as i32, s.height as i32)).unwrap_or((ws.width, ws.height));
        let (w, h) = (if stored.0 > 0 { stored.0 } else { 1200 }, if stored.1 > 0 { stored.1 } else { 800 });
        let monitors = monitor_rects(app);
        let visible = monitors.is_empty() || window_visible_on_monitors(ws.x, ws.y, w, h, &monitors);
        if visible {
            let _ = win.set_position(Position::Physical(PhysicalPosition::new(ws.x, ws.y)));
        }
    }
    if ws.maximized {
        let _ = win.maximize();
    }
    // 窗口创建时 visible:false，显示时机交给前端 frontend_ready（+1.5s 看门狗兜底）。
    true
}

// ===== 窗口显示与几何写入 =====

static WINDOW_SHOWN: AtomicBool = AtomicBool::new(false);
const WINDOW_SHOW_TIMEOUT_MS: u64 = 1500;
const WINDOW_SHOW_POLL_MS: u64 = 50;

/// 幂等显示主窗口：只亮一次（frontend_ready 与看门狗谁先到谁生效），不重建 WebView。
fn reveal_main_window(app: &tauri::AppHandle) {
    if WINDOW_SHOWN.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// 1.5 秒看门狗：前端首屏就绪回调没来（脚本异常等）时兜底显示窗口，保证窗口不会一直隐藏。
fn spawn_show_watchdog(app: &tauri::AppHandle) {
    let handle = app.clone();
    std::thread::spawn(move || {
        let step = std::time::Duration::from_millis(WINDOW_SHOW_POLL_MS);
        let mut waited = 0u64;
        while waited < WINDOW_SHOW_TIMEOUT_MS {
            if WINDOW_SHOWN.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(step);
            waited += WINDOW_SHOW_POLL_MS;
        }
        if !WINDOW_SHOWN.load(Ordering::SeqCst) {
            reveal_main_window(&handle);
        }
    });
}

/// 前端报告「首屏已用正确主题完成首次布局」。
#[tauri::command]
fn frontend_ready(app: tauri::AppHandle) {
    reveal_main_window(&app);
}

// 窗口几何写入的串行锁（值 = 已落盘的最大序号）。锁只保证互斥、不保证先后：后台节流写
// 可能晚于关闭前的同步写抢到锁，所以用单调序号丢弃更旧的写入，保证最终落盘的是最后采集的几何。
static WINDOW_WRITE_LOCK: Mutex<u64> = Mutex::new(0);
static WINDOW_SEQ: AtomicU64 = AtomicU64::new(0);

fn write_window_state(p: PathBuf, s: String, seq: u64) {
    let mut last = WINDOW_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if seq < *last {
        return; // 已有更新的几何落盘，丢弃这份旧的
    }
    *last = seq;
    let _ = atomic_write(&p, s.as_bytes());
}

/// 采集当前窗口几何（必须在主线程调用：窗口 API 会派发到主线程并等待结果）。
/// 返回「路径 + 已序列化内容 + 采集序号」，由调用方决定同步写还是丢到后台线程写。
/// 最小化时返回 None（不把 -32000 这类坐标写进去）；位置不在任何显示器可见范围内时
/// 记 has_pos=false 且 x/y 占位 0，下次启动只恢复尺寸不恢复位置。
fn window_state_to_write(app: &tauri::AppHandle) -> Option<(PathBuf, String, u64)> {
    let win = app.get_webview_window("main")?;
    if win.is_minimized().unwrap_or(false) {
        return None;
    }
    let size = win.inner_size().ok()?;
    let pos = win.outer_position().ok();
    let maximized = win.is_maximized().unwrap_or(false);
    let monitors = monitor_rects(app);
    let (sw, sh) = (size.width as i32, size.height as i32);
    let visible_pos = pos.filter(|p| {
        sane_window_pos(p.x, p.y)
            && (monitors.is_empty() || window_visible_on_monitors(p.x, p.y, sw, sh, &monitors))
    });
    let (x, y, has_pos) = match visible_pos {
        Some(p) => (p.x, p.y, true),
        None => (0, 0, false),
    };
    let ws = WindowState { width: sw, height: sh, x, y, maximized, has_pos: Some(has_pos) };
    let p = window_state_path(app).ok()?;
    let s = serde_json::to_string(&ws).ok()?;
    let seq = WINDOW_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    Some((p, s, seq))
}

/// 保存当前窗口几何（同步写盘：关闭前调用，保证进程退出前落盘）。
fn save_window(app: &tauri::AppHandle) {
    if let Some((p, s, seq)) = window_state_to_write(app) {
        write_window_state(p, s, seq);
    }
}

/// 拖动/缩放事件每秒可能触发上百次，这里做 2 秒节流；写盘（含 fsync）丢到后台线程，
/// 避免窗口事件回调卡住主线程。窗口销毁前由 force_close 同步再存一次，不丢最终状态。
fn save_window_throttled(app: &tauri::AppHandle) {
    use std::time::Instant;
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    {
        let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if last.map_or(false, |t| now.duration_since(t).as_secs() < 2) {
            return;
        }
        *last = Some(now);
    }
    if let Some((p, s, seq)) = window_state_to_write(app) {
        std::thread::spawn(move || write_window_state(p, s, seq));
    }
}

// ===== 文件关联 =====
//
// Windows 10/11 把真正的默认程序放在带哈希校验的 UserChoice 里，程序无法可靠地静默改写。
// 这里只做能被系统稳定接受的部分：注册 ProgID + 打开命令 + OpenWithProgids，让简记出现在
// 「打开方式」列表里；只登记纯文档类扩展名（不再劫持 py / ps1 / bat / ini / json 等由其他
// 程序主导的类型），并提供 restore_file_associations() 撤销简记写入的全部关联痕迹。

const ASSOC_PROGID: &str = "MDNote2.File";
/// 只关联文档类文件，不再劫持由其他程序主导的系统/脚本文件类型。
const ASSOC_EXTS: &[&str] = &["md", "markdown", "mdown", "txt", "log"];
/// 旧版本曾错误纳入的类型；恢复关联时必须一并清理这些历史残留。
const LEGACY_ASSOC_EXTS: &[&str] = &["py", "ps1", "bat", "ini", "json"];

#[cfg(windows)]
fn register_file_associations() -> Result<String, String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let exe = std::env::current_exe()
        .map_err(|e| format!("获取程序路径失败: {}", e))?
        .to_string_lossy()
        .to_string();
    let open_cmd = format!("\"{}\" \"%1\"", exe);
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    // ProgID 描述、图标、打开命令
    let (prog, _) = hkcu
        .create_subkey("Software\\Classes\\MDNote2.File")
        .map_err(|e| format!("注册 ProgID 失败: {}", e))?;
    prog.set_value("", &"简记 文档".to_string()).ok();
    let (icon, _) = prog.create_subkey("DefaultIcon").map_err(|e| format!("注册图标失败: {}", e))?;
    icon.set_value("", &format!("\"{}\",0", exe)).ok();
    let (cmd, _) = prog
        .create_subkey("shell\\open\\command")
        .map_err(|e| format!("注册打开命令失败: {}", e))?;
    cmd.set_value("", &open_cmd).map_err(|e| format!("写入打开命令失败: {}", e))?;

    // 让简记出现在各扩展名的「打开方式」候选里
    for ext in ASSOC_EXTS {
        let path = format!("Software\\Classes\\.{}\\OpenWithProgids", ext);
        let (key, _) = hkcu.create_subkey(&path).map_err(|e| format!("注册 .{} 失败: {}", ext, e))?;
        key.set_value(ASSOC_PROGID, &"".to_string())
            .map_err(|e| format!("写入 .{} 失败: {}", ext, e))?;
    }
    // 通知资源管理器立即刷新，否则「打开方式」列表可能要重启资源管理器才更新。
    notify_assoc_changed();

    Ok(format!("已注册 {} 种文件类型的打开方式", ASSOC_EXTS.len()))
}

/// 通知资源管理器文件关联已变化，立即刷新图标与「打开方式」列表。
/// Win32 签名：`void SHChangeNotify(LONG wEventId, UINT uFlags, LPCVOID dwItem1, LPCVOID dwItem2)`。
#[cfg(windows)]
fn notify_assoc_changed() {
    #[link(name = "shell32")]
    extern "system" {
        fn SHChangeNotify(w_event_id: i32, u_flags: u32, item1: *const std::ffi::c_void, item2: *const std::ffi::c_void);
    }
    const SHCNE_ASSOCCHANGED: i32 = 0x0800_0000;
    const SHCNF_IDLIST: u32 = 0x0000;
    unsafe {
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, std::ptr::null(), std::ptr::null());
    }
}

/// 清除简记写入的全部文件关联痕迹，让文件类型恢复系统默认绑定。处理四类残留：
/// 1) ProgID（HKCU\Software\Classes\MDNote2.File）整棵删除；
/// 2) HKCU\Software\Classes\.ext\OpenWithProgids 里我们写入的候选值；
/// 3) 若 UserChoice 指向简记，删除该键（Windows 会检测到并回退到系统默认程序）；
/// 4) Explorer 的 FileExts\.ext 下 OpenWithProgids / OpenWith 里的简记条目。
#[cfg(windows)]
fn restore_file_associations() -> Result<String, String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS, KEY_READ, KEY_SET_VALUE};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    // 1) 删除 ProgID 整棵子树（包含 DefaultIcon、shell\open\command）
    hkcu.delete_subkey_all("Software\\Classes\\MDNote2.File").ok();

    let mut restored = 0usize;
    let mut blocked = 0usize;
    // 同时覆盖当前类型与旧版本遗留类型，确保升级后也能彻底清理
    for ext in ASSOC_EXTS.iter().chain(LEGACY_ASSOC_EXTS.iter()) {
        // 2) 标准候选位置
        let classes_owp = format!("Software\\Classes\\.{}\\OpenWithProgids", ext);
        if let Ok(key) = hkcu.open_subkey_with_flags(&classes_owp, KEY_SET_VALUE) {
            key.delete_value(ASSOC_PROGID).ok();
        }

        let file_exts = format!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.{}", ext);
        if let Ok(fe) = hkcu.open_subkey_with_flags(&file_exts, KEY_ALL_ACCESS) {
            // 3) 删除指向简记的 UserChoice，让系统恢复默认关联
            let mut is_ours = false;
            if let Ok(uc) = fe.open_subkey_with_flags("UserChoice", KEY_READ) {
                let progid: String = uc.get_value("ProgId").unwrap_or_default();
                is_ours = progid.eq_ignore_ascii_case(ASSOC_PROGID);
            }
            if is_ours {
                if fe.delete_subkey("UserChoice").is_ok() {
                    restored += 1;
                } else {
                    blocked += 1; // 系统拒绝删除时如实告知，避免误报已恢复
                }
            }

            // 4a) Explorer 侧候选列表
            if let Ok(owp) = fe.open_subkey_with_flags("OpenWithProgids", KEY_SET_VALUE) {
                owp.delete_value(ASSOC_PROGID).ok();
            }

            // 4b) 「打开方式」历史列表里的简记项（子键名通常是 exe 名）
            if let Ok(ow) = fe.open_subkey_with_flags("OpenWith", KEY_ALL_ACCESS) {
                let names: Vec<String> = ow.enum_keys().filter_map(Result::ok).collect();
                for name in names {
                    let hit = ow
                        .open_subkey(&name)
                        .ok()
                        .and_then(|sk| {
                            let v: String = sk.get_value("").ok()?;
                            Some(v.contains("简记") || v.contains("MDNote2") || v.contains("mdnote"))
                        })
                        .unwrap_or(false);
                    if hit || name.contains("简记") || name.contains("MDNote2") || name.contains("mdnote") {
                        ow.delete_subkey(&name).ok();
                    }
                }
            }
        }
    }

    notify_assoc_changed();
    match (restored, blocked) {
        (0, 0) => Ok("已清除简记的文件关联，文件类型已回到系统默认".to_string()),
        (r, 0) => Ok(format!("已清除简记的文件关联，恢复 {} 种文件类型的默认打开方式", r)),
        (r, b) => Ok(format!(
            "已恢复 {} 种文件类型；另有 {} 种被系统保护，可再次点击「恢复系统默认」重试",
            r, b
        )),
    }
}

#[cfg(not(windows))]
fn restore_file_associations() -> Result<String, String> {
    Ok("当前系统不是 Windows，无需恢复文件关联".to_string())
}

/// 把当前可执行文件注册为文档类扩展名的候选打开程序。
#[tauri::command(async)]
fn set_file_associations() -> Result<String, String> {
    #[cfg(windows)]
    {
        register_file_associations()
    }
    #[cfg(not(windows))]
    {
        Ok("当前系统不是 Windows，无需设置文件关联".to_string())
    }
}

/// 恢复系统默认打开方式（供设置界面调用）。
#[tauri::command(async)]
fn reset_file_associations() -> Result<String, String> {
    restore_file_associations()
}

/// 强制关闭窗口（前端保存流程完成后调用，绕开前端 destroy 权限限制）。
#[tauri::command]
fn force_close(app: tauri::AppHandle) {
    // 关闭前同步保存一次窗口几何：补上"退出前 2 秒内拖动"被节流吞掉的最后状态。
    // 此时窗口尚未销毁，save_window 还能拿到有效 handle。
    save_window(&app);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.destroy();
    }
}

// ===== 字体枚举 =====

/// 字体名是否属于可显示中文的字体：名字含中日韩汉字，或属于常见中文字体的英文别名。
/// 用于把纯英文字体（Arial / Consolas / Calibri …）从字体下拉里过滤掉。
fn is_chinese_font(name: &str) -> bool {
    // 1) 名字里直接带汉字（宋体 / 微软雅黑 / 思源宋体 …）
    if name.chars().any(|c| {
        ('\u{4E00}'..='\u{9FFF}').contains(&c)      // CJK 统一汉字
            || ('\u{3400}'..='\u{4DBF}').contains(&c) // CJK 扩展 A
            || ('\u{F900}'..='\u{FAFF}').contains(&c) // CJK 兼容表意文字
    }) {
        return true;
    }
    // 2) 不带汉字但确实是中文字体的英文别名
    let low = name.to_ascii_lowercase();
    const CN_ALIASES: &[&str] = &[
        "microsoft yahei",
        "yahei",
        "simsun",
        "simhei",
        "simkai",
        "simfang",
        "dengxian",
        "kaiti",
        "fangsong",
        "source han",
        "noto sans cjk",
        "noto serif cjk",
        "noto sans sc",
        "noto serif sc",
        "wenquanyi",
        "microsoft jhenghei",
        "mingliu",
        "pmingliu",
    ];
    CN_ALIASES.iter().any(|a| low.contains(a))
}

/// 枚举系统已安装的中文字体（供设置面板字体下拉使用）：从 Windows 注册表字体键读取，
/// 去掉 "(TrueType)" 等后缀，去重排序；读取失败/为空时给出常见中文字体保底。
#[tauri::command(async)]
fn list_system_fonts() -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        use winreg::RegKey;
        const FONT_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts";
        let mut set = std::collections::BTreeSet::new();
        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            if let Ok(key) = RegKey::predef(root).open_subkey(FONT_KEY) {
                for item in key.enum_values() {
                    if let Ok((name, _)) = item {
                        // 去掉尾部的 "(TrueType)" / "(OpenType)" 等标记
                        let clean = match name.rfind('(') {
                            Some(i) if name.trim_end().ends_with(')') => name[..i].trim().to_string(),
                            _ => name.trim().to_string(),
                        };
                        if !clean.is_empty() && is_chinese_font(&clean) {
                            set.insert(clean);
                        }
                    }
                }
            }
        }
        // 保底：即便注册表读取失败也给出常见中文字体
        if set.is_empty() {
            for f in ["Microsoft YaHei", "SimSun", "宋体", "微软雅黑", "黑体", "楷体", "Source Han Serif SC"] {
                set.insert(f.to_string());
            }
        }
        Ok(set.into_iter().collect())
    }
    #[cfg(not(windows))]
    {
        Ok(vec![])
    }
}

// ===== 应用入口 =====

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // 先摆好位置/尺寸（窗口仍是隐藏的），再交给前端决定何时显示。
            let restored = restore_window(app.handle());
            spawn_show_watchdog(app.handle());
            // 首次启动或无有效状态时在工作区内居中；旧状态超出工作区时自动收口
            if let Some(win) = app.get_webview_window("main") {
                workarea::fit_window_to_work_area(&win, !restored);
            }
            // 窗口拖动/缩放/关闭时保存几何
            if let Some(win) = app.get_webview_window("main") {
                let handle = app.handle().clone();
                win.on_window_event(move |event| match event {
                    // 原生拖放是用户显式操作，在 Rust 侧直接登记路径，不经前端可调用命令，
                    // 杜绝注入脚本绕过白名单。
                    WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                        for p in paths {
                            let s = p.to_string_lossy().to_string();
                            allow_path(&s);
                            // 拖放文件持久化进 session_paths，否则拖放打开的文件崩溃恢复后无法保存。
                            track_session_path(&handle, &s);
                            // 入队去重 + 封顶 64：一次拖多文件不重复入队，也避免拖入较多文件时
                            // 前几项被挤出、前端按序读取时报"没有待读取的拖放文件"。
                            if let Ok(mut q) = pending_drops().lock() {
                                let k = path_key(&s);
                                if let Some(i) = q.iter().position(|x| *x == k) {
                                    q.remove(i);
                                }
                                q.push(k);
                                while q.len() > 64 {
                                    q.remove(0);
                                }
                            }
                        }
                    }
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => save_window_throttled(&handle),
                    // Destroyed 时窗口已销毁，get_webview_window("main") 返回 None，不能再存几何；
                    // 最终几何由 2 秒节流 + 关闭前 force_close 的同步保存保证。
                    _ => {}
                });
                // 链接导航拦截在前端渲染视图统一 preventDefault，外链交 open_external 命令
                // 用系统浏览器打开；tauri.conf.json 另以 CSP script-src 'self' 兜底。
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_file,
            read_path,
            get_launch_file,
            save_file,
            save_as_file,
            export_html,
            export_pdf,
            set_title,
            open_external,
            read_config,
            write_config,
            write_snapshot,
            read_latest_snapshot,
            clear_snapshots,
            data_usage,
            cleanup_data,
            force_close,
            set_file_associations,
            reset_file_associations,
            list_system_fonts,
            frontend_ready,
            bootstrap,
            read_dropped,
            check_mtime
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}


// ===== 单元测试 =====
//
// 运行：在 src-tauri 下 `cargo test --locked`（工具链与筛选参数见 tests/rust/run-tests.ps1）。
// 涉及读取基线（BASELINE_CACHE 是进程级全局状态、容量 16 条）的测试用 `roundtrip_guard`
// 串行化，避免并行测试互相挤出缓存条目造成偶发失败。

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    static TEMP_SEQ: AtomicU32 = AtomicU32::new(0);

    /// 读取基线相关测试的进程内串行锁（只影响本测试二进制内的线程）。
    fn roundtrip_guard() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 测试用临时目录，Drop 时清理。
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> TempDir {
            let n = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!("mdnote2-test-{}-{}-{}", tag, std::process::id(), n));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            TempDir { path }
        }

        fn join(&self, name: &str) -> PathBuf {
            self.path.join(name)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn read_bytes(p: &Path) -> Vec<u8> {
        fs::read(p).unwrap()
    }

    // ---------- 解码 ----------

    #[test]
    fn decode_utf8_plain_bom_and_empty() {
        assert_eq!(detect_and_decode(b""), ("utf-8".to_string(), String::new()));
        assert_eq!(
            detect_and_decode("abc中文\r\n".as_bytes()),
            ("utf-8".to_string(), "abc中文\r\n".to_string())
        );
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice("abc中文".as_bytes());
        assert_eq!(detect_and_decode(&bom), ("utf-8-bom".to_string(), "abc中文".to_string()));
        assert_eq!(detect_and_decode(&[0xEF, 0xBB, 0xBF]), ("utf-8-bom".to_string(), String::new()));
    }

    #[test]
    fn decode_gbk_only_when_not_valid_utf8() {
        let gbk = GBK.encode("你好\r\n").0.into_owned();
        assert_eq!(detect_and_decode(&gbk), ("gbk".to_string(), "你好\r\n".to_string()));
        // 纯 ASCII 必须仍判 UTF-8，不能被 GBK 抢走
        assert_eq!(detect_and_decode(b"hello"), ("utf-8".to_string(), "hello".to_string()));
    }

    #[test]
    fn decode_utf16_both_endians() {
        let le = encode_utf16le("A中\n");
        assert_eq!(detect_and_decode(&le), ("utf-16le".to_string(), "A中\n".to_string()));
        let be = encode_utf16be("A中\n");
        assert_eq!(detect_and_decode(&be), ("utf-16be".to_string(), "A中\n".to_string()));
        // 代理对（emoji）也能无损往返
        let emoji = encode_utf16le("x😀y");
        assert_eq!(detect_and_decode(&emoji), ("utf-16le".to_string(), "x😀y".to_string()));
    }

    #[test]
    fn decode_rejects_invalid_and_never_guesses() {
        // UTF-32LE BOM 必须明确拒绝，不能当 UTF-16LE
        assert_eq!(detect_and_decode(&[0xFF, 0xFE, 0x00, 0x00, 0x41, 0x00]).0, "decode-failed");
        // UTF-8 BOM 后面跟非法 UTF-8
        assert_eq!(detect_and_decode(&[0xEF, 0xBB, 0xBF, 0xFF]).0, "decode-failed");
        // 未配对高代理（LE / BE）
        assert_eq!(detect_and_decode(&[0xFF, 0xFE, 0x00, 0xD8]).0, "decode-failed");
        assert_eq!(detect_and_decode(&[0xFE, 0xFF, 0xD8, 0x00]).0, "decode-failed");
        // UTF-16 奇数长度：拒绝，不再静默丢尾字节
        assert_eq!(detect_and_decode(&[0xFF, 0xFE, 0x41]).0, "decode-failed");
        assert_eq!(detect_and_decode(&[0xFE, 0xFF, 0x00, 0x41, 0x00]).0, "decode-failed");
        // 不完整的 GBK 双字节序列
        assert_eq!(detect_and_decode(&[0x81]).0, "decode-failed");
    }

    // ---------- 换行 ----------

    #[test]
    fn detect_newline_majority_and_ties() {
        assert_eq!(detect_newline(""), "LF");
        assert_eq!(detect_newline("abc"), "LF");
        assert_eq!(detect_newline("a\nb\n"), "LF");
        assert_eq!(detect_newline("a\r\nb\r\n"), "CRLF");
        assert_eq!(detect_newline("a\rb\rc"), "CR");
        assert_eq!(detect_newline("a\r\nb\n"), "CRLF"); // CRLF 与 LF 并列 → CRLF
        assert_eq!(detect_newline("a\nb\r"), "LF"); // LF 与 CR 并列 → LF
        assert_eq!(detect_newline("a\rb\r\n"), "CRLF"); // CRLF 与 CR 并列 → CRLF
        assert_eq!(detect_newline("a\r\nb\rc\rd\r"), "CR"); // CR 严格多于 CRLF
    }

    #[test]
    fn normalize_mixed_crlf_and_lf() {
        // CRLF 主风格 + lone LF
        let raw = "a\r\nb\nc\r\n";
        assert_eq!(detect_newline(raw), "CRLF");
        assert_eq!(normalize_content(raw, "CRLF"), "a\nb\nc\n");
        assert_eq!(apply_newline("a\nb\nc\n", "CRLF"), "a\r\nb\r\nc\r\n");

        // LF 主风格 + CRLF
        let raw = "a\nb\r\nc\n";
        assert_eq!(detect_newline(raw), "LF");
        assert_eq!(normalize_content(raw, "LF"), "a\nb\nc\n");
        assert_eq!(apply_newline("a\nb\nc\n", "LF"), "a\nb\nc\n");
    }

    #[test]
    fn normalize_cr_primary_contains_crlf_without_doubling() {
        let raw = "a\r\nb\rc\rd\r";
        assert_eq!(detect_newline(raw), "CR");
        let norm = normalize_content(raw, "CR");
        assert_eq!(norm, "a\nb\nc\nd\n"); // 旧实现会得到 "a\n\nb\nc\nd\n"（CRLF 被拆成两个换行）
        assert!(!norm.contains('\r'));
        assert_eq!(apply_newline(&norm, "CR"), "a\rb\rc\rd\r");
        // 读取归一必须幂等（用同一主风格再归一一次）
        assert_eq!(normalize_content(&norm, "CR"), norm);
    }

    #[test]
    fn lone_cr_is_preserved_in_lf_and_crlf_styles() {
        // LF 主风格里的 lone CR 是数据
        let raw = "a\rb\nc\n";
        assert_eq!(detect_newline(raw), "LF");
        let norm = normalize_content(raw, "LF");
        assert_eq!(norm, "a\rb\nc\n");
        assert_eq!(apply_newline(&norm, "LF"), "a\rb\nc\n");
        assert_eq!(apply_newline(&norm, "CRLF"), "a\rb\r\nc\r\n");

        // CRLF 主风格里的 lone CR 也是数据
        let raw = "a\rb\r\nc\r\n";
        assert_eq!(detect_newline(raw), "CRLF");
        let norm = normalize_content(raw, "CRLF");
        assert_eq!(norm, "a\rb\nc\n");
        assert_eq!(apply_newline(&norm, "CRLF"), "a\rb\r\nc\r\n");
    }

    #[test]
    fn apply_newline_never_doubles_cr_and_keeps_lone_cr() {
        // 直接 IPC 传入含 CRLF 的 content 时，不能再被套成 \r\r\n
        assert_eq!(apply_newline("a\r\nb", "CRLF"), "a\r\nb");
        assert_eq!(apply_newline("a\r\nb", "LF"), "a\nb");
        assert_eq!(apply_newline("a\r\nb", "CR"), "a\rb");
        assert_eq!(apply_newline("a\nb", "CRLF"), "a\r\nb");
        assert_eq!(apply_newline("a\nb", "CR"), "a\rb");
        // lone CR 在任何目标风格下都不被改写
        assert_eq!(apply_newline("x\ry", "LF"), "x\ry");
        assert_eq!(apply_newline("x\ry", "CRLF"), "x\ry");
        assert_eq!(apply_newline("x\ry", "CR"), "x\ry");
        assert_eq!(apply_newline("x\r\ny\rz", "CRLF"), "x\r\ny\rz");
    }

    /// 穷举由 {a, b, LF, CRLF} 组成的 4 段文本：检查归一幂等、按目标风格写出后再读归一可还原，
    /// 以及“无基线时未修改重存只有在原文件完全符合主风格时才逐字节一致”。
    #[test]
    fn newline_matrix_roundtrip_properties() {
        let segs = ["a", "b", "\n", "\r\n"];
        for code in 0..256usize {
            let mut x = code;
            let mut raw = String::new();
            for _ in 0..4 {
                raw.push_str(segs[x % 4]);
                x /= 4;
            }
            let nl = detect_newline(&raw);
            let norm = normalize_content(&raw, &nl);
            assert_eq!(normalize_content(&norm, &nl), norm, "归一必须幂等 raw={raw:?} nl={nl}");
            for target in ["LF", "CRLF", "CR"] {
                let out = apply_newline(&norm, target);
                // 按目标风格写出后再按目标风格读取归一，内容必须不变
                assert_eq!(
                    normalize_content(&out, target),
                    norm,
                    "roundtrip raw={raw:?} nl={nl} target={target} out={out:?}"
                );
                match target {
                    "LF" => assert!(!out.contains('\r'), "LF 输出不应含 CR: {out:?}"),
                    "CRLF" => {
                        assert_eq!(
                            out.matches("\r\n").count(),
                            out.matches('\n').count(),
                            "CRLF 输出混入 lone LF: {out:?}"
                        );
                        assert_eq!(
                            out.matches("\r\n").count(),
                            out.matches('\r').count(),
                            "CRLF 输出混入 lone CR: {out:?}"
                        );
                    }
                    _ => {
                        assert!(!out.contains('\n'), "CR 输出不应含 LF: {out:?}");
                        assert!(!out.contains("\r\n"), "CR 输出不应含 CRLF: {out:?}");
                    }
                }
            }
            // 原文件已经完全符合自身主风格时，无基线重存也应逐字节一致；
            // 混合布局则必然改变（这正是需要读取基线的原因）。
            let same_style = match nl.as_str() {
                "LF" => !raw.contains('\r'),
                "CRLF" => {
                    raw.matches('\r').count() == raw.matches("\r\n").count()
                        && raw.matches('\n').count() == raw.matches("\r\n").count()
                }
                _ => !raw.contains('\n'),
            };
            let resaved = apply_newline(&norm, &nl);
            assert_eq!(resaved == raw, same_style, "raw={raw:?} nl={nl} resaved={resaved:?}");
        }
    }

    #[test]
    fn mixed_crlf_lf_requires_baseline_for_byte_exact_save() {
        // 归一后无法区分 lone LF 与普通 LF：无基线时重新按主风格归一必然改变字节。
        let raw = "a\r\nb\nc\r\n";
        let nl = detect_newline(raw);
        let norm = normalize_content(raw, &nl);
        let resaved = encode_text(&apply_newline(&norm, &nl), "utf-8").unwrap();
        assert_eq!(resaved, b"a\r\nb\r\nc\r\n");
        assert_ne!(resaved.as_slice(), raw.as_bytes());
    }

    // ---------- 读取基线 LRU ----------

    #[test]
    fn baseline_cache_lru_eviction_and_budget() {
        let mut c = BaselineCache::new(2, 10);
        c.put("a", Arc::new(b"a\r\n".to_vec()), "utf-8", "CRLF");
        c.put("b", Arc::new(b"b\r\n".to_vec()), "utf-8", "CRLF");
        // 精确命中 a → a 刷新为最近使用；再插入 c 应淘汰 b
        assert_eq!(
            c.match_exact("a", "a\n", "utf-8", "CRLF").map(|r| r.as_slice().to_vec()),
            Some(b"a\r\n".to_vec())
        );
        // 内容不匹配：不命中，也不刷新 a 的最近使用时间
        assert!(c.match_exact("a", "x", "utf-8", "CRLF").is_none());
        c.put("c", Arc::new(b"c\r\n".to_vec()), "utf-8", "CRLF");
        assert_eq!(c.entries.len(), 2);
        assert!(c.entries.iter().any(|e| e.key == "a"));
        assert!(c.entries.iter().any(|e| e.key == "c"));
        assert!(!c.entries.iter().any(|e| e.key == "b"));
        assert_eq!(c.bytes, 6);
        // 同 key 覆盖：旧字节被替换，不重复计数
        c.put("a", Arc::new(b"z\r\n".to_vec()), "utf-8", "CRLF");
        assert_eq!(c.entries.len(), 2);
        assert_eq!(c.bytes, 6);
        // 超过字节预算的条目不缓存
        let mut tiny = BaselineCache::new(4, 10);
        tiny.put("big", Arc::new(vec![0u8; 11]), "utf-8", "LF");
        assert!(tiny.entries.is_empty());
        assert_eq!(tiny.bytes, 0);
        tiny.put("ok", Arc::new(vec![0u8; 6]), "utf-8", "LF");
        tiny.put("ok2", Arc::new(vec![0u8; 6]), "utf-8", "LF");
        assert_eq!(tiny.entries.len(), 1);
        assert!(tiny.entries.iter().any(|e| e.key == "ok2"));
        assert_eq!(tiny.bytes, 6);
    }

    #[test]
    fn baseline_cache_match_checks_encoding_newline_and_content() {
        let mut c = BaselineCache::new(4, 1024);
        // CRLF 主风格 + lone LF 的原始字节
        let raw = Arc::new(b"x\r\ny\n".to_vec());
        c.put("k", raw.clone(), "utf-8", "CRLF");
        let content = "x\ny\n";
        // 精确命中（用同一归一函数重算内容）
        assert_eq!(c.match_exact("k", content, "utf-8", "CRLF").map(|r| r.as_slice().to_vec()), Some(raw.as_slice().to_vec()));
        // 编码不同 → 不命中
        assert!(c.match_exact("k", content, "utf-8-bom", "CRLF").is_none());
        // 换行风格不同 → 不命中（用户切换了风格，必须按目标归一）
        assert!(c.match_exact("k", content, "utf-8", "LF").is_none());
        // 内容有一处修改 → 不命中
        assert!(c.match_exact("k", "x\ny\nz\n", "utf-8", "CRLF").is_none());
        // 归一内容相同但原文布局不同 → 两个候选，match_unique 必须放弃
        c.put("k2", Arc::new(b"x\r\ny\r\n".to_vec()), "utf-8", "CRLF");
        assert!(c.match_unique(content, "utf-8", "CRLF").is_none());
    }

    #[test]
    fn baseline_cache_match_unique_returns_single_layout() {
        let mut c = BaselineCache::new(4, 1024);
        let raw = Arc::new(b"u\r\nv\n".to_vec());
        c.put("only", raw.clone(), "utf-8", "CRLF");
        assert_eq!(
            c.match_unique("u\nv\n", "utf-8", "CRLF").map(|r| r.as_slice().to_vec()),
            Some(raw.as_slice().to_vec())
        );
        // 换行 / 编码不符的候选不算
        assert!(c.match_unique("u\nv\n", "utf-8", "LF").is_none());
        assert!(c.match_unique("u\nv\n", "gbk", "CRLF").is_none());
        // 两个内容与布局都相同的候选：仍视为唯一
        c.put("dup", raw.clone(), "utf-8", "CRLF");
        assert!(c.match_unique("u\nv\n", "utf-8", "CRLF").is_some());
    }

    // ---------- 端到端往返（临时文件） ----------

    #[test]
    fn crlf_mixed_unchanged_save_is_byte_identical_then_changed_normalizes() {
        let _g = roundtrip_guard();
        let d = TempDir::new("crlf-mixed");
        let p = d.join("mixed.md");
        let raw: &[u8] = b"line1\r\nline2\nline3\r\n";
        fs::write(&p, raw).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!(info.encoding, "utf-8");
        assert_eq!(info.newline, "CRLF");
        assert_eq!(info.content, "line1\nline2\nline3\n");
        assert_eq!(info.size, raw.len() as u64);
        assert_eq!(info.path, p.to_string_lossy());
        assert!(info.mtime > 0);
        // 不修改 → 逐字节写回原始布局（包括 CRLF 主风格里的 lone LF）
        let size = write_text_file(&p, &info.content, &info.encoding, &info.newline, false).unwrap();
        assert_eq!(size, raw.len() as u64);
        assert_eq!(read_bytes(&p), raw);
        // 修改内容 → 按 CRLF 归一（lone LF 不再保留）
        write_text_file(&p, "new\nlines\n", "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), b"new\r\nlines\r\n");
        // 修改后的内容即使含 CRLF 再保存，也不能套成 \r\r\n
        write_text_file(&p, "new\r\nlines\nmore\n", "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), b"new\r\nlines\r\nmore\r\n");
        // 改回原文字：基线已是本会话写出的新布局，不再还原最初混合布局
        write_text_file(&p, "line1\nline2\nline3\n", "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), b"line1\r\nline2\r\nline3\r\n");
    }

    #[test]
    fn lf_primary_with_crlf_roundtrips_unchanged_and_normalizes_when_changed() {
        let _g = roundtrip_guard();
        let d = TempDir::new("lf-mixed");
        let p = d.join("lf.md");
        let raw: &[u8] = b"lfa\nlfb\r\nlfc\n";
        fs::write(&p, raw).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!(info.newline, "LF");
        assert_eq!(info.content, "lfa\nlfb\nlfc\n");
        write_text_file(&p, &info.content, "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), raw); // 未改 → 原样（含 CRLF）
        write_text_file(&p, "lfa\nlfb\nlfc\nlfd\n", "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), b"lfa\nlfb\nlfc\nlfd\n"); // 改 → 按 LF 归一
        write_text_file(&p, "lfa\nlfb\nlfc\nlfd\n", "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), b"lfa\nlfb\nlfc\nlfd\n");
    }

    #[test]
    fn cr_primary_with_crlf_roundtrips_unchanged_and_normalizes_when_changed() {
        let _g = roundtrip_guard();
        let d = TempDir::new("cr-mixed");
        let p = d.join("oldmac.md");
        let raw: &[u8] = b"cra\r\ncrb\rcrc\rcrd\r";
        fs::write(&p, raw).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!(info.newline, "CR");
        assert_eq!(info.content, "cra\ncrb\ncrc\ncrd\n");
        write_text_file(&p, &info.content, "utf-8", "CR", false).unwrap();
        assert_eq!(read_bytes(&p), raw);
        write_text_file(&p, &info.content, "utf-8", "CR", false).unwrap();
        assert_eq!(read_bytes(&p), raw);
        // 修改后按 CR 归一
        write_text_file(&p, "cra\ncrb\ncrc\ncrX\n", "utf-8", "CR", false).unwrap();
        assert_eq!(read_bytes(&p), b"cra\rcrb\rcrc\rcrX\r");
        // 切到 LF：按新目标归一，不保留旧布局
        write_text_file(&p, "cra\ncrb\ncrc\ncrX\n", "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), b"cra\ncrb\ncrc\ncrX\n");
    }

    #[test]
    fn lone_cr_in_lf_file_survives_unchanged_and_edited_saves() {
        let _g = roundtrip_guard();
        let d = TempDir::new("lonecr");
        let p = d.join("note.md");
        let raw: &[u8] = b"loa\rlob\nloc\n";
        fs::write(&p, raw).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!(info.newline, "LF");
        assert_eq!(info.content, "loa\rlob\nloc\n");
        write_text_file(&p, &info.content, "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), raw);
        write_text_file(&p, "loa\rlob\nloc\nlod\n", "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), b"loa\rlob\nloc\nlod\n");
        // 切到 CRLF：lone CR 仍是数据，只有 \n 变成 \r\n
        let content = read_file_info(&p).unwrap().content;
        write_text_file(&p, &content, "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), b"loa\rlob\r\nloc\r\nlod\r\n");
        // 读回仍是 CRLF 主风格且 lone CR 还在；同内容再存命中新基线，字节不变
        let info2 = read_file_info(&p).unwrap();
        assert_eq!(info2.newline, "CRLF");
        assert_eq!(info2.content, content);
        write_text_file(&p, &info2.content, "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), b"loa\rlob\r\nloc\r\nlod\r\n");
    }

    #[test]
    fn style_switch_does_not_resurrect_old_mixed_layout() {
        let _g = roundtrip_guard();
        let d = TempDir::new("switch");
        let p = d.join("s.md");
        let raw: &[u8] = b"swa\r\nswb\nswc\r\n";
        fs::write(&p, raw).unwrap();
        let info = read_file_info(&p).unwrap();
        let content = info.content.clone(); // "swa\nswb\nswc\n"
        // 以 LF 写出 → 按 LF 归一
        write_text_file(&p, &content, "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), b"swa\nswb\nswc\n");
        // 同内容再存 LF：基线已更新为刚写出的 LF 字节，绝不能回滚到旧混合布局
        write_text_file(&p, &content, "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), b"swa\nswb\nswc\n");
        // 切换 CRLF：整篇按 CRLF 归一
        write_text_file(&p, &content, "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), b"swa\r\nswb\r\nswc\r\n");
        write_text_file(&p, &content, "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), b"swa\r\nswb\r\nswc\r\n");
        // 再切回 LF
        write_text_file(&p, &content, "utf-8", "LF", false).unwrap();
        assert_eq!(read_bytes(&p), b"swa\nswb\nswc\n");
    }

    #[test]
    fn encoding_switch_normalizes_and_updates_baseline() {
        let _g = roundtrip_guard();
        let d = TempDir::new("encswitch");
        let p = d.join("u.md");
        let raw = "你好\r\n世界\r\n".as_bytes().to_vec();
        fs::write(&p, &raw).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!((info.encoding.as_str(), info.newline.as_str()), ("utf-8", "CRLF"));
        // 原样保存 UTF-8 → 逐字节一致
        write_text_file(&p, &info.content, "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), raw);
        // 切到 UTF-8 BOM：加 BOM，正文按 CRLF 归一
        write_text_file(&p, &info.content, "utf-8-bom", "CRLF", false).unwrap();
        let mut expect = vec![0xEF, 0xBB, 0xBF];
        expect.extend_from_slice("你好\r\n世界\r\n".as_bytes());
        assert_eq!(read_bytes(&p), expect);
        // 同内容再存 BOM：写回刚写出的字节（不会丢 BOM，也不会回滚到无 BOM）
        write_text_file(&p, &info.content, "utf-8-bom", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), expect);
        // 切回 UTF-8：去 BOM
        write_text_file(&p, &info.content, "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), raw);
    }

    #[test]
    fn gbk_roundtrip_and_changed_save() {
        let _g = roundtrip_guard();
        let d = TempDir::new("gbk");
        let p = d.join("gbk.txt");
        let raw = GBK.encode("你好\r\n世界\r\n").0.into_owned();
        fs::write(&p, &raw).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!((info.encoding.as_str(), info.newline.as_str()), ("gbk", "CRLF"));
        assert_eq!(info.content, "你好\n世界\n");
        write_text_file(&p, &info.content, &info.encoding, &info.newline, false).unwrap();
        assert_eq!(read_bytes(&p), raw);
        write_text_file(&p, "新的\n内容\n", "gbk", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), GBK.encode("新的\r\n内容\r\n").0.into_owned());
        // GBK 无法表示 emoji → 明确报错，文件保持上一次内容不变
        let before = read_bytes(&p);
        let err = write_text_file(&p, "ok😀\n", "gbk", "CRLF", false).unwrap_err();
        assert!(err.contains("GBK"), "unexpected error: {err}");
        assert_eq!(read_bytes(&p), before);
    }

    #[test]
    fn utf16_roundtrip_and_changed_save() {
        let _g = roundtrip_guard();
        let d = TempDir::new("utf16");
        let p_le = d.join("le.txt");
        let raw = encode_utf16le("a\nb\n");
        fs::write(&p_le, &raw).unwrap();
        let info = read_file_info(&p_le).unwrap();
        assert_eq!((info.encoding.as_str(), info.newline.as_str()), ("utf-16le", "LF"));
        assert_eq!(info.content, "a\nb\n");
        write_text_file(&p_le, &info.content, "utf-16le", "LF", false).unwrap();
        assert_eq!(read_bytes(&p_le), raw);
        write_text_file(&p_le, "a\nb\nc\n", "utf-16le", "LF", false).unwrap();
        assert_eq!(read_bytes(&p_le), encode_utf16le("a\nb\nc\n"));

        let p_be = d.join("be.txt");
        let raw = encode_utf16be("x\r\ny\r\n");
        fs::write(&p_be, &raw).unwrap();
        let info = read_file_info(&p_be).unwrap();
        assert_eq!((info.encoding.as_str(), info.newline.as_str()), ("utf-16be", "CRLF"));
        write_text_file(&p_be, &info.content, "utf-16be", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p_be), raw);
    }

    #[test]
    fn utf8_bom_file_roundtrips_and_change_keeps_bom() {
        let _g = roundtrip_guard();
        let d = TempDir::new("bom");
        let p = d.join("bom.md");
        let mut raw = vec![0xEF, 0xBB, 0xBF];
        raw.extend_from_slice("标题\r\n正文\n".as_bytes());
        fs::write(&p, &raw).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!(info.encoding, "utf-8-bom");
        assert_eq!(info.newline, "CRLF");
        assert_eq!(info.content, "标题\n正文\n");
        write_text_file(&p, &info.content, "utf-8-bom", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), raw);
        write_text_file(&p, "标题\n正文\n尾\n", "utf-8-bom", "CRLF", false).unwrap();
        let mut expect = vec![0xEF, 0xBB, 0xBF];
        expect.extend_from_slice("标题\r\n正文\r\n尾\r\n".as_bytes());
        assert_eq!(read_bytes(&p), expect);
    }

    #[test]
    fn save_as_reuses_unique_baseline_layout_then_normalizes_after_edits() {
        let _g = roundtrip_guard();
        let d = TempDir::new("saveas");
        let a = d.join("a.md");
        let raw: &[u8] = b"sa-1\r\nsa-2\nsa-3\r\n";
        fs::write(&a, raw).unwrap();
        let info = read_file_info(&a).unwrap();
        let b = d.join("b.md");
        // 另存到新路径：内容与布局都未变 → 唯一匹配的基线布局被复用
        write_text_file(&b, &info.content, &info.encoding, &info.newline, true).unwrap();
        assert_eq!(read_bytes(&b), raw);
        // 修改后另存 → 不再匹配基线 → 按目标格式归一
        let c = d.join("c.md");
        write_text_file(&c, "sa-1\nsa-2\nsa-3\nsa-4\n", "utf-8", "CRLF", true).unwrap();
        assert_eq!(read_bytes(&c), b"sa-1\r\nsa-2\r\nsa-3\r\nsa-4\r\n");
        // 不启用唯一匹配（save_file 语义）时同样按归一写
        let e = d.join("e.md");
        write_text_file(&e, &info.content, &info.encoding, &info.newline, false).unwrap();
        assert_eq!(read_bytes(&e), b"sa-1\r\nsa-2\r\nsa-3\r\n");
    }

    #[test]
    fn save_as_with_ambiguous_baseline_layouts_falls_back_to_normalized() {
        let _g = roundtrip_guard();
        let d = TempDir::new("ambig");
        let a = d.join("a.md");
        let b = d.join("b.md");
        fs::write(&a, b"ambig-a\r\nambig-b\n").unwrap(); // CRLF 主 + lone LF
        fs::write(&b, b"ambig-a\r\nambig-b\r\n").unwrap(); // 纯 CRLF
        let ia = read_file_info(&a).unwrap();
        let ib = read_file_info(&b).unwrap();
        assert_eq!(ia.content, "ambig-a\nambig-b\n");
        assert_eq!(ib.content, "ambig-a\nambig-b\n");
        let c = d.join("c.md");
        write_text_file(&c, &ia.content, "utf-8", "CRLF", true).unwrap();
        assert_eq!(read_bytes(&c), b"ambig-a\r\nambig-b\r\n"); // 两候选布局不同 → 归一
    }

    #[test]
    fn baseline_key_matches_across_equivalent_path_spellings() {
        let _g = roundtrip_guard();
        let d = TempDir::new("alias");
        let sub = d.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let p = d.join("note.md");
        let raw: &[u8] = b"al-1\r\nal-2\nal-3\r\n";
        fs::write(&p, raw).unwrap();
        let alias = sub.join("..").join("note.md");
        let info = read_file_info(&alias).unwrap();
        assert_eq!(info.content, "al-1\nal-2\nal-3\n");
        // read_path 用 a\..\b 的写法读，save_file 用规范路径写：同一 path_key → 命中基线
        write_text_file(&p, &info.content, "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), raw);
    }

    #[test]
    fn files_over_cache_budget_fall_back_to_normalized_save() {
        let _g = roundtrip_guard();
        let d = TempDir::new("overbudget");
        let p = d.join("big.log");
        let n = 7 * 1024 * 1024usize; // 35 MB > BASELINE_CACHE_MAX_BYTES (32 MiB)
        let raw = b"a\r\nb\n".repeat(n);
        assert!(raw.len() > BASELINE_CACHE_MAX_BYTES);
        fs::write(&p, &raw).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!(info.newline, "CRLF");
        assert_eq!(info.content.len(), 4 * n);
        // 超过上限的文件不缓存基线
        let key = baseline_key(&p);
        {
            let cache = baseline_cache().lock().unwrap_or_else(|e| e.into_inner());
            assert!(!cache.entries.iter().any(|e| e.key == key));
        }
        // 未修改保存也只能退化到归一：lone LF 变成 CRLF（报告里列为已知限制）
        write_text_file(&p, &info.content, "utf-8", "CRLF", false).unwrap();
        assert_eq!(read_bytes(&p), b"a\r\nb\r\n".repeat(n));
    }

    // ---------- 原子写入 ----------

    #[test]
    fn atomic_write_creates_parents_and_leaves_no_temp_files() {
        let d = TempDir::new("atomic");
        let nested = d.join("a").join("b").join("c.txt");
        atomic_write(&nested, b"hello").unwrap();
        assert_eq!(read_bytes(&nested), b"hello");
        atomic_write(&nested, b"world!").unwrap();
        assert_eq!(read_bytes(&nested), b"world!");
        // 目录里不应残留 .tmp 临时文件
        let leftovers: Vec<_> = fs::read_dir(nested.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {:?}", leftovers);
    }

    #[test]
    fn atomic_write_over_readonly_target_replaces_and_leaves_no_temps() {
        let d = TempDir::new("atomic-ro");
        let p = d.join("ro.txt");
        fs::write(&p, b"old").unwrap();
        let mut perms = fs::metadata(&p).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&p, perms.clone()).unwrap();
        // Windows 上只读目标：替换后应恢复可写属性（不把只读带给新文件），且不残留 .tmp
        match atomic_write(&p, b"new-content") {
            Ok(()) => {
                assert_eq!(read_bytes(&p), b"new-content");
                assert!(!fs::metadata(&p).unwrap().permissions().readonly());
            }
            Err(e) => {
                // 某些平台允许 rename 但不允许覆盖只读文件：此时原内容保持不变，且不留临时文件
                assert_eq!(read_bytes(&p), b"old");
                assert!(!e.is_empty());
            }
        }
        let mut perms = fs::metadata(&p).unwrap().permissions();
        perms.set_readonly(false);
        let _ = fs::set_permissions(&p, perms);
        let leftovers: Vec<_> = fs::read_dir(&d.path)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {:?}", leftovers);
    }

    #[test]
    fn atomic_write_failure_keeps_original_file() {
        let d = TempDir::new("atomic-fail");
        // 目标路径本身是一个非空目录：rename 到目录上会失败。
        // 临时文件建在它的父目录，失败路径必须清理临时文件、原目录内容不动。
        let target = d.join("dir-as-file");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("keep.txt"), b"keep").unwrap();
        let r = atomic_write(&target, b"data");
        assert!(r.is_err());
        assert!(target.is_dir());
        assert_eq!(read_bytes(&target.join("keep.txt")), b"keep");
        let leftovers: Vec<_> = fs::read_dir(&d.path)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {:?}", leftovers);
    }

    // ---------- 配置 ----------

    #[test]
    fn config_defaults_when_missing_and_partial_config_is_filled() {
        let d = TempDir::new("cfg-default");
        let c = read_config_file(&d.join("config.json")).unwrap();
        assert_eq!(c.theme, "yellow");
        assert_eq!(c.font_family, "Source Han Serif SC");
        assert_eq!(c.font_size, 14);
        assert_eq!(c.newline_default, "LF");
        assert_eq!(c.encoding_default, "utf-8");
        assert_eq!(c.word_mode, "word");
        assert_eq!(c.lang_mode, "auto");
        assert_eq!(c.tab_size, 4);
        assert!(c.line_numbers);
        assert!(c.auto_wrap);
        assert_eq!(c.snapshot_interval, 30);
        assert_eq!(c.recent_limit, 10);
        assert!(c.recent_files.is_empty());
        assert!(c.session_paths.is_empty());
        assert!(c.last_file.is_empty());
        assert!(c.follow_system);

        // 部分字段的旧配置：缺的字段用默认值补齐（followSystem 缺省为 true）
        let p = d.join("partial.json");
        fs::write(&p, br#"{"theme":"blue","recentLimit":3,"sessionPaths":["C:\\keep\\a.md"]}"#).unwrap();
        let c = read_config_file(&p).unwrap();
        assert_eq!(c.theme, "blue");
        assert_eq!(c.recent_limit, 3);
        assert_eq!(c.font_size, 14);
        assert_eq!(c.snapshot_interval, 30);
        assert!(c.follow_system);
        assert_eq!(c.session_paths, vec!["C:\\keep\\a.md".to_string()]);
        assert!(!d.join("partial.bad.json").exists());

        // 旧 window_state.json 缺字段也能补齐
        let w: WindowState = serde_json::from_str(r#"{"width":900,"height":600}"#).unwrap();
        assert_eq!((w.width, w.height, w.x, w.y, w.maximized), (900, 600, 0, 0, false));
        assert_eq!(w.has_pos, None);
    }

    #[test]
    fn config_roundtrip_preserves_fields() {
        let d = TempDir::new("cfg-round");
        let p = d.join("config.json");
        let mut c = default_config();
        c.theme = "dark".into();
        c.font_size = 18;
        c.recent_files = vec!["C:\\notes\\a.md".into()];
        c.last_file = "C:\\notes\\a.md".into();
        c.session_paths = vec!["C:\\notes\\a.md".into(), "D:\\b.md".into()];
        c.window_state = WindowState { width: 1000, height: 700, x: 10, y: 20, maximized: true, has_pos: Some(true) };
        c.custom_editor_theme = "body { color: red; }".into();
        c.follow_system = false;
        fs::write(&p, serde_json::to_string_pretty(&c).unwrap()).unwrap();
        let got = read_config_file(&p).unwrap();
        assert_eq!(got.theme, "dark");
        assert_eq!(got.font_size, 18);
        assert_eq!(got.recent_files, c.recent_files);
        assert_eq!(got.last_file, "C:\\notes\\a.md");
        assert_eq!(got.session_paths, c.session_paths);
        assert_eq!(got.window_state.width, 1000);
        assert_eq!(got.window_state.has_pos, Some(true));
        assert_eq!(got.custom_editor_theme, "body { color: red; }");
        assert!(!got.follow_system);

        // 未知字段（新版本写入的）忽略，不让整个配置解析失败
        fs::write(&p, r#"{"theme":"blue","futureOption":true}"#).unwrap();
        let got = read_config_file(&p).unwrap();
        assert_eq!(got.theme, "blue");
        assert_eq!(got.font_size, 14);
    }

    #[test]
    fn corrupt_config_is_backed_up_not_overwritten() {
        let d = TempDir::new("cfg-corrupt");
        // 1) 非 JSON
        let p = d.join("config.json");
        fs::write(&p, b"{not json").unwrap();
        let c = read_config_file(&p).unwrap();
        assert_eq!(c.theme, "yellow");
        assert!(!p.exists());
        assert_eq!(fs::read(d.join("config.bad.json")).unwrap(), b"{not json");
        // 2) 非法 UTF-8
        let p2 = d.join("config2.json");
        fs::write(&p2, [0xFFu8, 0xFE, 0x00]).unwrap();
        let c2 = read_config_file(&p2).unwrap();
        assert_eq!(c2.font_size, 14);
        assert!(d.join("config2.bad.json").exists());
        assert!(!p2.exists());
        // 3) 类型错误（fontSize 不是数字）
        let p3 = d.join("config3.json");
        fs::write(&p3, br#"{"fontSize":"huge"}"#).unwrap();
        let c3 = read_config_file(&p3).unwrap();
        assert_eq!(c3.font_size, 14);
        assert!(d.join("config3.bad.json").exists());
        // 4) 超过 4 MiB 上限
        let p4 = d.join("config4.json");
        fs::write(&p4, "x".repeat((MAX_CONFIG_BYTES + 1) as usize)).unwrap();
        let c4 = read_config_file(&p4).unwrap();
        assert_eq!(c4.theme, "yellow");
        assert!(d.join("config4.bad.json").exists());
        // 5) 合法但为 null / 数组的顶层 → 备份 + 默认
        let p5 = d.join("config5.json");
        fs::write(&p5, b"null").unwrap();
        let c5 = read_config_file(&p5).unwrap();
        assert_eq!(c5.theme, "yellow");
        assert!(d.join("config5.bad.json").exists());
    }

    #[test]
    fn sanitize_config_clamps_enums_and_truncates_on_char_boundary() {
        let mut c = default_config();
        c.recent_limit = 999;
        c.snapshot_interval = 0;
        c.font_size = 1;
        c.tab_size = 100;
        c.newline_default = "CR\r\n".into();
        c.encoding_default = "latin-1".into();
        c.word_mode = "bogus".into();
        c.lang_mode = "bogus".into();
        c.theme = "t".repeat(100);
        c.font_family = "f".repeat(400);
        c.custom_editor_theme = format!("{}中", "a".repeat(MAX_THEME_FIELD_BYTES - 1));
        c.recent_files = (0..60).map(|i| format!("r{i}")).collect();
        c.session_paths = (0..40).map(|i| format!("s{i}")).collect();
        c.last_file = "x".repeat(5000);
        sanitize_config(&mut c);
        assert_eq!(c.recent_limit, 50);
        assert_eq!(c.snapshot_interval, 1);
        assert_eq!(c.font_size, 8);
        assert_eq!(c.tab_size, 8);
        assert_eq!(c.newline_default, "LF");
        assert_eq!(c.encoding_default, "utf-8");
        assert_eq!(c.word_mode, "word");
        assert_eq!(c.lang_mode, "auto");
        assert_eq!(c.theme.len(), 64);
        assert_eq!(c.font_family.len(), 256);
        assert!(c.custom_editor_theme.len() <= MAX_THEME_FIELD_BYTES);
        assert!(c.custom_editor_theme.is_char_boundary(c.custom_editor_theme.len()));
        // 不把「中」截半个：最终只剩下 65535 个 a
        assert_eq!(c.custom_editor_theme, "a".repeat(MAX_THEME_FIELD_BYTES - 1));
        assert_eq!(c.recent_files.len(), 50);
        assert_eq!(c.session_paths.len(), 32);
        assert_eq!(c.last_file.len(), 4096);

        let mut low = default_config();
        low.recent_limit = -7;
        low.snapshot_interval = 99999;
        low.font_size = 999;
        low.tab_size = 0;
        sanitize_config(&mut low);
        assert_eq!(low.recent_limit, 0);
        assert_eq!(low.snapshot_interval, 3600);
        assert_eq!(low.font_size, 72);
        assert_eq!(low.tab_size, 1);

        // 合法值不被误伤
        let mut ok = default_config();
        ok.custom_editor_theme = "x".repeat(1000);
        ok.newline_default = "CRLF".into();
        ok.word_mode = "auto-char".into();
        ok.lang_mode = "text".into();
        ok.encoding_default = "utf-16be".into();
        sanitize_config(&mut ok);
        assert_eq!(ok.custom_editor_theme.len(), 1000);
        assert_eq!(ok.newline_default, "CRLF");
        assert_eq!(ok.word_mode, "auto-char");
        assert_eq!(ok.lang_mode, "text");
        assert_eq!(ok.encoding_default, "utf-16be");
    }

    // ---------- 路径键 / 白名单 / 快照信任 ----------

    #[test]
    fn path_key_equates_dotdot_dot_and_case_on_windows() {
        let parent = if cfg!(windows) { "C:\\notes" } else { "/notes" };
        let sep = if cfg!(windows) { "\\" } else { "/" };
        let plain = format!("{parent}{sep}sub{sep}note.md");
        // 词法规范化的语义：`sub\..\sub` 与 `sub` 等价（`..` 只回退它前面的普通段）。
        let with_dotdot = format!("{parent}{sep}sub{sep}..{sep}sub{sep}note.md");
        let with_dot = format!("{parent}{sep}.{sep}sub{sep}note.md");
        assert_eq!(path_key(&with_dotdot), path_key(&plain));
        assert_eq!(path_key(&with_dot), path_key(&plain));
        if cfg!(windows) {
            let mixed_sep = format!("{parent}/sub/note.md");
            assert_eq!(path_key(&plain), path_key(&mixed_sep));
            assert_eq!(path_key(&plain), path_key(&plain.to_ascii_uppercase()));
            // 绝对路径键必须保留根分隔符（不能退化成盘符相对的 `c:notes\...`）
            assert!(path_key(&plain).starts_with("c:\\notes\\sub\\"), "key={}", path_key(&plain));
            assert_eq!(path_key("C:\\notes\\note.md"), path_key("C:\\notes\\sub\\..\\note.md"));
            // UNC 前缀同样保留根分隔符
            let unc = path_key("\\\\server\\share\\a\\..\\b.md");
            assert_eq!(unc, path_key("\\\\server\\share\\b.md"));
            assert!(unc.starts_with("\\\\server\\share\\b.md"), "key={}", unc);
        }
    }

    #[test]
    fn allow_list_uses_path_key_and_filter_drops_untrusted() {
        let d = TempDir::new("allow");
        let p = d.join("ok.md");
        let p2 = d.join("evil.md");
        allow_path(&p.to_string_lossy());
        assert!(is_allowed(&p.to_string_lossy()));
        let alias = d.join(".").join("ok.md");
        assert!(is_allowed(&alias.to_string_lossy()));
        assert!(!is_allowed(&p2.to_string_lossy()));
        let mut v = vec![
            p.to_string_lossy().to_string(),
            p2.to_string_lossy().to_string(),
            String::new(),
        ];
        filter_allowed_paths(&mut v);
        assert_eq!(v, vec![p.to_string_lossy().to_string()]);
    }

    #[test]
    fn snapshot_path_trust_requires_session_launch_or_last_file() {
        let base = if cfg!(windows) { "C:\\notes\\" } else { "/notes/" };
        let a = format!("{base}snap-a.md");
        let b = format!("{base}snap-b.md");
        let evil = format!("{base}snap-evil.md");
        assert!(snapshot_path_trusted("", &[], None, ""));
        assert!(snapshot_path_trusted(&a, &[a.clone()], None, ""));
        assert!(snapshot_path_trusted(&a, &[], Some(&a), ""));
        assert!(snapshot_path_trusted(&a, &[], None, &a));
        assert!(!snapshot_path_trusted(&evil, &[a.clone()], Some(&b), &b));
        assert!(!snapshot_path_trusted(&evil, &[], None, ""));
        #[cfg(windows)]
        {
            let alias = a.to_ascii_uppercase().replace('\\', "/");
            assert!(snapshot_path_trusted(&alias, &[a.clone()], None, ""));
        }
    }

    // ---------- 崩溃快照 ----------

    #[test]
    fn snapshot_default_ext_roundtrip_and_legacy_compat() {
        let doc = SnapshotDoc {
            path: "C:\\note.py".into(),
            encoding: "utf-8".into(),
            newline: "LF".into(),
            content: "print(1)\n".into(),
            default_ext: "py".into(),
        };
        // 序列化名必须是 defaultExt（前端 writeSnapshotNow / 恢复读取用的就是它）
        let json = serde_json::to_string(&doc).unwrap();
        assert!(json.contains("\"defaultExt\":\"py\""), "json={json}");
        let back: SnapshotDoc = serde_json::from_str(&json).unwrap();
        assert_eq!(back.default_ext, "py");

        // 新格式 docs 经 write_snapshot → JSON → parse_snapshot 往返后 defaultExt 不丢
        let snap = Snapshot {
            docs: vec![doc.clone()],
            path: String::new(),
            encoding: String::new(),
            newline: String::new(),
            content: String::new(),
            ts: 1,
        };
        let json = serde_json::to_string(&snap).unwrap();
        assert!(json.contains("\"defaultExt\":\"py\""));
        let snap2 = parse_snapshot(json.as_bytes()).unwrap();
        assert_eq!(snap2.docs.len(), 1);
        assert_eq!(snap2.docs[0].default_ext, "py");
        assert_eq!(snap2.docs[0].content, "print(1)\n");

        // 旧快照的 doc 缺 defaultExt → 空串（前端据此按路径推断 / 未命名回退 md），不解析失败
        let legacy = r#"{"docs":[{"path":"C:\\old.md","encoding":"utf-8","newline":"LF","content":"old"}],"ts":5}"#;
        let snap_old = parse_snapshot(legacy.as_bytes()).unwrap();
        assert_eq!(snap_old.docs.len(), 1);
        assert_eq!(snap_old.docs[0].default_ext, "");
        assert_eq!(snap_old.docs[0].content, "old");

        // 旧单文档格式（顶层 path/content）仍能解析，docs 为空
        let legacy_single = r#"{"path":"C:\\solo.md","encoding":"utf-8","newline":"CRLF","content":"x","ts":1}"#;
        let solo = parse_snapshot(legacy_single.as_bytes()).unwrap();
        assert!(solo.docs.is_empty());
        assert_eq!(solo.content, "x");
        assert_eq!(solo.newline, "CRLF");
    }

    #[test]
    fn snapshot_numeric_order_and_file_name_parsing() {
        // 定宽文件名：`snap_<20 位纳秒>_<10 位十六进制序号>.snap`
        let f = snapshot_file_name(1_700_000_000_000_000_000, 0x1f);
        assert_eq!(f, format!("snap_{:020}_{:010x}.snap", 1_700_000_000_000_000_000u128, 0x1fu64));
        assert_eq!(snapshot_sort_key(Path::new(&f)), Some((1_700_000_000_000_000_000u128, 0x1fu64)));
        // 旧的非定宽命名也能按数值解析，且与同值的定宽名排序键相同
        assert_eq!(
            snapshot_sort_key(Path::new("snap_9_ff.snap")),
            snapshot_sort_key(Path::new(&snapshot_file_name(9, 0xff)))
        );
        for bad in [
            "snap_.snap",
            "snap_1.snap",
            "snap_x_1.snap",
            "snap_1_zz.snap",
            "snap_1_1_1.snap",
            "other_1_1.snap",
            "snap_1_1.txt",
        ] {
            assert_eq!(snapshot_sort_key(Path::new(bad)), None, "bad={bad}");
        }

        let d = TempDir::new("snap-sort");
        // 故意用字典序会排错的成对文件名：数值 10 必须排在 9 之后
        let n10_0 = snapshot_file_name(10, 0);
        let n10_1 = snapshot_file_name(10, 1);
        for name in [n10_0.as_str(), "snap_9_1.snap", n10_1.as_str(), "notes.txt", "snap_1_1.snap"] {
            fs::write(d.join(name), b"{}").unwrap();
        }
        // 名字像快照的目录不算快照文件
        fs::create_dir_all(d.join("snap_2_2.snap")).unwrap();
        let names: Vec<String> = snapshot_files(&d.path)
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["snap_1_1.snap".to_string(), "snap_9_1.snap".to_string(), n10_0, n10_1]);
    }

    #[test]
    fn prune_snapshots_keeps_newest_numeric_entries() {
        let d = TempDir::new("snap-prune");
        // 混合新旧命名，且字典序与数值序不同（字典序里 "1000..." 排在 "9..." 前面）
        let newest = snapshot_file_name(1_000, 0);
        for n in ["snap_9_1.snap", "snap_10_1.snap", "snap_20_1.snap", "snap_30_1.snap"] {
            fs::write(d.join(n), b"{}").unwrap();
        }
        fs::write(d.join(&newest), b"{}").unwrap();
        fs::write(d.join("notes.txt"), b"keep").unwrap();
        fs::create_dir_all(d.join("snap_500_0.snap")).unwrap();

        assert_eq!(prune_snapshots(&d.path, 3), 2);
        let left: Vec<String> = snapshot_files(&d.path)
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(left, vec!["snap_20_1.snap".to_string(), "snap_30_1.snap".to_string(), newest.clone()]);
        // 非快照文件与同名目录不受影响
        assert!(d.join("notes.txt").is_file());
        assert!(d.join("snap_500_0.snap").is_dir());
        // 保留数 >= 现有数：什么都不删
        assert_eq!(prune_snapshots(&d.path, 3), 0);
        assert_eq!(prune_snapshots(&d.path, 10), 0);
        // keep=0 清空全部 .snap 普通文件，但不动目录和其它文件
        assert_eq!(prune_snapshots(&d.path, 0), 3);
        assert!(snapshot_files(&d.path).is_empty());
        assert!(d.join("notes.txt").is_file());
    }

    #[test]
    fn latest_snapshot_skips_corrupt_and_oversized_files() {
        let d = TempDir::new("snap-latest");
        let mk = |path: &str, content: &str, ts: u64| -> String {
            let snap = Snapshot {
                docs: vec![SnapshotDoc {
                    path: path.into(),
                    encoding: "utf-8".into(),
                    newline: "LF".into(),
                    content: content.into(),
                    default_ext: "md".into(),
                }],
                path: String::new(),
                encoding: String::new(),
                newline: String::new(),
                content: String::new(),
                ts,
            };
            serde_json::to_string(&snap).unwrap()
        };
        let older = snapshot_file_name(100, 0);
        let newer = snapshot_file_name(200, 0);
        let bad_json = snapshot_file_name(300, 0);
        let too_big = snapshot_file_name(400, 0);
        fs::write(d.join(&older), mk("C:\\old.md", "old", 1)).unwrap();
        fs::write(d.join(&newer), mk("C:\\new.md", "new", 2)).unwrap();
        fs::write(d.join(&bad_json), b"{ not json").unwrap();
        fs::write(d.join(&too_big), mk("C:\\big.md", &"x".repeat(5000), 3)).unwrap();

        // 单文件上限 1000 字节：最新的 too_big、损坏的 bad_json 都被跳过 → 回退到 newer
        let got = latest_snapshot_in(&d.path, 1000).expect("应回退到较新的有效快照");
        assert_eq!(got.docs.len(), 1);
        assert_eq!(got.docs[0].path, "C:\\new.md");
        assert_eq!(got.docs[0].content, "new");
        // 上限足够大时，too_big 是最新有效快照
        let got = latest_snapshot_in(&d.path, 1_000_000).expect("应读到最新有效快照");
        assert_eq!(got.docs[0].path, "C:\\big.md");
        // 单文件读取：损坏 / 超限返回 None，正常文件可解析
        assert!(read_snapshot_file(&d.join(&bad_json), 1_000_000).is_none());
        assert!(read_snapshot_file(&d.join(&too_big), 1000).is_none());
        assert!(read_snapshot_file(&d.join(&newer), 1_000_000).is_some());
        // 目录里只有坏文件 → None；空目录 → None
        let only_bad = TempDir::new("snap-onlybad");
        fs::write(only_bad.join(&bad_json), b"xxx").unwrap();
        assert!(latest_snapshot_in(&only_bad.path, 1_000_000).is_none());
        let empty = TempDir::new("snap-empty");
        assert!(latest_snapshot_in(&empty.path, 1_000_000).is_none());
    }

    // ---------- 并发 ----------

    #[test]
    fn atomic_write_concurrent_writers_never_tear_or_leave_temps() {
        let d = TempDir::new("atomic-conc");
        let target = d.join("shared.txt");
        let writers = 4usize;
        let rounds = 10usize;
        let mut handles = Vec::new();
        for t in 0..writers {
            let p = target.clone();
            handles.push(std::thread::spawn(move || {
                let mut errs = 0usize;
                for i in 0..rounds {
                    let payload = format!("writer-{t}-round-{i}-").repeat(64);
                    if let Err(e) = atomic_write(&p, payload.as_bytes()) {
                        // 并发替换可能因平台共享冲突失败，但必须是明确错误、不得静默截断
                        assert!(!e.is_empty());
                        errs += 1;
                    }
                }
                errs
            }));
        }
        let mut errs = 0usize;
        for h in handles {
            errs += h.join().unwrap();
        }
        // 最终文件必须是某一次完整写入的 payload，绝不能是半截/交错内容
        let got = String::from_utf8(read_bytes(&target)).expect("最终文件必须是完整 UTF-8 内容");
        let mut matched = false;
        for t in 0..writers {
            for i in 0..rounds {
                if got == format!("writer-{t}-round-{i}-").repeat(64) {
                    matched = true;
                }
            }
        }
        assert!(matched, "torn final content: len={} errs={errs}", got.len());
        // 失败路径也必须清理自己的临时文件
        let leftovers: Vec<_> = fs::read_dir(&d.path)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {:?}", leftovers);
    }

    /// 确定性伪随机长文本（20 组 × 约 2–4K 字符）：验证读取归一幂等、按目标风格写出后再读归一
    /// 可还原，以及基线缓存能以原始字节精确回写。CR 主风格里 lone CR 与换行同形，切到 CR
    /// 后按目标归一（lone CR 也并入换行），这就是「切换风格即按目标归一」的契约。
    ///
    /// 生成时让 lone CR 之后紧跟普通字符，避免出现「lone CR 紧挨换行」（`\r\r\n`）这一
    /// 纯文本协议无法表达的情形；该已知歧义由 `lone_cr_adjacent_to_newline_ambiguity` 单独钉住。
    #[test]
    fn long_random_text_newline_properties() {
        let segs = ["a", "中", "x y", "\n", "\r\n", "\r"];
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = || -> u64 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let mut buf = String::new();
        for round in 0..20 {
            buf.clear();
            while buf.len() < 2048 {
                let pick = (next() % segs.len() as u64) as usize;
                buf.push_str(segs[pick]);
                if pick == 5 {
                    // lone CR 之后接普通字符，避免与后面的换行拼成 `\r\n`
                    buf.push('a');
                }
            }
            let raw = buf.as_str();
            let nl = detect_newline(raw);
            let norm = normalize_content(raw, &nl);
            assert_eq!(normalize_content(&norm, &nl), norm, "归一必须幂等 round={round}");
            // 基线缓存命中时原样写回原始字节
            let mut cache = BaselineCache::new(8, 1 << 20);
            cache.put("long", Arc::new(raw.as_bytes().to_vec()), "utf-8", &nl);
            assert_eq!(
                cache.match_exact("long", &norm, "utf-8", &nl).map(|r| r.as_slice().to_vec()),
                Some(raw.as_bytes().to_vec()),
                "round={round} nl={nl}"
            );
            for target in ["LF", "CRLF", "CR"] {
                let out = apply_newline(&norm, target);
                let reread = normalize_content(&out, target);
                if target == "CR" && norm.contains('\r') {
                    // CR 风格下 lone CR 与换行同形：按目标归一后 lone CR 也成了换行
                    assert_eq!(reread, norm.replace('\r', "\n"), "round={round}");
                } else {
                    assert_eq!(reread, norm, "round={round} target={target}");
                }
                match target {
                    "LF" => assert!(!out.contains("\r\n"), "LF 输出混入 CRLF: round={round}"),
                    "CRLF" => assert_eq!(
                        out.matches('\n').count(),
                        out.matches("\r\n").count(),
                        "CRLF 输出混入 lone LF: round={round}"
                    ),
                    _ => {
                        assert!(!out.contains('\n'), "CR 输出不应含 LF: round={round}");
                        assert!(!out.contains("\r\n"), "CR 输出不应含 CRLF: round={round}");
                    }
                }
            }
            // 完全符合自身主风格的原文件：按主风格重写必然逐字节一致
            let resaved = apply_newline(&norm, &nl);
            let same_style = match nl.as_str() {
                "LF" => !raw.contains('\r'),
                "CRLF" => {
                    raw.matches('\r').count() == raw.matches("\r\n").count()
                        && raw.matches('\n').count() == raw.matches("\r\n").count()
                }
                _ => !raw.contains('\n'),
            };
            assert_eq!(resaved == raw, same_style, "round={round} nl={nl}");
        }
    }

    /// 已知歧义：LF/CRLF 主风格里 lone CR 紧挨在换行之前（原字节含 `\r\r\n`）时，归一后的
    /// content 里会出现 `\r\n` 两个字符（数据 CR + 归一 LF）。content 是纯文本、协议里没有
    /// 转义位，无法再和真正的 CRLF 区分；因此再次归一或编辑后的 apply_newline 会把这对字符
    /// 当成 CRLF 折叠，丢掉那个 lone CR。未修改保存仍经基线逐字节写回，不受影响。
    #[test]
    fn lone_cr_adjacent_to_newline_is_a_documented_ambiguity() {
        // CRLF 主风格：数据 `a` + lone CR + CRLF + `b` + CRLF
        let raw = "a\r\r\nb\r\n";
        assert_eq!(detect_newline(raw), "CRLF");
        let norm = normalize_content(raw, "CRLF");
        assert_eq!(norm, "a\r\nb\n"); // 数据 CR 与归一后的 LF 拼成了 CRLF 外观
        // 再归一一次会被当成 CRLF → lone CR 被吃掉（非幂等），这是该歧义的直接后果
        assert_eq!(normalize_content(&norm, "CRLF"), "a\nb\n");
        // 修改/切风格保存：apply_newline 先并 CRLF，同样丢掉数据 CR
        assert_eq!(apply_newline(&norm, "CRLF"), "a\r\nb\r\n");
        assert_eq!(apply_newline(&norm, "LF"), "a\nb\n");
        // 但「打开 → 不改 → 保存」走基线，仍逐字节一致
        let _g = roundtrip_guard();
        let d = TempDir::new("cr-adjacent");
        let p = d.join("adj.md");
        fs::write(&p, raw.as_bytes()).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!(info.content, norm);
        write_text_file(&p, &info.content, &info.encoding, &info.newline, false).unwrap();
        assert_eq!(read_bytes(&p), raw.as_bytes());

        // LF 主风格同理：`a` + lone CR + CRLF + 两行纯 LF
        let raw = "a\r\r\nb\nc\nd\n";
        assert_eq!(detect_newline(raw), "LF");
        let norm = normalize_content(raw, "LF");
        assert_eq!(norm, "a\r\nb\nc\nd\n");
        assert_eq!(normalize_content(&norm, "LF"), "a\nb\nc\nd\n");
        fs::write(&p, raw.as_bytes()).unwrap();
        let info = read_file_info(&p).unwrap();
        assert_eq!(info.content, norm);
        write_text_file(&p, &info.content, &info.encoding, &info.newline, false).unwrap();
        assert_eq!(read_bytes(&p), raw.as_bytes());
    }
}
