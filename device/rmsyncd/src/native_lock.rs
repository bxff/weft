//! The helper holds the native entry and library locks until EOF. It acquires
//! the entry lock first, matching the native order for file publication.
use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdin, ChildStdout, Command},
};

pub struct EntryGuard {
    child: Option<Child>,
    input: Option<ChildStdin>,
    output: Option<ChildStdout>,
}

impl EntryGuard {
    /// Most native saves finish promptly. Retry only confirmed contention,
    /// using the already fetched work, before yielding to cloud reconciliation.
    pub async fn acquire_for_write(
        helper: &Path,
        doc: &str,
        page: Option<(&Path, &str)>,
    ) -> io::Result<Self> {
        let mut delays = [25, 50, 100].into_iter();
        loop {
            match Self::acquire(helper, doc, page).await {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let Some(ms) = delays.next() else {
                        return Err(error);
                    };
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                }
                result => return result,
            }
        }
    }

    async fn acquire(helper: &Path, doc: &str, page: Option<(&Path, &str)>) -> io::Result<Self> {
        if !helper.is_absolute()
            || doc.len() != 36
            || !doc.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            })
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "native lock requires absolute helper and UUID",
            ));
        }
        let mut command = Command::new(helper);
        command.arg(doc).arg("--with-library-lock");
        if let Some((dir, id)) = page {
            command.current_dir(dir).arg(id).arg(dir);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let input = child.stdin.take();
        let mut guard = Self {
            child: Some(child),
            input,
            output: None,
        };
        let mut out = guard
            .child
            .as_mut()
            .and_then(|p| p.stdout.take())
            .ok_or_else(|| io::Error::other("missing lock reply"))?;
        let mut token = [0u8; 7];
        let reply = tokio::time::timeout(Duration::from_millis(750), out.read_exact(&mut token))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "native lock helper timed out"))?;
        if let Err(error) = reply {
            if error.kind() == io::ErrorKind::UnexpectedEof {
                match tokio::time::timeout(
                    Duration::from_millis(100),
                    guard.child.as_mut().unwrap().wait(),
                )
                .await
                {
                    Ok(Ok(status)) if status.code() == Some(75) => {
                        return Err(io::Error::new(
                            io::ErrorKind::WouldBlock,
                            "native lock is busy",
                        ));
                    }
                    _ => {}
                }
            }
            return Err(error);
        }
        if &token == b"BUSY!!\n" {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "native lock is busy",
            ));
        }
        if &token
            != if page.is_some() {
                b"WRITE2\n"
            } else {
                b"LOCKED\n"
            }
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unrecognized native lock reply",
            ));
        }
        if guard.child.as_mut().unwrap().try_wait()?.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "native lock helper exited",
            ));
        }
        guard.output = Some(out);
        Ok(guard)
    }

    /// The helper owns both locks, so a dead helper cannot leave a live
    /// publisher behind. An uncertain reply is recovered by reading the page.
    pub async fn publish(&mut self, name: &str, current: &str, staged: &str) -> io::Result<()> {
        let input = self
            .input
            .as_mut()
            .ok_or_else(|| io::Error::other("missing lock channel"))?;
        let request = format!("{name} {current} {staged}\n");
        input.write_all(request.as_bytes()).await?;
        drop(self.input.take());
        let output = self
            .output
            .as_mut()
            .ok_or_else(|| io::Error::other("missing commit reply"))?;
        let mut reply = [0u8; 6];
        tokio::time::timeout(Duration::from_secs(10), output.read_exact(&mut reply))
            .await
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "native publication outcome unknown",
                )
            })??;
        match &reply {
            b"SAVED\n" => Ok(()),
            b"STALE\n" => Err(io::Error::other("native generation changed before commit")),
            _ => Err(io::Error::other("invalid native commit reply")),
        }
    }

    pub async fn release(mut self) {
        drop(self.input.take()); // Normal Qt helper exit releases the lock.
        if let Some(child) = self.child.take() {
            finish_helper(child).await;
        }
    }
}

impl Drop for EntryGuard {
    fn drop(&mut self) {
        drop(self.input.take()); // Also covers cancellation and stale revisions.
        if let Some(child) = self.child.take() {
            tokio::spawn(finish_helper(child));
        }
    }
}

async fn finish_helper(mut child: Child) {
    // The Qt helper normally unlocks immediately when its input closes. An
    // unresponsive helper must not hold up the entire sync loop.
    let grace = Duration::from_millis(750);
    if !matches!(tokio::time::timeout(grace, child.wait()).await, Ok(Ok(_))) {
        eprintln!("native lock helper did not exit after closing its input");
        let _ = child.start_kill();
    }
}
