//! A Node add-on that lets Node work inside the Windows AppContainer.
//!
//! `build.rs` compiles this file on its own, into a DLL that Node loads: it is not
//! a module of this crate. The container refuses four things that Node cannot do
//! without:
//!
//! * A pipe outside `\\.\pipe\LOCAL\`. libuv calls the pipes of a child process
//!   `\\?\pipe\uv\...`, takes the refusal for a name that is in use and tries the
//!   next one for ever, so every child with piped output hung.
//! * The null device, where the machine's own does not admit app packages. A child
//!   with ignored output failed with EPERM.
//! * The drive letter of an open file, which `realpath` asks for.
//! * The attributes of the folders above its own. Node looks at each of them from
//!   the drive on to find a link, or a file named in full.
//!
//! The calls are answered in the process, at the place where `node.exe` imports
//! them. That allows nothing the container does not: the pipes are its own, and
//! the empty file that stands in for the null device is in its own temp folder.

#![allow(non_snake_case, clippy::missing_safety_doc, clippy::too_many_arguments)]

use std::ffi::{c_void, CStr};
use std::ptr::{copy_nonoverlapping, null, null_mut};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

type Ptr = *mut c_void;

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> Ptr;
    fn VirtualProtect(at: Ptr, size: usize, new: u32, old: *mut u32) -> i32;
    fn GetLastError() -> u32;
    fn SetLastError(code: u32);
    fn CloseHandle(handle: Ptr) -> i32;
    fn GetTempPathW(room: u32, to: *mut u16) -> u32;
    fn GetCurrentDirectoryW(room: u32, to: *mut u16) -> u32;
    fn GetTempFileNameW(dir: *const u16, prefix: *const u16, unique: u32, to: *mut u16) -> u32;
    fn WaitNamedPipeW(name: *const u16, wait: u32) -> i32;
    fn GetFinalPathNameByHandleW(file: Ptr, to: *mut u16, room: u32, how: u32) -> u32;
    fn CreateFileA(name: *const u8, access: u32, share: u32, sa: Ptr, how: u32, flags: u32, like: Ptr) -> Ptr;
    fn CreateFileW(name: *const u16, access: u32, share: u32, sa: Ptr, how: u32, flags: u32, like: Ptr) -> Ptr;
    fn CreateNamedPipeA(
        name: *const u8,
        open: u32,
        mode: u32,
        most: u32,
        out: u32,
        input: u32,
        wait: u32,
        sa: Ptr,
    ) -> Ptr;
    fn CreateNamedPipeW(
        name: *const u16,
        open: u32,
        mode: u32,
        most: u32,
        out: u32,
        input: u32,
        wait: u32,
        sa: Ptr,
    ) -> Ptr;
}

const INVALID_HANDLE: Ptr = usize::MAX as Ptr;
const ACCESS_DENIED: u32 = 5;
const PAGE_READWRITE: u32 = 4;
const DELETE: u32 = 0x0001_0000;
const SHARE_ALL: u32 = 7;
const OPEN_EXISTING: u32 = 3;
const TEMPORARY_AND_GONE_ON_CLOSE: u32 = 0x0400_0100;
const READ_ATTRIBUTES: u32 = 0x80;
/// Said when a folder is to be opened.
const BACKUP_SEMANTICS: u32 = 0x0200_0000;
/// `GetFinalPathNameByHandleW`: the form of the name. 0 is the one with the letter.
const NAME_FORM: u32 = 7;
const NAME_OF_DEVICE: u32 = 2;
const NAME_WITHOUT_VOLUME: u32 = 4;
/// Longer than any path Windows takes.
const LONGEST: usize = 33_000;

/// A character of a name in either encoding, lower case where it is ASCII.
fn lower(c: u32) -> u32 {
    if (65..=90).contains(&c) {
        c + 32
    } else {
        c
    }
}

