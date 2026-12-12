use super::*;
use crate::{
    server::AppState,
    store::{sha256_hex, WriteError},
};
use weft_revisions::Delivery;

fn framed(page: &[u8]) -> bool {
    let Some(mut data) = page.strip_prefix(b"reMarkable .lines file, version=6          ") else {
        return false;
    };
    if data.is_empty() {
        return false;
    }
    while let Some((header, rest)) = data.split_at_checked(8) {
        let length = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        if header[4] != 0 || length > rest.len() {
            return false;
        }
        data = &rest[length..];
    }
    data.is_empty()
}

fn changed(_: WriteError) -> io::Error {
    io::Error::other("Cannot certify the installed page")
}

impl Notebook {
    // Resume the sealed receipt before scanning. Otherwise a restart between
    // rename and acknowledgement could turn our own install into a pen edit.
    pub(super) async fn update(
        &mut self,
        state: &AppState,
        writer: Option<&str>,
        wake: &tokio::sync::Notify,
    ) -> io::Result<()> {
        let root = &state.store.xochitl_dir;
        if let Some(branch) = writer {
            let pending = self.journal.lock().unwrap().delivery(branch, true)?;
            if let Some(delivery) = pending {
                self.install(state, delivery, true).await?;
                wake.notify_one();
            }
        }
        if tokio::task::block_in_place(|| self.capture(root, writer))? {
            wake.notify_one();
        }
        if let Some(branch) = writer {
            let next = self.journal.lock().unwrap().delivery(branch, false)?;
            if let Some(delivery) = next {
                self.install(state, delivery, false).await?;
                wake.notify_one();
            }
        }
        Ok(())
    }

    async fn install(&self, state: &AppState, delivery: Delivery, resume: bool) -> io::Result<()> {
        // Only project a complete version. Never install the page half of
        // a change that also needs a different catalogue or image.
        let [key] = delivery.keys.as_slice() else {
            return Err(invalid());
        };
        let page = key
            .strip_suffix("/ink")
            .filter(|p| uuid(p))
            .ok_or_else(invalid)?;
        let doc = &self.document;
        let store = &state.store;
        let (prior, target) = tokio::task::block_in_place(|| -> io::Result<_> {
            let log = self.journal.lock().unwrap();
            let prior = log.read(&delivery.parent, key)?.ok_or_else(invalid)?;
            let next = log.read(&delivery.source, key)?.ok_or_else(invalid)?;
            if !framed(&next) {
                return Err(invalid());
            }
            Ok((sha256_hex(&prior), next))
        })?;
        let desired = sha256_hex(&target);
        let check = || {
            if !inventory(&store.xochitl_dir, doc)?.contains_key(key)
                || !store
                    .notebook_order(doc)
                    .is_some_and(|order| order.iter().any(|p| p == page))
            {
                return Err(invalid());
            }
            Ok(())
        };
        check()?;
        if !resume
            || store
                .read_page(doc, page)
                .is_none_or(|(_, sha)| sha != desired)
        {
            store
                .install_journal_page(doc, page, &prior, &target, || {
                    check()?;
                    if !resume {
                        self.journal.lock().unwrap().stage_delivery(&delivery)?;
                    }
                    Ok(())
                })
                .await
                .map_err(changed)?;
        }
        store
            .certify_page_for_refresh(doc, page, Some(&prior), &desired)
            .await
            .map_err(changed)?;
        if let Some(bus) = &state.dbus {
            if !crate::dbus::trigger_reload(bus, doc, &[format!("{doc}/{page}.rm")]).await {
                return Err(io::Error::other("Editor reload pending"));
            }
        }
        check()?;
        if store
            .read_page(doc, page)
            .is_none_or(|(_, sha)| sha != desired)
        {
            return Err(invalid());
        }
        self.journal.lock().unwrap().finish_delivery(delivery)
    }
}
