//! Text files that are not UTF-8: UTF-16 with its byte-order mark (SQL scripts, the
//! `>` of Windows PowerShell) and the one- and two-byte encodings of older programs
//! (what Excel saves as CSV). Read as text, and written back as they were.

use chardetng::EncodingDetector;
use encoding_rs::{Encoding, UTF_16BE, UTF_16LE, UTF_8};

/// The characters of a file, and how it writes them.
pub struct Decoded {
    pub text: String,
    pub encoding: &'static Encoding,
}

/// `bytes` as text, or `None` for a file that is none.
pub fn decode(bytes: Vec<u8>) -> Option<Decoded> {
    let bytes = match String::from_utf8(bytes) {
        Ok(text) => return Some(Decoded { text, encoding: UTF_8 }),
        Err(e) => e.into_bytes(),
    };
    let wide = match bytes.get(..2)? {
        [0xFF, 0xFE] => Some(UTF_16LE),
        [0xFE, 0xFF] => Some(UTF_16BE),
        _ => None,
    };
    let (encoding, body) = match wide {
        Some(encoding) => (encoding, &bytes[2..]),
        None => {
            let is_control = |b: &u8| *b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x0C | 0x1B);
            if bytes.iter().any(is_control) || mostly_utf8(&bytes) {
                return None;
            }
            let mut detector = EncodingDetector::new();
            detector.feed(&bytes, true);
            (detector.guess(None, false), &bytes[..])
        }
    };
    let text = encoding.decode_without_bom_handling_and_without_replacement(body)?.into_owned();
    // What would not come back as it was is not touched.
    (encode(&text, encoding).ok()? == bytes).then_some(Decoded { text, encoding })
}

/// Whether this is a UTF-8 file with a broken byte in it, or one that was cut off,
/// and no older encoding: those seldom form a character of UTF-8 by chance.
fn mostly_utf8(bytes: &[u8]) -> bool {
    let (mut whole, mut broken) = (0, 0);
    for chunk in bytes.utf8_chunks() {
        whole += chunk.valid().chars().filter(|c| !c.is_ascii()).count();
        broken += usize::from(!chunk.invalid().is_empty());
    }
    whole >= broken
}

/// `text` as a file in `encoding`, or the character that it does not have.
pub fn encode(text: &str, encoding: &'static Encoding) -> Result<Vec<u8>, char> {
    if encoding == UTF_16LE || encoding == UTF_16BE {
        let bytes = if encoding == UTF_16LE { u16::to_le_bytes } else { u16::to_be_bytes };
        return Ok(std::iter::once(0xFEFF).chain(text.encode_utf16()).flat_map(bytes).collect());
    }
    let (bytes, _, lacks) = encoding.encode(text);
    if !lacks {
        return Ok(bytes.into_owned());
    }
    let missing = text.chars().find(|c| encoding.encode(c.encode_utf8(&mut [0; 4])).2);
    Err(missing.unwrap_or('\u{FFFD}'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_in_another_encoding_is_read_and_comes_back_as_it_was() {
        let german = "Straße: Hauptweg\r\nStadt: Köln\r\nGrüße aus der Küche, 5 €\r\n";
        let russian = "Привет, мир. Это обычный текстовый файл.\r\nВторая строка этого файла.\r\n";
        let japanese = "これは古いテキストファイルです。\r\n二行目もあります。\r\n";
        for (text, encoding) in [
            (german, UTF_16LE),
            (german, UTF_16BE),
            (german, encoding_rs::WINDOWS_1252),
            (russian, encoding_rs::WINDOWS_1251),
            (japanese, encoding_rs::SHIFT_JIS),
            (german, UTF_8),
        ] {
            let bytes = encode(text, encoding).unwrap();
            let read = decode(bytes.clone()).unwrap_or_else(|| panic!("{} is no text", encoding.name()));
            assert_eq!((read.text.as_str(), read.encoding), (text, encoding));
            assert_eq!(encode(&read.text, read.encoding).unwrap(), bytes);
        }
        assert_eq!(encode("5 €, 5 ₿", encoding_rs::WINDOWS_1252), Err('₿'));
    }

    #[test]
    fn a_file_that_is_no_text_stays_one() {
        for bytes in [
            &[0x00, 0x9F, 0x92, 0x96][..],
            b"\x89PNG\r\n\x1a\n\x00\x00",
            b"MZ\x90\x00\x03",
            // UTF-16 with half a character at its end.
            &[0xFF, 0xFE, 0x41, 0x00, 0x42],
            &[0xFF],
        ] {
            assert!(decode(bytes.to_vec()).is_none(), "{bytes:?}");
        }
        assert_eq!(decode(Vec::new()).unwrap().text, "");
    }

    /// As windows-1252 it would read "GrÃ¶ÃŸe", and what is put in would be written so.
    #[test]
    fn a_damaged_utf_8_file_is_not_taken_for_an_old_one() {
        let good = "Größe und Köln\nдве строки\n".as_bytes();
        for damaged in [[good, b"it\x92s\n"].concat(), good[..5].to_vec(), [good, &[0xE2, 0x82]].concat()] {
            assert!(decode(damaged.clone()).is_none(), "{}", String::from_utf8_lossy(&damaged));
        }
    }
}
