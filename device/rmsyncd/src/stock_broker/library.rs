//! Give stock its own native files while retaining the vendor's normal paths.

use std::ffi::{CStr, CString};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::{
    ffi::OsStrExt,
    fs::{MetadataExt, OpenOptionsExt},
};
use std::path::{Path, PathBuf};

use crate::native_capture::open_stock_library;

#[derive(Clone, Copy, PartialEq, Eq)]
struct DirectoryId(u64, u64);

fn identity(metadata: &fs::Metadata) -> DirectoryId {
    DirectoryId(metadata.dev(), metadata.ino())
}

pub(super) struct StockLibrary {
    path: PathBuf,
    live: PathBuf,
    root: File,
    editor_root: File,
}

impl StockLibrary {
    pub(super) fn open(path: &Path, live: &Path) -> io::Result<Self> {
        if fs::canonicalize(path)? != path || fs::canonicalize(live)? != live {
            return Err(invalid(
                "stock and editor libraries require canonical paths",
            ));
        }
        reject_archive(path)?;
        let root = open_stock_library(path, live)?;
        let editor_root = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(live)?;
        let metadata = root.metadata()?;
        let native_id = identity(&editor_root.metadata()?);
        if metadata.dev() != native_id.0 || identity(&metadata) == native_id {
            return Err(invalid(
                "stock library must be a private directory on the tablet data volume",
            ));
        }
        let pinned_path = PathBuf::from(format!("/proc/self/fd/{}", root.as_raw_fd()));
        verify_members(&pinned_path, metadata.dev())?;
        fs::read_dir(&pinned_path)?
            .next()
            .transpose()?
            .ok_or_else(|| invalid("stock working copy is empty"))?;
        Ok(Self {
            path: path.into(),
            live: live.into(),
            root,
            editor_root,
        })
    }

    pub(super) fn prepare(&self, network: bool) -> io::Result<LibraryMount> {
        let source = CString::new(self.path.as_os_str().as_bytes())?;
        let target = CString::new(self.live.as_os_str().as_bytes())?;
        let stock_id = identity(&self.root.metadata()?);
        let native_id = identity(&self.editor_root.metadata()?);
        if identity(&fs::symlink_metadata(&self.path)?) != stock_id
            || identity(&fs::symlink_metadata(&self.live)?) != native_id
        {
            return Err(invalid("stock or editor library moved"));
        }
        Ok(LibraryMount {
            source,
            target,
            stock_id,
            native_id,
            network,
        })
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn directory(&self) -> &File {
        &self.root
    }

    pub(super) fn editor_path(&self) -> &Path {
        &self.live
    }

    pub(super) fn editor_directory(&self) -> &File {
        &self.editor_root
    }

    pub(super) fn editor_key(&self) -> io::Result<String> {
        let DirectoryId(device, inode) = identity(&self.editor_root.metadata()?);
        Ok(crate::store::sha256_hex(
            format!("{device}:{inode}").as_bytes(),
        ))
    }

    pub(super) fn stock_key(&self) -> io::Result<String> {
        let DirectoryId(device, inode) = identity(&self.root.metadata()?);
        Ok(crate::store::sha256_hex(
            format!("{device}:{inode}").as_bytes(),
        ))
    }

    pub(super) fn retention_key(&self) -> io::Result<String> {
        let mut key = self.path.as_os_str().as_bytes().to_vec();
        for root in [&self.root, &self.editor_root] {
            let DirectoryId(device, inode) = identity(&root.metadata()?);
            key.extend_from_slice(&device.to_le_bytes());
            key.extend_from_slice(&inode.to_le_bytes());
        }
        Ok(crate::store::sha256_hex(&key))
    }

    pub(super) fn verify_child(&self, pid: u32, network: bool) -> io::Result<()> {
        let process = PathBuf::from(format!("/proc/{pid}"));
        let host_network = identity(&fs::metadata(process.join("ns/net"))?)
            == identity(&fs::metadata("/proc/self/ns/net")?);
        if self.worker_view(pid)? != identity(&self.root.metadata()?)
            || identity(&fs::metadata(&self.live)?) != identity(&self.editor_root.metadata()?)
            || identity(&fs::metadata(process.join("ns/mnt"))?)
                == identity(&fs::metadata("/proc/self/ns/mnt")?)
            || host_network != network
        {
            return Err(invalid("stock worker did not keep its private library"));
        }
        Ok(())
    }

    pub(super) fn verify_editor(&self, pid: u32) -> io::Result<()> {
        if self.worker_view(pid)? != identity(&self.editor_root.metadata()?) {
            return Err(invalid("editor is using a different native library"));
        }
        Ok(())
    }

    fn worker_view(&self, pid: u32) -> io::Result<DirectoryId> {
        let path = self.live.strip_prefix("/").map_err(io::Error::other)?;
        Ok(identity(&fs::metadata(
            Path::new(&format!("/proc/{pid}/root")).join(path),
        )?))
    }
}

fn reject_archive(path: &Path) -> io::Result<()> {
    for directory in path.ancestors() {
        for name in ["migration.json", "reconciliation.json"] {
            match fs::symlink_metadata(directory.join(name)) {
                Ok(_) => {
                    return Err(invalid(
                        "use a working copy separate from the sealed migration archive",
                    ))
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(error),
            }
        }
    }
    Ok(())
}

fn verify_members(path: &Path, device: u64) -> io::Result<()> {
    let owner = unsafe { libc::geteuid() };
    let mut directories = vec![path.to_path_buf()];
    while let Some(path) = directories.pop() {
        let items = fs::read_dir(&path)?;
        for item in items {
            let item = item?;
            let data = fs::symlink_metadata(item.path())?;
            if data.dev() != device || data.uid() != owner || data.mode() & 0o022 != 0 {
                return Err(invalid("stock library contains a shared or untrusted path"));
            }
            if data.is_dir() {
                directories.push(item.path());
            } else if !data.is_file() || data.nlink() != 1 {
                return Err(invalid("stock library contains a filesystem alias"));
            }
        }
    }
    Ok(())
}

pub(super) struct LibraryMount {
    source: CString,
    target: CString,
    stock_id: DirectoryId,
    native_id: DirectoryId,
    network: bool,
}

impl LibraryMount {
    // Runs between fork and exec. No path discovery, allocation or locks here.
    pub(super) fn enter(&self) -> io::Result<()> {
        let null = std::ptr::null();
        if stat(&self.target)? != self.native_id {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        unsafe {
            let namespaces = if self.network {
                libc::CLONE_NEWNS
            } else {
                libc::CLONE_NEWNS | libc::CLONE_NEWNET
            };
            if libc::unshare(namespaces) != 0
                || libc::mount(
                    null,
                    c"/".as_ptr(),
                    null,
                    libc::MS_PRIVATE | libc::MS_REC,
                    null.cast(),
                ) != 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        // Resolve in the new namespace. A /proc/self/fd link to the inherited
        // mount would still name the parent's namespace.
        if stat(&self.source)? != self.stock_id {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        unsafe {
            if libc::mount(
                self.source.as_ptr(),
                self.target.as_ptr(),
                null,
                libc::MS_BIND,
                null.cast(),
            ) != 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        if stat(&self.target)? != self.stock_id {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        Ok(())
    }
}

fn stat(path: &CStr) -> io::Result<DirectoryId> {
    let mut data = std::mem::MaybeUninit::<libc::stat>::uninit();
    if unsafe { libc::stat(path.as_ptr(), data.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let data = unsafe { data.assume_init() };
    Ok(DirectoryId(data.st_dev, data.st_ino))
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}