/// `name` up to its NUL, which is included. None when it has none in reach.
unsafe fn text<'a, T: Copy + Into<u32>>(name: *const T) -> Option<&'a [T]> {
    if name.is_null() {
        return None;
    }
    let end = (0..LONGEST).find(|i| (*name.add(*i)).into() == 0)?;
    Some(std::slice::from_raw_parts(name, end + 1))
}

fn starts<T: Copy + Into<u32>>(text: &[T], with: &str) -> bool {
    text.len() >= with.len() && with.bytes().zip(text).all(|(w, t)| lower((*t).into()) == u32::from(w))
}

/// `\\.\pipe\x` as `\\.\pipe\LOCAL\x`. None for every other name.
unsafe fn local_pipe<T: Copy + Into<u32> + From<u8>>(name: *const T) -> Option<Vec<T>> {
    let name = text(name)?;
    let after = 9;
    if !(starts(name, r"\\.\pipe\") || starts(name, r"\\?\pipe\")) || starts(&name[after..], r"local\") {
        return None;
    }
    let mut own = name[..after].to_vec();
    own.extend(b"LOCAL\\".iter().map(|b| T::from(*b)));
    own.extend_from_slice(&name[after..]);
    Some(own)
}

unsafe extern "system" fn create_named_pipe_a(
    name: *const u8,
    open: u32,
    mode: u32,
    most: u32,
    out: u32,
    input: u32,
    wait: u32,
    sa: Ptr,
) -> Ptr {
    let own = local_pipe(name);
    CreateNamedPipeA(own.as_ref().map_or(name, |n| n.as_ptr()), open, mode, most, out, input, wait, sa)
}

unsafe extern "system" fn create_named_pipe_w(
    name: *const u16,
    open: u32,
    mode: u32,
    most: u32,
    out: u32,
    input: u32,
    wait: u32,
    sa: Ptr,
) -> Ptr {
    let own = local_pipe(name);
    CreateNamedPipeW(own.as_ref().map_or(name, |n| n.as_ptr()), open, mode, most, out, input, wait, sa)
}

unsafe extern "system" fn wait_named_pipe_w(name: *const u16, wait: u32) -> i32 {
    let own = local_pipe(name);
    WaitNamedPipeW(own.as_ref().map_or(name, |n| n.as_ptr()), wait)
}

unsafe extern "system" fn create_file_a(
    name: *const u8,
    access: u32,
    share: u32,
    sa: Ptr,
    how: u32,
    flags: u32,
    like: Ptr,
) -> Ptr {
    let own = local_pipe(name);
    CreateFileA(own.as_ref().map_or(name, |n| n.as_ptr()), access, share, sa, how, flags, like)
}

unsafe extern "system" fn create_file_w(
    name: *const u16,
    access: u32,
    share: u32,
    sa: Ptr,
    how: u32,
    flags: u32,
    like: Ptr,
) -> Ptr {
    if let Some(own) = local_pipe(name) {
        return CreateFileW(own.as_ptr(), access, share, sa, how, flags, like);
    }
    let file = CreateFileW(name, access, share, sa, how, flags, like);
    let code = GetLastError();
    if file != INVALID_HANDLE {
        USED.fetch_or(letter_bit(name), Ordering::Relaxed);
    } else if code == ACCESS_DENIED && is_null_device(name) {
        let empty = empty_file(access, sa);
        if empty != INVALID_HANDLE {
            return empty;
        }
    } else if code == ACCESS_DENIED && access == READ_ATTRIBUTES && flags & BACKUP_SEMANTICS != 0 {
        if let Some(own) = folder_under(name) {
            return CreateFileW(own.as_ptr(), access, share, sa, how, flags, like);
        }
    }
    SetLastError(code);
    file
}

/// The current or the temp folder when it lies in the folder `name`: asked for its
/// attributes alone, that one is a folder like them.
unsafe fn folder_under(name: *const u16) -> Option<Vec<u16>> {
    let name = text(name)?;
    let name = if starts(name, r"\\?\") { &name[4..] } else { name };
    let fold = |c: &u16| if *c == u16::from(b'/') { u32::from(b'\\') } else { lower(u32::from(*c)) };
    let mut above: Vec<u32> = name[..name.len() - 1].iter().map(fold).collect();
    if above.last() != Some(&u32::from(b'\\')) {
        above.push(u32::from(b'\\'));
    }
    let ask: [unsafe extern "system" fn(u32, *mut u16) -> u32; 2] = [GetCurrentDirectoryW, GetTempPathW];
    ask.into_iter().find_map(|ask| {
        let mut own = vec![0u16; LONGEST];
        let len = ask(LONGEST as u32, own.as_mut_ptr()) as usize;
        own.truncate(if len < LONGEST { len + 1 } else { 0 });
        (own.len() > above.len() && own.iter().map(fold).take(above.len()).eq(above.iter().copied())).then_some(own)
    })
}

unsafe fn is_null_device(name: *const u16) -> bool {
    let Some(name) = text(name) else { return false };
    ["nul\0", "\\\\.\\nul\0", "\\\\?\\nul\0"].iter().any(|n| name.len() == n.len() && starts(name, n))
}

/// An empty file that is gone when the last handle on it is closed.
unsafe fn empty_file(access: u32, sa: Ptr) -> Ptr {
    let (mut dir, mut file) = ([0u16; 300], [0u16; 300]);
    let prefix = [110u16, 117, 108, 0];
    if GetTempPathW(dir.len() as u32, dir.as_mut_ptr()) == 0
        || GetTempFileNameW(dir.as_ptr(), prefix.as_ptr(), 0, file.as_mut_ptr()) == 0
    {
        return INVALID_HANDLE;
    }
    CreateFileW(file.as_ptr(), access | DELETE, SHARE_ALL, sa, OPEN_EXISTING, TEMPORARY_AND_GONE_ON_CLOSE, null_mut())
}

/// The letters of the drives that files were opened on, a bit for each.
static USED: AtomicU32 = AtomicU32::new(0);
/// Which device has which of them: `\Device\HarddiskVolume3` is `C`.
static LETTERS: Mutex<Vec<(Vec<u16>, u8)>> = Mutex::new(Vec::new());

unsafe fn name_of(file: Ptr, how: u32) -> Vec<u16> {
    let mut name = vec![0u16; LONGEST];
    let len = GetFinalPathNameByHandleW(file, name.as_mut_ptr(), LONGEST as u32, how) as usize;
    name.truncate(if len < LONGEST { len } else { 0 });
    name
}

/// The bit of the drive letter that `name` starts with, 0 for a name without one.
unsafe fn letter_bit(name: *const u16) -> u32 {
    let Some(name) = text(name) else { return 0 };
    let name = if starts(name, r"\\?\") { &name[4..] } else { name };
    match name {
        [letter, colon, ..] if *colon == u16::from(b':') => {
            let at = lower(u32::from(*letter)).wrapping_sub(u32::from(b'a'));
            if at < 26 {
                1 << at
            } else {
                0
            }
        }
        _ => 0,
    }
}

/// The container is not told which letter a device has. It is one of those that
/// files were opened by, or that of the current folder: the one by which the same
/// path leads to the same device.
unsafe fn letter_of(device: &[u16], path: &[u16]) -> Option<u8> {
    let volume = device.strip_suffix(path).filter(|v| !v.is_empty() && !path.is_empty())?;
    let known = |letters: &Vec<(Vec<u16>, u8)>| letters.iter().find(|(v, _)| v == volume).map(|(_, l)| *l);
    if let Some(letter) = LETTERS.lock().ok().as_deref().and_then(known) {
        return Some(letter);
    }
    let mut here = vec![0u16; LONGEST];
    GetCurrentDirectoryW(LONGEST as u32, here.as_mut_ptr());
    let used = USED.load(Ordering::Relaxed) | letter_bit(here.as_ptr());
    let letter = (0..26u8).filter(|at| used & (1 << at) != 0).map(|at| b'A' + at).find(|letter| {
        let name = with_letter(*letter, path);
        let flags = BACKUP_SEMANTICS;
        let file = CreateFileW(name.as_ptr(), READ_ATTRIBUTES, SHARE_ALL, null_mut(), OPEN_EXISTING, flags, null_mut());
        if file == INVALID_HANDLE {
            return false;
        }
        let same = name_of(file, NAME_OF_DEVICE).strip_suffix(path) == Some(volume);
        CloseHandle(file);
        same
    })?;
    if let Ok(mut letters) = LETTERS.lock() {
        letters.push((volume.to_vec(), letter));
    }
    Some(letter)
}

/// `path` on the drive `letter`, with its NUL.
fn with_letter(letter: u8, path: &[u16]) -> Vec<u16> {
    let mut name: Vec<u16> = r"\\?\".encode_utf16().chain([u16::from(letter), u16::from(b':')]).collect();
    name.extend_from_slice(path);
    name.push(0);
    name
}

unsafe extern "system" fn get_final_path_name(file: Ptr, to: *mut u16, room: u32, how: u32) -> u32 {
    let len = GetFinalPathNameByHandleW(file, to, room, how);
    if len != 0 || how & NAME_FORM != 0 {
        return len;
    }
    let code = GetLastError();
    let path = name_of(file, how | NAME_WITHOUT_VOLUME);
    let Some(letter) = letter_of(&name_of(file, how | NAME_OF_DEVICE), &path) else {
        SetLastError(code);
        return 0;
    };
    // As the system does it: the room it takes with its NUL, or the length without.
    let name = with_letter(letter, &path);
    if to.is_null() || (room as usize) < name.len() {
        return name.len() as u32;
    }
    copy_nonoverlapping(name.as_ptr(), to, name.len());
    name.len() as u32 - 1
}

fn answered_here(import: &[u8]) -> Option<usize> {
    Some(match import {
        b"CreateNamedPipeA" => create_named_pipe_a as *const () as usize,
        b"CreateNamedPipeW" => create_named_pipe_w as *const () as usize,
        b"WaitNamedPipeW" => wait_named_pipe_w as *const () as usize,
        b"CreateFileA" => create_file_a as *const () as usize,
        b"CreateFileW" => create_file_w as *const () as usize,
        b"GetFinalPathNameByHandleW" => get_final_path_name as *const () as usize,
        _ => return None,
    })
}

/// Have the program's own calls answered here, by way of its import table.
#[cfg(target_pointer_width = "64")]
unsafe fn answer() {
    let base = GetModuleHandleW(null()) as *const u8;
    let number = |at: usize| base.add(at).cast::<u32>().read_unaligned() as usize;
    // The PE header is named at 0x3c. After its 24 bytes comes the optional
    // header, whose second directory, at 112 + 8, is the import table.
    let mut table = number(number(0x3c) + 24 + 112 + 8);
    if table == 0 {
        return;
    }
    while number(table + 12) != 0 {
        let (names, slots) = (number(table), number(table + 16));
        let names = if names == 0 { slots } else { names };
        for i in 0.. {
            let entry = base.add(names + i * 8).cast::<u64>().read_unaligned();
            if entry == 0 {
                break;
            }
            // The highest bit says that it is imported by number, without a name.
            if entry >> 63 == 1 {
                continue;
            }
            let name = CStr::from_ptr(base.add(entry as usize + 2).cast());
            let Some(ours) = answered_here(name.to_bytes()) else { continue };
            let slot = base.add(slots + i * 8) as *mut usize;
            let mut before = 0;
            if VirtualProtect(slot.cast(), 8, PAGE_READWRITE, &mut before) != 0 {
                slot.write(ours);
                VirtualProtect(slot.cast(), 8, before, &mut before);
            }
        }
        table += 20;
    }
}

#[cfg(not(target_pointer_width = "64"))]
unsafe fn answer() {}

/// What Node calls after loading an add-on. Worker threads load it again, which
/// changes nothing any more.
#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(_env: Ptr, exports: Ptr) -> Ptr {
    answer();
    exports
}
