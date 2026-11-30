//! Transitional minimal SQLite access for Node Core.
//!
//! The reference environment has no C toolchain, so rusqlite/libsqlite3-sys
//! (bundled or raw-dylib winsqlite3) cannot build. This wrapper loads the OS
//! provided winsqlite3.dll at runtime through kernel32, avoiding both. It is a
//! deliberate stopgap: replace it with rusqlite once a C toolchain or a
//! prebuilt SQLite import library is available. Only the small statement
//! surface used by the session store is implemented.

#![allow(non_camel_case_types)]

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::sync::OnceLock;

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const SQLITE_INTEGER: c_int = 1;
const SQLITE_TEXT: c_int = 3;
const SQLITE_NULL: c_int = 5;
const SQLITE_OPEN_READWRITE: c_int = 0x2;
const SQLITE_OPEN_CREATE: c_int = 0x4;
const SQLITE_TRANSIENT: isize = -1;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LoadLibraryW(name: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
}

type open_v2 = unsafe extern "C" fn(*const c_char, *mut *mut c_void, c_int, *const c_char) -> c_int;
type close = unsafe extern "C" fn(*mut c_void) -> c_int;
type exec = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    *mut c_void,
    *mut c_void,
    *mut *mut c_char,
) -> c_int;
type prepare_v2 = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    c_int,
    *mut *mut c_void,
    *mut *const c_char,
) -> c_int;
type step = unsafe extern "C" fn(*mut c_void) -> c_int;
type finalize = unsafe extern "C" fn(*mut c_void) -> c_int;
type bind_text = unsafe extern "C" fn(*mut c_void, c_int, *const c_char, c_int, isize) -> c_int;
type bind_int64 = unsafe extern "C" fn(*mut c_void, c_int, i64) -> c_int;
type column_text = unsafe extern "C" fn(*mut c_void, c_int) -> *const u8;
type column_bytes = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
type column_int64 = unsafe extern "C" fn(*mut c_void, c_int) -> i64;
type column_type = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
type column_count = unsafe extern "C" fn(*mut c_void) -> c_int;
type errmsg = unsafe extern "C" fn(*mut c_void) -> *const c_char;

struct Api {
    open_v2: open_v2,
    close: close,
    exec: exec,
    prepare_v2: prepare_v2,
    step: step,
    finalize: finalize,
    bind_text: bind_text,
    bind_int64: bind_int64,
    column_text: column_text,
    column_bytes: column_bytes,
    column_int64: column_int64,
    column_type: column_type,
    column_count: column_count,
    errmsg: errmsg,
}

fn api() -> Result<&'static Api, String> {
    static API: OnceLock<Result<Api, String>> = OnceLock::new();
    API.get_or_init(|| unsafe {
        let name: Vec<u16> = "winsqlite3.dll".encode_utf16().chain(Some(0)).collect();
        let module = LoadLibraryW(name.as_ptr());
        if module.is_null() {
            return Err("winsqlite3.dll is unavailable".into());
        }
        unsafe fn sym<T: Copy>(module: *mut c_void, name: &str) -> Result<T, String> {
            let c = CString::new(name).unwrap();
            let ptr = unsafe { GetProcAddress(module, c.as_ptr()) };
            if ptr.is_null() {
                return Err(format!("missing sqlite symbol {name}"));
            }
            Ok(unsafe { std::mem::transmute_copy(&ptr) })
        }
        Ok(Api {
            open_v2: sym(module, "sqlite3_open_v2")?,
            close: sym(module, "sqlite3_close")?,
            exec: sym(module, "sqlite3_exec")?,
            prepare_v2: sym(module, "sqlite3_prepare_v2")?,
            step: sym(module, "sqlite3_step")?,
            finalize: sym(module, "sqlite3_finalize")?,
            bind_text: sym(module, "sqlite3_bind_text")?,
            bind_int64: sym(module, "sqlite3_bind_int64")?,
            column_text: sym(module, "sqlite3_column_text")?,
            column_bytes: sym(module, "sqlite3_column_bytes")?,
            column_int64: sym(module, "sqlite3_column_int64")?,
            column_type: sym(module, "sqlite3_column_type")?,
            column_count: sym(module, "sqlite3_column_count")?,
            errmsg: sym(module, "sqlite3_errmsg")?,
        })
    })
    .as_ref()
    .map_err(Clone::clone)
}

