//! Keep this test in its own process. Count file-sized allocation requests
//! during observation only, with the physical input already owned.
#![cfg(unix)]
use std::{
    alloc::{GlobalAlloc, Layout, System},
    io,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
};
use tempfile::tempdir;
use weft_revisions::{Journal, Provenance, Vault};

const SCOPE: &str = "01010101010101010101010101010101";
const STOCK: &str = "02020202020202020202020202020202";
const EDITOR: &str = "03030303030303030303030303030303";
const PHOTO: &str = "00000000-0000-4000-8000-000000000001/image.jpg";
const SIZE: usize = 12 << 20;

#[global_allocator]
static ALLOCATOR: Counter = Counter;
struct Counter;
static ACTIVE: AtomicBool = AtomicBool::new(false);
static LARGE: AtomicUsize = AtomicUsize::new(0);

fn count(size: usize) {
    if size >= SIZE && ACTIVE.load(Relaxed) {
        LARGE.fetch_add(1, Relaxed);
    }
}

// SAFETY: all pointer and layout arguments pass through unchanged to System.
// The counter itself never allocates.
unsafe impl GlobalAlloc for Counter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(layout.size());
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        count(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        count(size);
        unsafe { System.realloc(ptr, layout, size) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

fn measure(capture: impl FnOnce() -> io::Result<()>) -> io::Result<usize> {
    LARGE.store(0, Relaxed);
    ACTIVE.store(true, Relaxed);
    let result = capture();
    ACTIVE.store(false, Relaxed);
    result?;
    Ok(LARGE.load(Relaxed))
}

#[test]
fn rescan_avoids_full_file_temporaries() -> io::Result<()> {
    let paired = tempdir()?;
    let archive = tempdir()?;
    let open =
        |path: &std::path::Path| Journal::open(path, Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut j = open(paired.path())?;
    let mut bytes = vec![42; SIZE];
    j.capture(SCOPE, [Ok((PHOTO.into(), bytes.clone()))], || Ok(()))?;
    let root = j.initial().unwrap().to_owned();
    j.attach(STOCK, Provenance::Stock, Some(&root))?;
    j.attach(EDITOR, Provenance::Editor, Some(&root))?;
    let mut photo = |writer: &str, data: &[u8]| {
        let files = [Ok((PHOTO.into(), data.to_vec()))];
        measure(|| j.capture_observed(writer, files, || Ok(()), || Ok(())))
    };
    let stock_same = photo(STOCK, &bytes)?;
    bytes[0] ^= 1;
    let first = photo(STOCK, &bytes)?;
    let at_same = photo(STOCK, &bytes)?;
    bytes[0] ^= 1;
    bytes[SIZE - 1] ^= 1;
    let last = photo(EDITOR, &bytes)?;
    assert_eq!(j.ids().len(), 3);
    drop(j);
    let j = open(paired.path())?;
    assert!(j.verify_entry(&j.head(EDITOR).unwrap(), PHOTO, &bytes)?);
    bytes[SIZE - 1] ^= 1;
    assert!(j.verify_entry(&root, PHOTO, &bytes)?);
    bytes[0] ^= 1;
    assert!(j.verify_entry(&j.head(STOCK).unwrap(), PHOTO, &bytes)?);

    // A writer-local private archive snapshots every input even when only
    // an auxiliary file changed. There is no attached source pin here.
    let mut j = open(archive.path())?;
    let mut snapshot = |data: &[u8], field: u8| {
        let files = [
            Ok(("pdf".into(), data.to_vec())),
            Ok(("files".into(), vec![field])),
        ];
        measure(|| j.capture(SCOPE, files, || Ok(())))
    };
    snapshot(&bytes, 1)?;
    let archive_same = snapshot(&bytes, 1)?;
    let auxiliary = snapshot(&bytes, 2)?;
    bytes[SIZE - 1] ^= 1;
    let archive_last = snapshot(&bytes, 2)?;
    bytes[0] ^= 1;
    let archive_first = snapshot(&bytes, 2)?;
    assert_eq!(j.ids().len(), 4);
    drop(j);
    let j = open(archive.path())?;
    assert!(j.verify_entry(&j.ids()[3], "pdf", &bytes)?);
    bytes[0] ^= 1;
    assert!(j.verify_entry(&j.ids()[2], "pdf", &bytes)?);
    bytes[SIZE - 1] ^= 1;
    for i in 0..=1 {
        assert!(j.verify_entry(&j.ids()[i], "pdf", &bytes)?);
        assert!(j.verify_entry(&j.ids()[i], "files", &[i as u8 + 1])?);
    }

    // Only paired replacements keep an extra physical copy for commit.
    let paired = [stock_same, first, at_same, last];
    let archive = [archive_same, auxiliary, archive_last, archive_first];
    eprintln!(">=12 MiB requests: paired [same, first, same At, last] {paired:?}, archive [same, auxiliary, last, first] {archive:?}");
    assert_eq!(paired, [0, 1, 0, 1]);
    assert_eq!(archive, [0, 0, 0, 0]);
    Ok(())
}
