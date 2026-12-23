use crate::{RagError, MAX_PARSE_FILE_SIZE};
use std::borrow::Cow;
use std::fs;
use std::io::{Cursor, Read};
use std::panic::{catch_unwind, AssertUnwindSafe};
use calamine::{open_workbook_auto, Data, Reader as _};
use chardetng::EncodingDetector;
use csv as csv_crate;
use quick_xml::events::Event;
use quick_xml::Reader;
use zip::read::ZipArchive;

/// Run `f`, turning a panic into an error message (parsers can panic on
/// malformed PDFs; that must not take the app down).
fn guard<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(r) => r,
        Err(payload) => {
            let reason = if let Some(s) = payload.downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.clone()
            } else {
                "unknown parser panic".to_string()
            };
            Err(format!("parser panicked: {reason}"))
        }
    }
}

/// Lenient second extractor. `pdf-extract` aborts on the first page, font or
/// content stream it cannot interpret; this walks the pages with lopdf
/// directly and keeps whatever text each page yields. Encrypted documents are
/// opened with the empty user password.
fn extract_pdf_text_lenient(loaded: Result<lopdf::Document, String>) -> Result<String, String> {
    guard(move || {
        let mut doc = loaded?;
        if doc.is_encrypted() {
            doc.decrypt("").map_err(|e| match e {
                lopdf::Error::Decryption(lopdf::encryption::DecryptionError::IncorrectPassword) => {
                    "the PDF is password protected".to_string()
                }
                other => format!("unsupported encryption ({other})"),
            })?;
        }
        let mut out = String::new();
        let mut first_err = None;
        for page in doc.get_pages().keys() {
            for chunk in doc.extract_text_chunks(&[*page]) {
                match chunk {
                    Ok(t) => out.push_str(&t),
                    Err(e) => {
                        first_err.get_or_insert_with(|| e.to_string());
                    }
                }
            }
            out.push('\n');
        }
        if out.chars().all(char::is_whitespace) {
            if let Some(e) = first_err {
                return Err(e);
            }
        }
        Ok(out)
    })
}

/// Most a PDF's streams may inflate to in total. Both extractors decode every
/// stream fully in memory, so a small Flate bomb would otherwise take the app
/// down (report-06 MED-5).
const MAX_PDF_DECODED_BYTES: u64 = 512 * 1024 * 1024;

/// Refuse a PDF whose streams decode to more than `limit` bytes, measured with
/// a bounded inflate so the check itself cannot be bombed.
#[cfg(test)]
fn check_pdf_decoded_size(bytes: &[u8], limit: u64) -> Result<(), String> {
    match lopdf::Document::load_mem(bytes) {
        Ok(doc) => check_doc_decoded_size(&doc, limit),
        // The extractors report a document that will not load.
        Err(_) => Ok(()),
    }
}

/// A stream's `/Filter` as a list of names, references followed. An entry
/// that is not a name (or a reference to one) is kept as an empty name so
/// the chain stops there.
fn filter_chain(doc: &lopdf::Document, dict: &lopdf::Dictionary) -> Vec<Vec<u8>> {
    let deref = |o: &lopdf::Object| -> Option<lopdf::Object> {
        match o {
            lopdf::Object::Reference(id) => doc.get_object(*id).ok().cloned(),
            other => Some(other.clone()),
        }
    };
    let Some(filter) = dict.get(b"Filter").ok().and_then(deref) else {
        return Vec::new();
    };
    let name = |o: &lopdf::Object| match deref(o) {
        Some(lopdf::Object::Name(n)) => n,
        _ => Vec::new(),
    };
    match filter {
        lopdf::Object::Array(items) => items.iter().map(name).collect(),
        other => vec![name(&other)],
    }
}

/// `data` decoded by one filter, at most `room` bytes of it. `None` for a
/// filter the text extractors do not expand (image codecs) or do not know:
/// the chain stops and the bytes so far are what is counted.
fn decode_step(filter: &[u8], data: &[u8], room: u64) -> Option<Vec<u8>> {
    let cap = usize::try_from(room).unwrap_or(usize::MAX);
    match filter {
        b"FlateDecode" | b"Fl" => {
            let mut out = Vec::new();
            let _ = flate2::read::ZlibDecoder::new(data).take(room).read_to_end(&mut out);
            Some(out)
        }
        b"LZWDecode" | b"LZW" => {
            let mut decoder =
                weezl::decode::Decoder::with_tiff_size_switch(weezl::BitOrder::Msb, 8);
            let mut out = Vec::new();
            let mut buf = vec![0u8; 64 * 1024];
            let mut input = data;
            while out.len() < cap {
                let r = decoder.decode_bytes(input, &mut buf);
                input = &input[r.consumed_in..];
                out.extend_from_slice(&buf[..r.consumed_out]);
                match r.status {
                    Ok(weezl::LzwStatus::Ok) if r.consumed_in + r.consumed_out > 0 => {}
                    _ => break,
                }
            }
            out.truncate(cap);
            Some(out)
        }
        b"RunLengthDecode" | b"RL" => {
            let mut out = Vec::new();
            let mut i = 0;
            while i < data.len() && out.len() < cap {
                let n = data[i] as usize;
                if n == 128 {
                    break;
                } else if n < 128 {
                    let end = (i + 1 + n + 1).min(data.len());
                    out.extend_from_slice(&data[(i + 1).min(end)..end]);
                    i = end;
                } else {
                    let Some(&b) = data.get(i + 1) else { break };
                    out.extend(std::iter::repeat(b).take(257 - n));
                    i += 2;
                }
            }
            out.truncate(cap);
            Some(out)
        }
        b"ASCIIHexDecode" | b"AHx" => {
            let digits: Vec<u8> = data
                .iter()
                .take_while(|&&c| c != b'>')
                .filter_map(|&c| (c as char).to_digit(16).map(|d| d as u8))
                .collect();
            Some(digits.chunks(2).map(|p| p[0] << 4 | p.get(1).copied().unwrap_or(0)).collect())
        }
        b"ASCII85Decode" | b"A85" => {
            let mut out = Vec::new();
            let mut group: Vec<u32> = Vec::with_capacity(5);
            for &c in data {
                match c {
                    b'~' => break,
                    b'z' if group.is_empty() => out.extend_from_slice(&[0; 4]),
                    b'!'..=b'u' => {
                        group.push(u32::from(c - b'!'));
                        if group.len() == 5 {
                            let v = group.iter().fold(0u32, |a, d| a.wrapping_mul(85).wrapping_add(*d));
                            out.extend_from_slice(&v.to_be_bytes());
                            group.clear();
                        }
                    }
                    _ => {}
                }
            }
            if group.len() > 1 {
                let n = group.len();
                group.resize(5, 84);
                let v = group.iter().fold(0u32, |a, d| a.wrapping_mul(85).wrapping_add(*d));
                out.extend_from_slice(&v.to_be_bytes()[..n - 1]);
            }
            Some(out)
        }
        _ => None,
    }
}