/// Bound or returned SQLite value. Details payloads are UTF-8 text in R1-A.
#[derive(Clone, Debug, PartialEq)]
pub enum SqlValue {
    Null,
    Int(i64),
    Text(String),
}

impl SqlValue {
    pub fn text(value: impl Into<String>) -> Self {
        Self::Text(value.into())
    }
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Self::Text(value) => Some(value),
            _ => None,
        }
    }
    pub fn as_int(&self) -> Option<i64> {
        match self {
            Self::Int(value) => Some(*value),
            _ => None,
        }
    }
    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }
}

pub struct Connection {
    db: *mut c_void,
}

impl Connection {
    pub fn open(path: &str) -> Result<Self, String> {
        let api = api()?;
        let c_path = CString::new(path).map_err(|_| "invalid database path".to_string())?;
        let mut db = std::ptr::null_mut();
        let code = unsafe {
            (api.open_v2)(
                c_path.as_ptr(),
                &mut db,
                SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE,
                std::ptr::null(),
            )
        };
        if code != SQLITE_OK {
            return Err(format!("sqlite open failed with code {code}"));
        }
        Ok(Self { db })
    }

    fn error(&self) -> String {
        let api = api().expect("api loaded while connection is open");
        unsafe {
            let message = (api.errmsg)(self.db);
            if message.is_null() {
                "unknown sqlite error".into()
            } else {
                CStr::from_ptr(message).to_string_lossy().into_owned()
            }
        }
    }

    pub fn execute_batch(&self, sql: &str) -> Result<(), String> {
        let api = api()?;
        let c_sql = CString::new(sql).map_err(|_| "invalid SQL".to_string())?;
        let code = unsafe {
            (api.exec)(
                self.db,
                c_sql.as_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if code == SQLITE_OK {
            Ok(())
        } else {
            Err(self.error())
        }
    }

    /// Run one statement with bound parameters and collect any result rows.
    pub fn run(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<Vec<SqlValue>>, String> {
        let api = api()?;
        let c_sql = CString::new(sql).map_err(|_| "invalid SQL".to_string())?;
        let mut stmt = std::ptr::null_mut();
        let code = unsafe {
            (api.prepare_v2)(self.db, c_sql.as_ptr(), -1, &mut stmt, std::ptr::null_mut())
        };
        if code != SQLITE_OK {
            return Err(self.error());
        }
        let result = (|| {
            for (index, value) in params.iter().enumerate() {
                let code = unsafe {
                    match value {
                        SqlValue::Null => (api.bind_text)(
                            stmt,
                            index as c_int + 1,
                            std::ptr::null(),
                            0,
                            SQLITE_TRANSIENT,
                        ),
                        SqlValue::Int(v) => (api.bind_int64)(stmt, index as c_int + 1, *v),
                        SqlValue::Text(v) => {
                            let bytes = v.as_bytes();
                            (api.bind_text)(
                                stmt,
                                index as c_int + 1,
                                bytes.as_ptr() as *const c_char,
                                bytes.len() as c_int,
                                SQLITE_TRANSIENT,
                            )
                        }
                    }
                };
                if code != SQLITE_OK {
                    return Err(self.error());
                }
            }
            let mut rows = Vec::new();
            loop {
                match unsafe { (api.step)(stmt) } {
                    SQLITE_ROW => {
                        let mut row = Vec::new();
                        let count = unsafe { (api.column_count)(stmt) };
                        for column in 0..count {
                            let kind = unsafe { (api.column_type)(stmt, column) };
                            let value = unsafe {
                                match kind {
                                    SQLITE_INTEGER => {
                                        SqlValue::Int((api.column_int64)(stmt, column))
                                    }
                                    SQLITE_TEXT => {
                                        let ptr = (api.column_text)(stmt, column);
                                        let len = (api.column_bytes)(stmt, column) as usize;
                                        let bytes = std::slice::from_raw_parts(ptr, len);
                                        SqlValue::Text(String::from_utf8_lossy(bytes).into_owned())
                                    }
                                    SQLITE_NULL => SqlValue::Null,
                                    other => {
                                        return Err(format!(
                                            "unsupported sqlite column type {other}"
                                        ));
                                    }
                                }
                            };
                            row.push(value);
                        }
                        rows.push(row);
                    }
                    SQLITE_DONE => break,
                    _ => return Err(self.error()),
                }
            }
            Ok(rows)
        })();
        unsafe { (api.finalize)(stmt) };
        result
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        if let Ok(api) = api() {
            unsafe { (api.close)(self.db) };
        }
    }
}
