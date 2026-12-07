use anyhow::{Context, Result};
use std::process::{Output, Stdio};
use std::time::Duration;
use tokio::process::{Child, Command};

pub fn command(program: &str) -> Command {
    let mut command = Command::new(program);
    command.kill_on_drop(true).process_group(0);
    command
}

// A ProxyCommand or shell pipeline can keep inherited descriptors open after SSH exits.
pub async fn bounded<F, T>(child: Child, limit: Duration, wait: F) -> Result<T::Output>
where
    F: FnOnce(Child) -> T,
    T: std::future::Future,
{
    let group = child.id().context("child has already exited")? as i32;
    let mut guard = ProcessGroup(Some(group));
    let output = tokio::time::timeout(limit, wait(child))
        .await
        .context("command timed out")?;
    guard.0 = None;
    Ok(output)
}

struct ProcessGroup(Option<i32>);

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(group) = self.0 {
            // Each child runs in its own group, so the parent is unaffected.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
    }
}

pub async fn output(command: &mut Command, limit: Duration) -> Result<Output> {
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    Ok(bounded(child, limit, Child::wait_with_output).await??)
}

pub async fn check(command: &mut Command, limit: Duration) -> Result<()> {
    let child = command.spawn()?;
    let status = bounded(child, limit, |mut child| async move { child.wait().await }).await??;
    anyhow::ensure!(status.success(), "command failed: {status}");
    Ok(())
}