/// What one stream decodes to, measured through its whole filter chain and
/// never past `room` bytes, so a chain that hides a bomb behind an outer
/// filter (`[/ASCIIHexDecode /FlateDecode]`) or an indirect `/Filter` is
/// counted at its real size.
fn stream_decoded_size(doc: &lopdf::Document, stream: &lopdf::Stream, room: u64) -> u64 {
    let mut data: Cow<[u8]> = Cow::Borrowed(stream.content.as_slice());
    for filter in filter_chain(doc, &stream.dict) {
        match decode_step(&filter, &data, room) {
            Some(next) => data = Cow::Owned(next),
            None => break,
        }
        if data.len() as u64 >= room {
            break;
        }
    }
    data.len() as u64
}

fn check_doc_decoded_size(doc: &lopdf::Document, limit: u64) -> Result<(), String> {
    let mut total: u64 = 0;
    for object in doc.objects.values() {
        let lopdf::Object::Stream(stream) = object else { continue };
        let room = limit.saturating_sub(total) + 1;
        let size = stream_decoded_size(doc, stream, room);
        total = total.saturating_add(size);
        if total > limit {
            return Err(format!(
                "this PDF expands to more than {} MB when decoded, so it was not read",
                limit / (1024 * 1024)
            ));
        }
    }
    Ok(())
}

/// Strict extractor first, lenient lopdf walk second, clear error if both fail.
fn extract_pdf_text(bytes: &[u8]) -> Result<String, RagError> {
    // Loaded once: the size check and the lenient fallback share the parse
    // (only `pdf_extract` loads its own copy).
    let loaded = guard(|| lopdf::Document::load_mem(bytes).map_err(|e| e.to_string()));
    if let Ok(doc) = &loaded {
        guard(|| check_doc_decoded_size(doc, MAX_PDF_DECODED_BYTES)).map_err(RagError::ParseError)?;
    }
    let primary = guard(|| pdf_extract::extract_text_from_mem(bytes).map_err(|e| e.to_string()));
    let primary_err = match primary {
        Ok(t) if t.chars().any(|c| !c.is_whitespace()) => return Ok(t),
        // Parsed but empty: let the fallback try before calling it a scan.
        Ok(t) => {
            return Ok(extract_pdf_text_lenient(loaded).unwrap_or(t));
        }
        Err(e) => e,
    };
    match extract_pdf_text_lenient(loaded) {
        Ok(t) => Ok(t),
        Err(fallback_err) => Err(RagError::ParseError(format!(
            "Could not read this PDF. It may be corrupted, password protected or use unsupported encryption. (primary parser: {primary_err}; fallback parser: {fallback_err})"
        ))),
    }
}

pub fn parse_pdf(file_path: &str) -> Result<String, RagError> {
    let metadata = fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let bytes = fs::read(file_path)?;
    let text = extract_pdf_text(&bytes)?;

    // Validate that the PDF has extractable text (not image-based/scanned)
    // Count meaningful characters (excluding whitespace)
    let meaningful_chars = text.chars()
        .filter(|c| !c.is_whitespace())
        .count();

    // Require at least 50 non-whitespace characters to consider it a text PDF
    // This threshold filters out PDFs that are purely images or scanned documents
    if meaningful_chars < 50 {
        return Err(RagError::ParseError(
            "PDF appears to be image-based or scanned. OCR is not supported yet. Please use a text-based PDF.".to_string()
        ));
    }

    Ok(text)
}

pub fn parse_text(file_path: &str) -> Result<String, RagError> {
    read_text_auto(file_path)
}

/// Parse a document, refusing credential and browser-profile locations.
pub fn parse_document(file_path: &str, file_type: &str) -> Result<String, RagError> {
    let path = std::path::Path::new(file_path);
    let resolved = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    if jan_utils::path_policy::is_sensitive_path(&resolved) {
        return Err(RagError::ParseError(format!(
            "{file_path} is not readable: it is in a protected location"
        )));
    }
    parse_document_impl(file_path, file_type)
}

fn parse_document_impl(file_path: &str, file_type: &str) -> Result<String, RagError> {
    match file_type.to_lowercase().as_str() {
        "pdf" | "application/pdf" => parse_pdf(file_path),
        "txt" | "text/plain" | "md" | "text/markdown"
        // JavaScript / TypeScript
        | "js" | "mjs" | "cjs" | "ts" | "mts" | "cts" | "jsx" | "tsx"
        // Python
        | "py" | "pyw" | "pyi"
        // C / C++
        | "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx"
        // Systems languages
        | "rs" | "go" | "swift" | "zig"
        // JVM languages
        | "java" | "kt" | "kts" | "scala" | "groovy" | "clj" | "cljs" | "hs" | "lhs" | "ml" | "mli" | "f" | "f77" | "f90" | "f95" | "f03" | "f08"
        // Scripting languages
        | "rb" | "php" | "lua" | "pl" | "pm" | "r" | "jl" | "vbs" | "asm" | "s" | "m" | "mm" | "pas" | "pp" | "erl" | "hrl" | "ex" | "exs"
        // .NET
        | "cs" | "fs" | "vb" | "xaml" | "csproj" | "sln"
        // CUDA
        | "cu" | "cuh"
        // Shaders
        | "hlsl" | "glsl" | "cg" | "shader"
        // Shell
        | "sh" | "bash" | "zsh" | "fish" | "ps1" | "psm1" | "bat" | "cmd"
        // Web
        | "css" | "scss" | "sass" | "less" | "vue" | "svelte" | "astro" | "asp" | "aspx" | "jsp"
        // Data / config formats
        | "json" | "jsonc" | "yaml" | "yml" | "toml" | "xml" | "ini"
        | "cfg" | "conf" | "config" | "env" | "properties" | "lock"
        // Query / markup
        | "sql" | "graphql" | "gql" | "tex" | "rst" | "adoc" | "textile"
        // Misc text
        | "log" | "diff" | "patch" | "gitignore" | "dockerfile" | "makefile" | "cmake" => parse_text(file_path),
        "csv" | "text/csv" => parse_csv(file_path),
        // Excel family via calamine
        "xlsx"
        | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        | "xls"
        | "application/vnd.ms-excel"
        | "ods"
        | "application/vnd.oasis.opendocument.spreadsheet" => parse_spreadsheet(file_path),
        // PowerPoint
        "pptx"
        | "application/vnd.openxmlformats-officedocument.presentationml.presentation" => parse_pptx(file_path),
        // HTML
        "html" | "htm" | "xhtml" | "text/html" | "application/xhtml+xml" => {
            parse_html(file_path)
        }
        "docx"
        | "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => {
            parse_docx(file_path)
        }
        other => {
            // Try MIME sniffing when extension or MIME is unknown
            match infer::get_from_path(file_path) {
                Ok(Some(k)) => {
                    let mime = k.mime_type();
                    // Guard against infinite recursion if mime matches the unknown extension
                    if mime != other {
                        return parse_document_impl(file_path, mime);
                    }
                    Err(RagError::UnsupportedFileType(other.to_string()))
                }
                _ => {
                    // infer found no magic bytes: plain text only. Sniff the first
                    // 8 KiB so unknown binary is rejected instead of decoded as text.
                    let mut head = vec![0u8; 8192];
                    let n = fs::File::open(file_path)?.read(&mut head)?;
                    head.truncate(n);
                    let valid = match std::str::from_utf8(&head) {
                        Ok(_) => true,
                        // A multi-byte character cut by the 8 KiB window is fine.
                        Err(e) => n == 8192 && e.error_len().is_none(),
                    };
                    if head.contains(&0) || !valid {
                        return Err(RagError::UnsupportedFileType(other.to_string()));
                    }
                    parse_text(file_path)
                }
            }
        }
    }
}

