use super::*;
use std::os::unix::fs::PermissionsExt;

impl Journal {
    pub fn awaiting_key(&self) -> bool {
        !self.history.entries.is_empty() && !self.history.current_key()
    }

    // A rotation names every confirmed tip. Keep the unconfirmed suffix
    // out of that comparison, including a delivery interrupted on disk.
    pub(crate) fn stage_key(&self, scope: &str) -> io::Result<Option<(tempfile::TempDir, Self)>> {
        self.check_root()?;
        let stale = || io::Error::other(STALE);
        let h = &self.history;
        if self.uncertain || h.live != scope || self.root.join(".pending-books").try_exists()? {
            return Err(stale());
        }
        if h.fully_confirmed() && !self.root.join(".pending-delivery").try_exists()? {
            return Ok(None);
        }
        let dir = tempfile::Builder::new()
            .prefix(".pending-key-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in(self.root.parent().ok_or_else(stale)?)?;
        let mut next = Self::open(dir.path(), h.vault.clone())?;
        for (id, entry) in &h.entries {
            if h.is_confirmed(id) {
                let route = &entry.header;
                next.receive(id, &self.packet(id)?, &route.branch, &route.parent)?;
            }
        }
        Ok(Some((dir, next)))
    }

    pub(crate) fn resume_writer(&mut self, prior: &Self, writer: &str) -> io::Result<()> {
        let stale = || io::Error::other(STALE);
        prior.check_root()?;
        // This device is the only writer on this branch. A lost reply can
        // confirm local saves but cannot supply new ones.
        if self
            .history
            .entries
            .iter()
            .any(|(id, entry)| entry.header.branch == writer && !prior.history.contains(id))
        {
            return Err(stale());
        }
        let mut replay = DraftReplay::new();
        for (id, entry) in &prior.history.entries {
            if self.history.contains(id) {
                continue;
            }
            if entry.header.branch != writer || prior.history.is_confirmed(id) {
                return Err(stale());
            }
            let next = replay
                .reseal(&self.history, id, &prior.packet(id)?)
                .map_err(io::Error::other)?
                .ok_or_else(stale)?;
            self.append(&Vault::id(&next), &next)?;
        }
        if self.history.parts.contains_key(writer) {
            return Err(stale());
        }

        // Physical installation can stop either side of the journal commit.
        // In both cases let the delivery code check the actual tablet files.
        let bytes = match read_packet(&prior.root.join(".pending-delivery")) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            result => result?,
        };
        let id = Vault::id(&bytes);
        let next = if prior.history.contains(&id) {
            if prior.history.tip(writer) != Some(&id) {
                return Err(stale());
            }
            self.packet(self.history.tip(writer).ok_or_else(stale)?)?
        } else {
            replay
                .reseal(&self.history, &id, &bytes)
                .map_err(io::Error::other)?
                .ok_or_else(stale)?
        };
        self.persist(&self.root.join(".pending-delivery"), &next)?;
        self.delivery(writer, true)?.ok_or_else(stale)?;
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn change_key_during_delivery_or_a_later_offline_capture() -> io::Result<()> {
    let (live, old, writer) = ("01".repeat(16), "02".repeat(32), "03".repeat(16));
    for step in 0..3 {
        let folder = tempfile::tempdir()?;
        let open = |path: &Path, key| Journal::open(path, Vault::from_hex(&live, key).unwrap());
        let mut log = open(folder.path(), &old)?;
        let root = save(&mut log, &live, ROOT, Action::Edit, ("p/ink", b"a"));
        log.fork_writer(&writer, None)?;
        let incoming = save(&mut log, &live, &root, Action::Edit, ("p/ink", b"b"));
        for slot in 0..3 {
            let id = log.ids()[slot].clone();
            log.received_locally(&id)?;
        }
        log.save_frontier()?;
        let key = log.history.next_key(&old).unwrap();
        let marker = log.history.prepare_rotation(&key, Changes::new()).unwrap();
        let delivery = log.delivery(&writer, false)?.unwrap();
        log.stage_delivery(&delivery)?;
        match step {
            0 => (),
            1 => assert!(log
                .finish_delivery(&delivery, || Err(io::Error::other("stop")))
                .is_err()),
            _ => {
                log.finish_delivery(&delivery, || Ok(()))?;
                log.capture(&writer, [Ok(("p/ink".into(), vec![7; 8192]))], || Ok(()))?;
            }
        }
        drop(log);

        let prior = open(folder.path(), &key)?;
        assert!(prior.awaiting_key());
        let (dir, mut next) = prior.stage_key(&live)?.unwrap();
        assert_eq!(dir.path().metadata()?.mode() & 0o777, 0o700);
        next.receive(&Vault::id(&marker), &marker, &live, &incoming)?;
        next.resume_writer(&prior, &writer)?;
        drop(next);
        let mut next = open(dir.path(), &key)?;
        if step < 2 {
            let pending = next.delivery(&writer, true)?.unwrap();
            assert_eq!(pending.committed, step == 1);
            assert_eq!(pending.source, incoming);
            next.finish_delivery(&pending, || Ok(()))?;
        }
        let tip = next.history.head(&writer).unwrap();
        let expected = if step < 2 { vec![b'b'] } else { vec![7; 8192] };
        assert_eq!(next.read(&tip, "p/ink")?, Some(expected));
        assert_eq!(next.read(&root, "p/ink")?, Some(vec![b'a']));
        assert!(next.delivery(&writer, true)?.is_none());
    }
    Ok(())
}
