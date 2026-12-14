use super::*;
use crate::native_capture::{exchange_entries, private_child};

pub(super) struct Prepared {
    registration: Book,
    previous: Journal,
    writer: String,
    folder: tempfile::TempDir,
}

impl Directory {
    pub(super) fn renew_key(
        &mut self,
        doc: &str,
        registration: Book,
        mut journal: Journal,
        relay: relay::Relay,
    ) {
        self.renewing.insert(
            doc.into(),
            tokio::spawn(async move {
                let _slot = relay::TRANSFERS.acquire().await.unwrap();
                let staged = relay.refresh_key(&mut journal).await?;
                Ok(staged.map(|folder| Prepared {
                    registration,
                    previous: journal,
                    writer: relay.writer,
                    folder,
                }))
            }),
        );
    }

    pub(super) fn install_key(&mut self, entry: &Entry, change: Prepared) -> io::Result<()> {
        let Prepared {
            registration,
            previous,
            writer,
            folder,
        } = change;
        let book = entry.book.as_ref().ok_or_else(invalid)?;
        if book != &registration {
            return Err(invalid());
        }
        let path = self.path.join(&book.library);
        let prior = private_child(&self.home, &path)?;
        let staged = private_child(&self.home, folder.path())?;
        let vault = Vault::from_hex(&book.library, &book.key).map_err(io::Error::other)?;
        let next = Journal::open(folder.path(), vault)?;
        let head = next
            .history()
            .live_head(&book.library)
            .ok_or_else(invalid)?;
        let listed = entry.indexed.as_ref().unwrap_or(&book.revision);
        if !next
            .history()
            .live_range(&book.library, &book.revision, listed)
            || next.read(listed, "metadata")?.as_deref() != Some(entry.metadata.as_bytes())
        {
            return Err(invalid());
        }
        if let Some((_, fork)) = next
            .ids()
            .filter_map(|id| next.route(id))
            .find(|(b, _)| *b == writer)
        {
            if !next
                .history()
                .live_range(&book.library, &book.revision, fork)
            {
                return Err(invalid());
            }
        }
        verify_member(&next, &book.revision, &entry.document, Some(&book.kind))?;
        verify_member(&next, &head, &entry.document, Some(&book.kind))?;

        // The transfer receipt may name a private save that had to be
        // re-encrypted. Keep both IDs until the new journal reopens.
        if let Some(local) = self
            .local
            .books
            .get_mut(&entry.document)
            .filter(|p| p.joined.is_some())
        {
            let writer = relay::Relay::book_writer(&self.relay.writer, &book.library, local.stock);
            let pin = local
                .joined
                .iter()
                .chain(&local.prior_join)
                .find(|id| previous.history().on_branch(&writer, id))
                .ok_or_else(invalid)?
                .clone();
            let joined = if next.history().on_branch(&writer, &pin) {
                pin.clone()
            } else {
                next.history().head(&writer).ok_or_else(invalid)?
            };
            if local.joined.as_ref() != Some(&joined) {
                local.joined = Some(joined);
                local.prior_join = Some(pin);
                self.dirty = true;
                self.persist_enrollment()?;
            }
        }
        let from = folder.path().file_name().ok_or_else(invalid)?;
        let to = path.file_name().ok_or_else(invalid)?;
        previous.check_root()?;
        next.check_root()?;
        exchange_entries(&self.home, from, to)?;
        if let Err(e) = self.home.sync_all().and_then(|_| {
            crate::native_capture::check_directory_path(&staged, &path)?;
            crate::native_capture::check_directory_path(&prior, folder.path())
        }) {
            let _ = folder.keep();
            return Err(e);
        }
        Ok(())
    }
}