/// Ceiling for the decompressed size of one XML part inside an OOXML zip. The
/// 200MB limit on the compressed file does not bound what a small archive
/// inflates to.
const MAX_ZIP_ENTRY_BYTES: u64 = 64 * 1024 * 1024;

/// Read a zip entry as text, refusing one that inflates past the cap.
fn read_zip_entry_capped<R: Read>(entry: R, declared: u64) -> Result<String, RagError> {
    if declared > MAX_ZIP_ENTRY_BYTES {
        return Err(RagError::ParseError(
            "Document part is too large once decompressed".to_string(),
        ));
    }
    let mut out = String::new();
    // Declared sizes can lie; the take() is the real bound.
    entry
        .take(MAX_ZIP_ENTRY_BYTES + 1)
        .read_to_string(&mut out)
        .map_err(|e| RagError::ParseError(e.to_string()))?;
    if out.len() as u64 > MAX_ZIP_ENTRY_BYTES {
        return Err(RagError::ParseError(
            "Document part is too large once decompressed".to_string(),
        ));
    }
    Ok(out)
}

fn parse_docx(file_path: &str) -> Result<String, RagError> {
    let metadata = std::fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let file = std::fs::File::open(file_path)?;
    let mut zip = ZipArchive::new(file).map_err(|e| RagError::ParseError(e.to_string()))?;

    // Standard DOCX stores document text at word/document.xml
    let mut doc_xml = match zip.by_name("word/document.xml") {
        Ok(f) => f,
        Err(_) => return Err(RagError::ParseError("document.xml not found".into())),
    };
    let declared = doc_xml.size();
    let xml_content = read_zip_entry_capped(&mut doc_xml, declared)?;

    // Parse XML and extract text from w:t nodes; add newlines on w:p boundaries
    let mut reader = Reader::from_str(&xml_content);
    // No trim_text: quick-xml 0.38+ splits text at every entity reference,
    // and trimming each piece would eat the spaces around "&amp;".
    let mut buf = Vec::new();
    let mut result = String::new();
    let mut in_text = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name: String = reader
                    .decoder()
                    .decode(e.name().as_ref())
                    .unwrap_or(Cow::Borrowed(""))
                    .into_owned();
                if name.ends_with(":t") || name == "w:t" || name == "t" {
                    in_text = true;
                }
            }
            Ok(Event::End(e)) => {
                let name: String = reader
                    .decoder()
                    .decode(e.name().as_ref())
                    .unwrap_or(Cow::Borrowed(""))
                    .into_owned();
                if name.ends_with(":t") || name == "w:t" || name == "t" {
                    in_text = false;
                    result.push(' ');
                }
                if name.ends_with(":p") || name == "w:p" || name == "p" {
                    // Paragraph end – add newline
                    result.push_str("\n\n");
                }
            }
            Ok(Event::Text(t)) => {
                if in_text {
                    result.push_str(&t.decode().unwrap_or_default());
                }
            }
            // quick-xml 0.38+ reports `&amp;`, `&#x41;` and friends as their
            // own events instead of unescaping them inside Text.
            Ok(Event::GeneralRef(r)) => {
                if in_text {
                    push_entity(&mut result, &r);
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(RagError::ParseError(e.to_string())),
            _ => {}
        }
    }

    // Normalize whitespace
    let normalized = result
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(normalized)
}

