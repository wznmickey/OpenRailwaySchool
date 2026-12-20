//! WebAssembly build of `src/tomlmerge.rs` for the static site (GitHub
//! Pages / Vercel), so previews and generated files are byte-identical to
//! what `railway serve` writes. Plain C ABI, no wasm-bindgen:
//!
//! ```text
//! alloc(len) -> ptr            dealloc(ptr, len)
//! merge(old_ptr, old_len, has_old, json_ptr, json_len, hdr_ptr, hdr_len) -> ptr
//!     result at ptr: [u32 little-endian length][UTF-8 JSON {"text": …} | {"error": …}]
//! free_result(ptr)
//! ```

#[path = "../src/tomlmerge.rs"]
#[allow(dead_code)]
mod tomlmerge;

use std::alloc::{alloc as raw_alloc, dealloc as raw_dealloc, Layout};

fn layout(len: usize) -> Layout {
    Layout::from_size_align(len.max(1), 4).expect("layout")
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    unsafe { raw_alloc(layout(len)) }
}

/// # Safety
/// `ptr` must come from `alloc(len)`.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    raw_dealloc(ptr, layout(len))
}

unsafe fn text<'a>(ptr: *const u8, len: usize) -> &'a str {
    if len == 0 {
        return "";
    }
    std::str::from_utf8(std::slice::from_raw_parts(ptr, len)).unwrap_or("")
}

/// # Safety
/// Pointers/lengths must describe buffers obtained from `alloc`.
#[no_mangle]
pub unsafe extern "C" fn merge(
    old_ptr: *const u8,
    old_len: usize,
    has_old: u32,
    json_ptr: *const u8,
    json_len: usize,
    hdr_ptr: *const u8,
    hdr_len: usize,
) -> *mut u8 {
    let old = (has_old != 0).then(|| text(old_ptr, old_len));
    let header = text(hdr_ptr, hdr_len);
    let out = match serde_json::from_str::<serde_json::Value>(text(json_ptr, json_len)) {
        Ok(serde_json::Value::Object(data)) => {
            match tomlmerge::merge_text(old, &data, (!header.is_empty()).then_some(header)) {
                Ok(t) => serde_json::json!({ "text": t }),
                Err(e) => serde_json::json!({ "error": e }),
            }
        }
        Ok(_) => serde_json::json!({ "error": "entity must be a JSON object" }),
        Err(e) => serde_json::json!({ "error": format!("bad JSON: {e}") }),
    };
    let bytes = out.to_string().into_bytes();
    let p = alloc(4 + bytes.len());
    std::ptr::copy_nonoverlapping((bytes.len() as u32).to_le_bytes().as_ptr(), p, 4);
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), p.add(4), bytes.len());
    p
}

/// # Safety
/// `ptr` must come from `merge`.
#[no_mangle]
pub unsafe extern "C" fn free_result(ptr: *mut u8) {
    let mut len = [0u8; 4];
    std::ptr::copy_nonoverlapping(ptr, len.as_mut_ptr(), 4);
    dealloc(ptr, 4 + u32::from_le_bytes(len) as usize)
}