fn parse_csv(file_path: &str) -> Result<String, RagError> {
    let metadata = fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let mut rdr = csv_crate::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_path(file_path)
        .map_err(|e| RagError::ParseError(e.to_string()))?;
    // Re-serialise through the csv writer so a cell holding the delimiter, a
    // quote or a newline stays one cell instead of shifting the columns after it.
    let mut wtr = csv_crate::WriterBuilder::new()
        .flexible(true)
        .from_writer(Vec::new());
    for rec in rdr.records() {
        let rec = rec.map_err(|e| RagError::ParseError(e.to_string()))?;
        wtr.write_record(&rec)
            .map_err(|e| RagError::ParseError(e.to_string()))?;
    }
    let bytes = wtr
        .into_inner()
        .map_err(|e| RagError::ParseError(e.to_string()))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Renders a cell for the model. Date cells arrive as Excel serial numbers,
/// which a model cannot read as dates, so they become ISO 8601 text.
/// calamine resolves the 1900/1904 epoch in `to_ymd_hms_milli` (0.37 also
/// keeps an `x15:workbookPr` extension from resetting the 1904 flag).
fn format_cell(cell: &Data) -> String {
    match cell {
        Data::DateTime(dt) if dt.is_duration() => excel_duration(dt.as_f64()),
        Data::DateTime(dt) => excel_datetime(dt),
        other => other.to_string(),
    }
}

fn excel_datetime(dt: &calamine::ExcelDateTime) -> String {
    let serial = dt.as_f64();
    if !serial.is_finite() || serial < 0.0 {
        return serial.to_string();
    }
    let (y, mo, d, h, mi, s, ms) = dt.to_ymd_hms_milli();
    // Round to whole seconds: 10:00:00 as a float sits just below the exact value.
    let total_secs = (h as u32 * 3600 + mi as u32 * 60 + s as u32) + u32::from(ms >= 500);
    // Rounding up from 23:59:59.5 reaches the next day: carry it into the date.
    let (y, mo, d) = if total_secs >= 86_400 {
        next_day(i64::from(y), i64::from(mo), i64::from(d))
    } else {
        (i64::from(y), i64::from(mo), i64::from(d))
    };
    let time = format!(
        "{:02}:{:02}:{:02}",
        (total_secs / 3600) % 24,
        total_secs % 3600 / 60,
        total_secs % 60
    );
    // A serial below one is a bare time of day; the date part is Excel's "day 0".
    if serial < 1.0 {
        return time;
    }
    let date = format!("{:04}-{:02}-{:02}", y, mo, d);
    if total_secs == 0 {
        date
    } else {
        format!("{}T{}", date, time)
    }
}

/// The calendar day after `y-m-d` (proleptic Gregorian).
fn next_day(y: i64, m: i64, d: i64) -> (i64, i64, i64) {
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let days = match m {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if d < days {
        (y, m, d + 1)
    } else if m < 12 {
        (y, m + 1, 1)
    } else {
        (y + 1, 1, 1)
    }
}

/// Renders an Excel duration (fractional days) as elapsed `[h]:mm:ss`.
fn excel_duration(days: f64) -> String {
    if !days.is_finite() {
        return days.to_string();
    }
    let total_secs = (days * 86_400.0).round() as i64;
    let sign = if total_secs < 0 { "-" } else { "" };
    let secs = total_secs.abs();
    format!("{}{}:{:02}:{:02}", sign, secs / 3600, secs % 3600 / 60, secs % 60)
}

/// Ceiling for everything an xlsx/ods archive inflates to. calamine reads
/// whole parts into memory, so a small zip bomb would otherwise take the app
/// down before any parse error could be reported.
const MAX_SPREADSHEET_INFLATED_BYTES: u64 = 512 * 1024 * 1024;

/// Inflate every entry into a sink and fail once the total passes `cap`.
/// Declared sizes can lie, so the bytes are counted, not the headers. A file
/// that is not a zip (legacy .xls) has nothing to check.
fn check_zip_inflated_size(file_path: &str, cap: u64) -> Result<(), RagError> {
    let Ok(mut zip) = ZipArchive::new(fs::File::open(file_path)?) else {
        return Ok(());
    };
    let mut total: u64 = 0;
    for i in 0..zip.len() {
        let entry = zip
            .by_index(i)
            .map_err(|e| RagError::ParseError(e.to_string()))?;
        total += std::io::copy(&mut entry.take(cap - total + 1), &mut std::io::sink())
            .map_err(|e| RagError::ParseError(e.to_string()))?;
        if total > cap {
            return Err(RagError::ParseError(
                "Spreadsheet is too large once decompressed".to_string(),
            ));
        }
    }
    Ok(())
}

fn parse_spreadsheet(file_path: &str) -> Result<String, RagError> {
    let metadata = fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    check_zip_inflated_size(file_path, MAX_SPREADSHEET_INFLATED_BYTES)?;
    let mut workbook = open_workbook_auto(file_path)
        .map_err(|e| RagError::ParseError(e.to_string()))?;
    let mut out = String::new();
    'sheets: for sheet_name in workbook.sheet_names().to_owned() {
        if let Ok(range) = workbook.worksheet_range(&sheet_name) {
            if append_capped(&mut out, &format!("# Sheet: {}\n", sheet_name), MAX_SPREADSHEET_OUTPUT_BYTES) {
                break 'sheets;
            }
            let rows: Vec<String> = range
                .rows()
                .take(MAX_ROWS_PER_SHEET)
                .map(|row| row.iter().map(format_cell).collect::<Vec<_>>().join("\t"))
                .collect();
            // Trailing all-empty rows are just tab runs; drop them.
            let keep = rows
                .iter()
                .rposition(|r| !r.trim_matches('\t').is_empty())
                .map_or(0, |i| i + 1);
            for row in &rows[..keep] {
                if append_capped(&mut out, row, MAX_SPREADSHEET_OUTPUT_BYTES)
                    || append_capped(&mut out, "\n", MAX_SPREADSHEET_OUTPUT_BYTES)
                {
                    break 'sheets;
                }
            }
            out.push('\n');
        }
    }
    Ok(out)
}

/// Max bytes of text a spreadsheet may produce.
const MAX_SPREADSHEET_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
/// Max rows read from one sheet.
const MAX_ROWS_PER_SHEET: usize = 200_000;

/// Append `s` unless it would pass `cap`; on overflow add a truncation note
/// and return true so the caller stops.
fn append_capped(out: &mut String, s: &str, cap: usize) -> bool {
    if out.len() + s.len() > cap {
        out.push_str("\n[output truncated at 32 MB]\n");
        return true;
    }
    out.push_str(s);
    false
}

/// Sort key for `ppt/slides/slideN.xml`: numeric N; unparsable names last.
fn slide_sort_key(name: &str) -> (u64, String) {
    let n = name
        .rsplit('/')
        .next()
        .and_then(|f| f.strip_prefix("slide"))
        .and_then(|f| f.strip_suffix(".xml"))
        .and_then(|d| d.parse::<u64>().ok())
        .unwrap_or(u64::MAX);
    (n, name.to_string())
}

fn parse_pptx(file_path: &str) -> Result<String, RagError> {
    let metadata = std::fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let file = std::fs::File::open(file_path)?;
    let mut zip = ZipArchive::new(file).map_err(|e| RagError::ParseError(e.to_string()))?;

    // Collect slide files: ppt/slides/slide*.xml
    // `file_names` reads the central directory only; `by_index` would build a
    // decompressing reader for every entry just to get its name.
    let mut slides: Vec<String> = zip
        .file_names()
        .filter_map(|n| n.ok())
        .filter(|n| n.starts_with("ppt/slides/") && n.ends_with(".xml"))
        .map(|n| n.into_owned())
        .collect();
    slides.sort_by_key(|n| slide_sort_key(n));

    let mut output = String::new();
    for slide_name in slides {
        let mut file = zip.by_name(&slide_name).map_err(|e| RagError::ParseError(e.to_string()))?;
        let declared = file.size();
        let xml = read_zip_entry_capped(&mut file, declared)?;
        if output.len() as u64 > MAX_ZIP_ENTRY_BYTES {
            return Err(RagError::ParseError(
                "Presentation text is too large".to_string(),
            ));
        }
        output.push_str(&extract_pptx_text(&xml));
        output.push_str("\n\n");
    }
    Ok(output)
}

fn extract_pptx_text(xml: &str) -> String {
    let mut reader = Reader::from_str(xml);
    // No trim_text: quick-xml 0.38+ splits text at every entity reference,
    // and trimming each piece would eat the spaces around "&amp;".
    let mut buf = Vec::new();
    let mut result = String::new();
    let mut in_text = false;
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name: String = reader
                    .decoder()
                    .decode(e.name().as_ref())
                    .unwrap_or(Cow::Borrowed(""))
                    .into_owned();
                if name.ends_with(":t") || name == "a:t" || name == "t" {
                    in_text = true;
                }
            }
            Ok(Event::End(e)) => {
                let name: String = reader
                    .decoder()
                    .decode(e.name().as_ref())
                    .unwrap_or(Cow::Borrowed(""))
                    .into_owned();
                if name.ends_with(":t") || name == "a:t" || name == "t" {
                    in_text = false;
                    result.push(' ');
                }
            }
            Ok(Event::Text(t)) => {
                if in_text {
                    result.push_str(&t.decode().unwrap_or_default());
                }
            }
            // quick-xml 0.38+ reports `&amp;`, `&#x41;` and friends as their
            // own events instead of unescaping them inside Text.
            Ok(Event::GeneralRef(r)) => {
                if in_text {
                    push_entity(&mut result, &r);
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    result
}

/// Append the text an entity reference stands for: a character reference
/// (`&#65;`, `&#x41;`) or one of the five predefined XML entities. Anything
/// else (a DTD-defined entity) is dropped, as `unescape` used to reject it.
fn push_entity(out: &mut String, r: &quick_xml::events::BytesRef<'_>) {
    if let Ok(Some(ch)) = r.resolve_char_ref() {
        out.push(ch);
        return;
    }
    if let Ok(name) = r.decode() {
        if let Some(text) = quick_xml::escape::resolve_predefined_entity(&name) {
            out.push_str(text);
        }
    }
}

fn parse_html(file_path: &str) -> Result<String, RagError> {
    let html = read_text_auto(file_path)?;
    // 80-column wrap default
    Ok(html2text::from_read(Cursor::new(html), 80))
}

fn read_text_auto(file_path: &str) -> Result<String, RagError> {
    let metadata = fs::metadata(file_path)?;
    if metadata.len() > MAX_PARSE_FILE_SIZE {
        return Err(RagError::ParseError("File too large (max 200MB)".to_string()));
    }
    let bytes = fs::read(file_path)?;
    // Detect encoding
    let mut detector = EncodingDetector::new();
    detector.feed(&bytes, true);
    let enc = detector.guess(None, true);
    let (decoded, _, had_errors) = enc.decode(&bytes);
    if had_errors {
        // fallback to UTF-8 lossy
        Ok(String::from_utf8_lossy(&bytes).to_string())
    } else {
        Ok(decoded.to_string())
    }
}

#[cfg(test)]
mod tests {
    //! #228: parser coverage. Fixtures are built in a per-test temp dir so no
    //! binary files live in the repo.
    use super::*;
    use std::io::Write;
    use std::path::PathBuf;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!(
                "rag-parser-{tag}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }

        fn file(&self, name: &str, bytes: &[u8]) -> String {
            let path = self.0.join(name);
            fs::write(&path, bytes).unwrap();
            path.to_string_lossy().into_owned()
        }

        fn zip(&self, name: &str, entries: &[(&str, &str)]) -> String {
            let path = self.0.join(name);
            let file = fs::File::create(&path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            for (entry, body) in entries {
                zip.start_file(*entry, zip::write::SimpleFileOptions::default())
                    .unwrap();
                zip.write_all(body.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
            path.to_string_lossy().into_owned()
        }

        /// A sparse file just over the parse limit, without writing 200 MB.
        fn oversized(&self, name: &str) -> String {
            let path = self.0.join(name);
            let file = fs::File::create(&path).unwrap();
            file.set_len(MAX_PARSE_FILE_SIZE + 1).unwrap();
            path.to_string_lossy().into_owned()
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn spreadsheet_zip_bomb_is_refused_by_inflated_size() {
        let dir = TempDir::new("zipbomb");
        let body = "0".repeat(4096);
        let path = dir.zip("bomb.xlsx", &[("a.xml", &body), ("b.xml", &body)]);
        assert!(check_zip_inflated_size(&path, 8192).is_ok());
        assert!(is_too_large(check_zip_inflated_size(&path, 8191).unwrap_err()));
        let plain = dir.file("old.xls", b"not a zip");
        assert!(check_zip_inflated_size(&plain, 1).is_ok());
    }

    fn is_too_large(err: RagError) -> bool {
        matches!(err, RagError::ParseError(ref m) if m.contains("too large"))
    }

    #[test]
    fn read_text_auto_reads_utf8() {
        let dir = TempDir::new("utf8");
        let path = dir.file("a.txt", "hello \u{00E9}t\u{00E9} \u{65E5}\u{672C}\n".as_bytes());
        assert_eq!(read_text_auto(&path).unwrap(), "hello \u{00E9}t\u{00E9} \u{65E5}\u{672C}\n");
    }

    #[test]
    fn read_text_auto_decodes_a_legacy_encoding() {
        let dir = TempDir::new("latin");
        // windows-1252 French text: not valid UTF-8.
        let bytes: Vec<u8> = b"Le caf\xE9 cr\xE8me de la r\xE9gion est tr\xE8s appr\xE9ci\xE9 \
            par les habitu\xE9s du march\xE9, \xE0 c\xF4t\xE9 de l'\xE9glise.\n".to_vec();
        assert!(std::str::from_utf8(&bytes).is_err());
        let path = dir.file("latin.txt", &bytes);
        let text = read_text_auto(&path).unwrap();
        assert!(text.contains("caf\u{00E9}"), "{text}");
    }

    #[test]
    fn parse_document_refuses_ssh_dir() {
        let dir = TempDir::new("ssh");
        let ssh = dir.0.join(".ssh");
        fs::create_dir_all(&ssh).unwrap();
        let path = ssh.join("notes.txt");
        fs::write(&path, b"secret").unwrap();
        let err = parse_document(&path.to_string_lossy(), "txt").unwrap_err();
        assert!(matches!(err, RagError::ParseError(_)), "{err:?}");
    }

    #[test]
    fn binary_unknown_type_is_rejected() {
        let dir = TempDir::new("bin");
        let path = dir.file("blob.zzq", &[0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x10]);
        assert!(parse_document(&path, "zzq").is_err());
    }

    #[test]
    fn unknown_text_type_still_parses() {
        let dir = TempDir::new("txt");
        let path = dir.file("notes.zzq", b"plain words here\n");
        assert_eq!(parse_document(&path, "zzq").unwrap(), "plain words here\n");
    }

    #[test]
    fn every_parser_rejects_an_oversized_file() {
        let dir = TempDir::new("big");
        for ext in ["txt", "csv", "html", "pdf", "docx", "pptx", "xlsx"] {
            let path = dir.oversized(&format!("big.{ext}"));
            let err = parse_document(&path, ext).unwrap_err();
            assert!(is_too_large(err), "{ext} accepted an oversized file");
        }
    }

    #[test]
    fn parse_csv_quotes_cells_and_tolerates_ragged_rows() {
        let dir = TempDir::new("csv");
        let path = dir.file("a.csv", b"name,qty\napple,3\n\"b, c\",4,extra\n");
        let text = parse_document(&path, "csv").unwrap();
        assert_eq!(text, "name,qty\napple,3\n\"b, c\",4,extra\n");
    }

    fn dt(v: f64) -> Data {
        Data::DateTime(calamine::ExcelDateTime::new(v, calamine::ExcelDateTimeType::DateTime, false))
    }

    #[test]
    fn excel_dates_render_as_iso() {
        assert_eq!(format_cell(&dt(45123.0)), "2023-07-16");
        assert_eq!(format_cell(&dt(45123.5)), "2023-07-16T12:00:00");
        assert_eq!(format_cell(&dt(0.75)), "18:00:00");
        assert_eq!(format_cell(&dt(44927.0 + 10.0 / 24.0)), "2023-01-01T10:00:00");
        // 23:59:59.5 rounds up into the next day, month and year.
        let almost = 45123.0 + 86_399.5 / 86_400.0;
        assert_eq!(format_cell(&dt(almost)), "2023-07-17T00:00:00");
        assert_eq!(format_cell(&dt(44926.0 + 86_399.5 / 86_400.0)), "2023-01-01T00:00:00");
    }

    #[test]
    fn excel_durations_render_as_elapsed_time() {
        let d = Data::DateTime(calamine::ExcelDateTime::new(
            1.5,
            calamine::ExcelDateTimeType::TimeDelta,
            false,
        ));
        assert_eq!(format_cell(&d), "36:00:00");
    }

    #[test]
    fn serial_in_a_1904_workbook_is_the_same_calendar_date() {
        // 2023-07-16 is 45123 in the 1900 system and 43661 in the 1904 one.
        let d = Data::DateTime(calamine::ExcelDateTime::new(
            43661.0,
            calamine::ExcelDateTimeType::DateTime,
            true,
        ));
        assert_eq!(format_cell(&d), "2023-07-16");
    }

    /// A 1904-epoch xlsx read end to end. The `x15:workbookPr` extension is
    /// what Excel writes beside it; calamine before 0.37 let it reset the
    /// 1904 flag, shifting every date by four years.
    #[test]
    fn xlsx_1904_workbook_dates_survive_the_calamine_read() {
        const REL: &str = r#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#;
        let root_rels = format!(
            r#"{REL}<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#
        );
        let wb_rels = format!(
            r#"{REL}<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>"#
        );
        let dir = TempDir::new("xlsx1904");
        let path = dir.zip(
            "date1904.xlsx",
            &[
                (
                    "[Content_Types].xml",
                    r#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>"#,
                ),
                ("_rels/.rels", &root_rels),
                (
                    "xl/workbook.xml",
                    r#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:x15="http://schemas.microsoft.com/office/spreadsheetml/2010/11/main"><workbookPr date1904="1"/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets><extLst><ext uri="{140A7094-0E35-4892-8432-C4D2E57EDEB5}"><x15:workbookPr chartTrackingRefBase="1"/></ext></extLst></workbook>"#,
                ),
                ("xl/_rels/workbook.xml.rels", &wb_rels),
                (
                    "xl/styles.xml",
                    r#"<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>when</t></is></c><c r="B1" s="1"><v>43661.5</v></c></row></sheetData></worksheet>"#,
                ),
            ],
        );
        assert_eq!(
            parse_spreadsheet(&path).unwrap(),
            "# Sheet: Data\nwhen\t2023-07-16T12:00:00\n\n"
        );
    }

    #[test]
    fn non_date_cells_pass_through() {
        assert_eq!(format_cell(&Data::Float(2.5)), "2.5");
        assert_eq!(format_cell(&Data::Empty), "");
        assert_eq!(format_cell(&Data::DateTimeIso("2024-02-29".into())), "2024-02-29");
    }

    #[test]
    fn parse_csv_reports_invalid_utf8_as_an_error() {
        let dir = TempDir::new("csvbad");
        let path = dir.file("bad.csv", b"a,b\n\xFF\xFE,c\n");
        assert!(matches!(parse_document(&path, "csv"), Err(RagError::ParseError(_))));
    }

    #[test]
    fn parse_xhtml_like_html() {
        let dir = TempDir::new("xhtml");
        let path = dir.file(
            "a.xhtml",
            b"<?xml version=\"1.0\"?><html xmlns=\"http://www.w3.org/1999/xhtml\"><body><p>Some <b>bold</b> text.</p></body></html>",
        );
        let text = parse_document(&path, "xhtml").unwrap();
        assert!(text.contains("bold"), "{text}");
        assert!(!text.contains("<p>"), "{text}");
    }

    #[test]
    fn parse_html_strips_markup() {
        let dir = TempDir::new("html");
        let path = dir.file(
            "a.html",
            b"<html><body><h1>Title</h1><p>Some <b>bold</b> text.</p><script>x()</script></body></html>",
        );
        let text = parse_document(&path, "html").unwrap();
        assert!(text.contains("Title"), "{text}");
        assert!(text.contains("bold"), "{text}");
        assert!(!text.contains("<p>"), "{text}");
        // Asked for as plain text it keeps its markup: that is how a chat puts
        // an attached HTML file in the prompt.
        let source = parse_document(&path, "text/plain").unwrap();
        assert!(source.contains("<b>bold</b>"), "{source}");
        assert!(source.contains("<script>x()</script>"), "{source}");
    }

    #[test]
    fn parse_docx_extracts_paragraph_text() {
        let dir = TempDir::new("docx");
        let path = dir.zip(
            "a.docx",
            &[(
                "word/document.xml",
                r#"<?xml version="1.0"?><w:document xmlns:w="w"><w:body><w:p><w:r><w:t>First &amp; one</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:body></w:document>"#,
            )],
        );
        let text = parse_document(&path, "docx").unwrap();
        assert_eq!(text, "First & one\nSecond");
    }

    #[test]
    fn parse_docx_without_document_xml_is_an_error() {
        let dir = TempDir::new("docxbad");
        let path = dir.zip("a.docx", &[("word/other.xml", "<x/>")]);
        let err = parse_document(&path, "docx").unwrap_err();
        assert!(matches!(err, RagError::ParseError(ref m) if m.contains("document.xml")));
    }

    #[test]
    fn a_non_zip_office_file_is_an_error_not_a_panic() {
        let dir = TempDir::new("notzip");
        for ext in ["docx", "pptx", "xlsx"] {
            let path = dir.file(&format!("a.{ext}"), b"this is not a zip archive");
            assert!(parse_document(&path, ext).is_err(), "{ext}");
        }
    }

    #[test]
    fn parse_pptx_reads_slides_in_order() {
        let dir = TempDir::new("pptx");
        let path = dir.zip(
            "a.pptx",
            &[
                ("ppt/slides/slide10.xml", r#"<p:sld xmlns:a="a" xmlns:p="p"><a:t>Tenth slide</a:t></p:sld>"#),
                ("ppt/slides/slide2.xml", r#"<p:sld xmlns:a="a" xmlns:p="p"><a:t>Second slide</a:t></p:sld>"#),
                ("ppt/slides/slide1.xml", r#"<p:sld xmlns:a="a" xmlns:p="p"><a:t>First slide</a:t></p:sld>"#),
                ("ppt/presentation.xml", "<p:presentation/>"),
            ],
        );
        let text = parse_document(&path, "pptx").unwrap();
        let first = text.find("First slide").expect("slide 1 text");
        let second = text.find("Second slide").expect("slide 2 text");
        let tenth = text.find("Tenth slide").expect("slide 10 text");
        assert!(first < second && second < tenth, "{text}");
    }

    #[test]
    fn append_capped_stops_at_cap() {
        let mut out = String::new();
        assert!(!append_capped(&mut out, "abcd", 6));
        assert!(append_capped(&mut out, "efg", 6));
        assert!(out.starts_with("abcd"));
        assert!(out.contains("[output truncated at 32 MB]"));
        assert!(!out.contains("efg"));
    }

    #[test]
    fn slide_sort_key_orders_numerically_unparsable_last() {
        let mut v = vec![
            "ppt/slides/slide10.xml".to_string(),
            "ppt/slides/zzz.xml".to_string(),
            "ppt/slides/slide2.xml".to_string(),
            "ppt/slides/slide1.xml".to_string(),
        ];
        v.sort_by_key(|n| slide_sort_key(n));
        assert_eq!(
            v,
            ["ppt/slides/slide1.xml", "ppt/slides/slide2.xml", "ppt/slides/slide10.xml", "ppt/slides/zzz.xml"]
        );
    }

    #[test]
    fn a_malformed_pdf_is_an_error_not_a_panic() {
        let dir = TempDir::new("pdf");
        let path = dir.file("a.pdf", b"%PDF-1.4\nthis is truncated garbage");
        assert!(matches!(parse_document(&path, "pdf"), Err(RagError::ParseError(_))));
    }

    /// A structurally valid one-page PDF whose page draws nothing, with a real
    /// xref table so lopdf loads it without falling back to recovery.
    fn blank_pdf() -> Vec<u8> {
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 4 0 R >>",
            "<< /Length 0 >>\nstream\n\nendstream",
        ];
        let mut pdf = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", i + 1, body).as_bytes());
        }
        let xref_at = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        pdf.extend_from_slice(b"0000000000 65535 f \n");
        for off in offsets {
            pdf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
                objects.len() + 1,
                xref_at
            )
            .as_bytes(),
        );
        pdf
    }

    /// Build a PDF from object bodies (1-based ids) with a real xref table.
    fn build_pdf(objects: &[String], trailer_extra: &str) -> Vec<u8> {
        let mut pdf = b"%PDF-1.4
".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{} 0 obj
{}
endobj
", i + 1, body).as_bytes());
        }
        let xref_at = pdf.len();
        pdf.extend_from_slice(format!("xref
0 {}
", objects.len() + 1).as_bytes());
        // The space before the newline is part of the 20-byte xref entry; it is
        // written as an escape so the source carries no trailing whitespace.
        pdf.extend_from_slice(b"0000000000 65535 f \n");
        for off in offsets {
            pdf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer
<< /Size {} /Root 1 0 R {} >>
startxref
{}
%%EOF
",
                objects.len() + 1,
                trailer_extra,
                xref_at
            )
            .as_bytes(),
        );
        pdf
    }

    fn stream(body: &str) -> String {
        format!("<< /Length {} >>
stream
{}
endstream", body.len(), body)
    }

    const SENTENCE: &str =
        "The quick brown fox jumps over the lazy dog while the PDF fallback extractor keeps reading";

    /// Page 1 is ordinary text. Page 2 selects a font whose resource points at
    /// an object that does not exist, which the strict extractor rejects.
    fn pdf_with_a_broken_second_page() -> Vec<u8> {
        let page1 = stream(&format!("BT /F1 12 Tf 20 100 Td ({SENTENCE}) Tj ET"));
        let page2 = stream("BT /F9 12 Tf 20 100 Td (Second page text) Tj ET");
        build_pdf(
            &[
                "<< /Type /Catalog /Pages 2 0 R >>".into(),
                "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>".into(),
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>".into(),
                page1,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << /Font << /F9 99 0 R >> >> /Contents 6 0 R >>".into(),
                page2,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into(),
            ],
            "",
        )
    }

    #[test]
    fn a_pdf_whose_streams_inflate_past_the_cap_is_refused() {
        use std::io::Write;
        let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
        z.write_all(&vec![b' '; 4 * 1024 * 1024]).unwrap();
        let packed = z.finish().unwrap();
        let mut doc = lopdf::Document::with_version("1.5");
        let mut dict = lopdf::Dictionary::new();
        dict.set("Filter", lopdf::Object::Name(b"FlateDecode".to_vec()));
        doc.add_object(lopdf::Stream::new(dict, packed));
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        assert!(check_pdf_decoded_size(&bytes, 1024 * 1024).is_err());
        assert!(check_pdf_decoded_size(&bytes, 8 * 1024 * 1024).is_ok());
    }

    /// The bomb hidden behind an indirect `/Filter`, an outer hex filter, or
    /// LZW is still measured at its real size.
    #[test]
    fn a_bomb_behind_an_indirect_or_chained_filter_is_refused() {
        use std::io::Write;
        let plain = vec![b' '; 4 * 1024 * 1024];
        let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
        z.write_all(&plain).unwrap();
        let packed = z.finish().unwrap();
        let (mb, eight) = (1024 * 1024, 8 * 1024 * 1024);

        let mut doc = lopdf::Document::with_version("1.5");
        let name = doc.add_object(lopdf::Object::Name(b"FlateDecode".to_vec()));
        let mut dict = lopdf::Dictionary::new();
        dict.set("Filter", lopdf::Object::Reference(name));
        doc.add_object(lopdf::Stream::new(dict, packed.clone()));
        assert!(check_doc_decoded_size(&doc, mb).is_err());
        assert!(check_doc_decoded_size(&doc, eight).is_ok());

        let mut doc = lopdf::Document::with_version("1.5");
        let hex: String = packed.iter().map(|b| format!("{b:02x}")).collect::<String>() + ">";
        let mut dict = lopdf::Dictionary::new();
        dict.set(
            "Filter",
            lopdf::Object::Array(vec![
                lopdf::Object::Name(b"ASCIIHexDecode".to_vec()),
                lopdf::Object::Name(b"FlateDecode".to_vec()),
            ]),
        );
        doc.add_object(lopdf::Stream::new(dict, hex.into_bytes()));
        assert!(check_doc_decoded_size(&doc, mb).is_err());
        assert!(check_doc_decoded_size(&doc, eight).is_ok());

        let mut doc = lopdf::Document::with_version("1.5");
        let lzw = weezl::encode::Encoder::with_tiff_size_switch(weezl::BitOrder::Msb, 8)
            .encode(&plain)
            .unwrap();
        assert!(lzw.len() < mb as usize);
        let mut dict = lopdf::Dictionary::new();
        dict.set("Filter", lopdf::Object::Name(b"LZWDecode".to_vec()));
        doc.add_object(lopdf::Stream::new(dict, lzw));
        assert!(check_doc_decoded_size(&doc, mb).is_err());
        assert!(check_doc_decoded_size(&doc, eight).is_ok());
    }

    #[test]
    fn run_length_and_ascii85_decode() {
        assert_eq!(decode_step(b"RunLengthDecode", &[1, b'a', b'b', 254, b'c', 128], 100).unwrap(), b"abccc");
        assert_eq!(decode_step(b"ASCII85Decode", b"87cURDZ~>", 100).unwrap(), b"Hello");
    }

    #[test]
    fn strict_extractor_rejects_the_broken_page_pdf() {
        let bytes = pdf_with_a_broken_second_page();
        // It panics rather than erroring; `guard` turns that into an Err.
        assert!(guard(|| pdf_extract::extract_text_from_mem(&bytes).map_err(|e| e.to_string())).is_err());
    }

    #[test]
    fn the_lenient_fallback_recovers_text_the_strict_parser_rejects() {
        let dir = TempDir::new("pdffallback");
        let path = dir.file("broken.pdf", &pdf_with_a_broken_second_page());
        let text = parse_document(&path, "pdf").unwrap();
        assert!(text.contains("quick brown fox"), "{text}");
    }

    #[test]
    fn unsupported_encryption_yields_a_clear_error() {
        let page = stream(&format!("BT /F1 12 Tf 20 100 Td ({SENTENCE}) Tj ET"));
        let bytes = build_pdf(
            &[
                "<< /Type /Catalog /Pages 2 0 R >>".into(),
                "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".into(),
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>".into(),
                page,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into(),
                "<< /Filter /NoSuchHandler /V 9 /R 9 /O (x) /U (y) /P -4 >>".into(),
            ],
            "/Encrypt 6 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]",
        );
        let dir = TempDir::new("pdfenc");
        let path = dir.file("enc.pdf", &bytes);
        let err = parse_document(&path, "pdf").unwrap_err();
        assert!(
            matches!(err, RagError::ParseError(ref m) if m.contains("Could not read this PDF") && m.contains("encryption")),
            "{err:?}"
        );
    }

    #[test]
    fn a_pdf_with_too_little_text_is_reported_as_image_based() {
        let dir = TempDir::new("pdfblank");
        let path = dir.file("blank.pdf", &blank_pdf());
        let err = parse_document(&path, "pdf").unwrap_err();
        assert!(
            matches!(err, RagError::ParseError(ref m) if m.contains("image-based")),
            "{err:?}"
        );
    }

    #[test]
    fn parse_spreadsheet_reads_a_minimal_xlsx() {
        let dir = TempDir::new("xlsx");
        let path = dir.zip(
            "a.xlsx",
            &[
                (
                    "_rels/.rels",
                    r#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
                ),
                (
                    "xl/workbook.xml",
                    r#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    r#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>apple</t></is></c><c r="B1"><v>3</v></c></row><row r="5"><c r="A5" t="inlineStr"><is><t></t></is></c></row></sheetData></worksheet>"#,
                ),
            ],
        );
        let text = parse_document(&path, "xlsx").unwrap();
        assert!(text.contains("# Sheet: Data"), "{text}");
        assert!(text.contains("apple\t3"), "{text}");
        // trailing_empty_rows_skipped: the empty row 5 adds no line.
        assert_eq!(text.trim_end().lines().count(), 2, "{text}");
    }

    #[test]
    fn unknown_extensions_without_magic_bytes_parse_as_text() {
        let dir = TempDir::new("unknown");
        let path = dir.file("notes.weird", b"plain words\n");
        assert_eq!(parse_document(&path, "weird").unwrap(), "plain words\n");
    }

    #[test]
    fn source_code_extensions_parse_as_text() {
        let dir = TempDir::new("code");
        let path = dir.file("main.rs", b"fn main() {}\n");
        assert_eq!(parse_document(&path, "rs").unwrap(), "fn main() {}\n");
    }

    #[test]
    fn pptx_text_resolves_entities_and_keeps_their_spacing() {
        let xml = r#"<p:sld xmlns:a="a" xmlns:p="p"><a:t>A &amp; B &#x43;&#68;</a:t></p:sld>"#;
        assert_eq!(extract_pptx_text(xml).trim(), "A & B CD");
    }
}
