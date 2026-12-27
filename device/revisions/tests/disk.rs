#![cfg(unix)]
use std::{
    fs,
    io::{self, Write},
    os::unix::fs::{symlink, MetadataExt},
    path::Path,
};
use tempfile::tempdir;
use weft_revisions::{ink, log::Batch, Journal, Provenance, Vault};

const SCOPE: &str = "01010101010101010101010101010101";
const EDITOR: &str = "02020202020202020202020202020202";
const STOCK: &str = "03030303030303030303030303030303";
const PAGE: &str = "00000000-0000-4000-8000-000000000001";
const OTHER: &str = "00000000-0000-4000-8000-000000000002";

fn open(dir: &Path) -> io::Result<Journal> {
    Journal::open(dir, Vault::new(&[1; 16], &[2; 32]).unwrap())
}

fn save(log: &mut Journal, key: &str, bytes: &[u8]) -> io::Result<String> {
    let mut edit = Batch::default();
    edit.put(key.into(), log.read("", key)?, Some(bytes.to_vec()))
        .unwrap();
    log.publish("edit", edit)
}

fn receive(log: &mut Journal, source: &Journal, id: &str) -> io::Result<()> {
    let (packet, objects) = source.package(id)?;
    log.receive(&packet, &objects)
}

#[test]
fn holes_are_not_receipts_and_order_does_not_affect_replay() -> io::Result<()> {
    let home = tempdir()?;
    let other = tempdir()?;
    let mut a = open(home.path())?;
    let mut b = open(other.path())?;
    let first = save(&mut a, "api/a", b"one")?;
    let second = save(&mut a, "api/b", b"two")?;
    let third = save(&mut a, "api/c", b"three")?;
    receive(&mut b, &a, &third)?;
    receive(&mut b, &a, &first)?;
    assert_eq!(b.inventory().have[0].ranges, [(1, 1), (3, 3)]);
    assert!(b.confirm(&a.inventory()).is_err());
    let sparse = b.inventory();
    a.confirm(&sparse)?;
    assert!(a.is_confirmed(&first));
    assert!(!a.is_confirmed(&second));
    // The third save is present, but its full observed state isn't yet.
    assert!(!a.is_confirmed(&third));
    receive(&mut b, &a, &second)?;
    let before = b.progress();
    receive(&mut b, &a, &second)?;
    assert_eq!(b.progress(), before);
    assert_eq!(a.inventory().tag, b.inventory().tag);
    let mut forged = b.inventory();
    forged.tag = Vault::id(b"not the same commitments");
    assert!(a.confirm(&forged).is_err());
    a.confirm(&b.inventory())?;
    assert!(a.confirm(&sparse).is_err());
    drop(a);
    let a = open(home.path())?;
    assert!(a.fully_confirmed() && a.is_confirmed(&third));
    assert_eq!(a.log().state_hash(), b.log().state_hash());
    Ok(())
}

#[test]
fn restart_reuses_the_writer_but_restoring_a_copy_does_not() -> io::Result<()> {
    let dir = tempdir()?;
    let copy = tempdir()?;
    let mut log = open(dir.path())?;
    assert!(open(dir.path()).is_err());
    let first = save(&mut log, "api/text", b"private text never sent to relay")?;
    let writer = log.save(&first)?.writer;
    drop(log);
    for entry in fs::read_dir(dir.path())? {
        let entry = entry?;
        let raw = fs::read(entry.path())?;
        assert!(!raw.windows(12).any(|b| b == b"private text"));
        assert_eq!(entry.metadata()?.mode() & 0o077, 0);
        fs::copy(entry.path(), copy.path().join(entry.file_name()))?;
    }
    let mut a = open(dir.path())?;
    let second = save(&mut a, "api/text", b"second")?;
    assert_eq!(a.save(&second)?.writer, writer);
    assert_eq!(a.save(&second)?.seq, 2);
    let mut b = open(copy.path())?;
    let separate = save(&mut b, "api/other", b"separate")?;
    assert_ne!(b.save(&separate)?.writer, writer);
    assert_eq!(b.save(&separate)?.seq, 1);
    receive(&mut b, &a, &second)?;
    receive(&mut a, &b, &separate)?;
    assert_eq!(a.inventory().tag, b.inventory().tag);
    Ok(())
}

#[test]
fn a_copied_journal_can_reopen_with_its_prior_profile_after_failed_setup() -> io::Result<()> {
    let first = "02".repeat(32);
    let rotated = format!("{first}.{}{}", "03".repeat(32), "04".repeat(32));
    for prior in [first.as_str(), rotated.as_str()] {
        let dir = tempdir()?;
        let copy = tempdir()?;
        let vault = Vault::from_hex(SCOPE, prior).unwrap();
        let mut source = Journal::open(dir.path(), vault.clone())?;
        let id = save(&mut source, "api/text", b"offline")?;
        let writer = source.save(&id)?.writer;
        drop(source);
        for entry in fs::read_dir(dir.path())? {
            let entry = entry?;
            fs::copy(entry.path(), copy.path().join(entry.file_name()))?;
        }
        let proposed = format!("{prior}.{}{}", "05".repeat(32), "06".repeat(32));
        let candidate = Journal::open(copy.path(), Vault::from_hex(SCOPE, &proposed).unwrap())?;
        assert!(candidate.awaiting_key());
        drop(candidate);
        if prior == rotated {
            assert!(open(copy.path()).is_err());
        }
        let mut restored = Journal::open(copy.path(), vault)?;
        assert!(!restored.awaiting_key());
        assert!(restored.verify_entry(&id, "api/text", b"offline")?);
        let next = save(&mut restored, "api/text", b"continued")?;
        assert_ne!(restored.save(&next)?.writer, writer);
    }
    Ok(())
}

#[test]
fn an_interrupted_append_or_replaced_file_never_advances_the_boundary() -> io::Result<()> {
    let dir = tempdir()?;
    let path = dir.path();
    let data = path.join("saves.v3");
    let state = path.join("journal.v3");
    let mut j = open(path)?;
    let first = save(&mut j, "api/file", b"kept")?;
    drop(j);
    fs::OpenOptions::new()
        .append(true)
        .open(&data)?
        .write_all(b"uncommitted")?;
    let mut j = open(path)?;
    assert_eq!(j.ids().len(), 1);
    let before = fs::read(&state)?;
    fs::write(&state, b"replacement")?;
    assert!(save(&mut j, "api/file", b"never visible").is_err());
    assert!(j.read("", "api/file").is_err());
    assert_eq!(fs::read(&state)?, b"replacement");
    drop(j);
    fs::write(state, before)?;
    let mut j = open(path)?;
    assert_eq!(j.read("", "api/file")?, Some(b"kept".to_vec()));
    let newer = save(&mut j, "api/file", b"retry")?;
    assert_eq!(j.save(&newer)?.seq, 2);
    let mut bytes = fs::read(&data)?;
    bytes[5] ^= 1;
    fs::write(&data, &bytes)?;
    assert!(j.save(&first).is_err());
    assert!(j.read(&first, "api/file").is_err());
    drop(j);
    assert!(open(path).is_err());
    fs::remove_file(&data)?;
    assert!(open(path).is_err());
    symlink(path.join("journal.v3"), data)?;
    assert!(open(path).is_err());
    Ok(())
}

#[test]
fn verify_even_no_ops_and_preserve_the_exact_first_physical_copy() -> io::Result<()> {
    let dir = tempdir()?;
    let mut j = open(dir.path())?;
    let raw = br#"{ "visibleName": "Private", "parent": "" }"#;
    let key = format!("{PAGE}/ink");
    let page = ink::empty_page(PAGE).unwrap();
    j.capture(
        SCOPE,
        [
            Ok(("metadata".into(), raw.to_vec())),
            Ok((key.clone(), page.clone())),
        ],
        || Ok(()),
    )?;
    drop(j);
    let mut j = open(dir.path())?;
    j.attach(EDITOR, Provenance::Editor, None)?;
    assert_eq!(j.originating_writer(), Some(EDITOR));
    assert!(j.attach(STOCK, Provenance::Stock, None).is_err());
    let before = j.head(EDITOR).unwrap();
    assert!(j.verify_entry(&before, "metadata", raw)?);
    assert!(j.verify_entry(&before, &key, &page)?);
    let progress = j.progress();
    assert!(j
        .capture(EDITOR, [Ok(("metadata".into(), raw.to_vec()))], || Err(
            io::Error::other("stale")
        ))
        .is_err());
    assert!(j
        .capture(
            EDITOR,
            [Ok(("metadata".into(), b"changed".to_vec()))],
            || Err(io::Error::other("stale"))
        )
        .is_err());
    assert_eq!(j.progress(), progress);
    let normalized = br#"{"parent":"","visibleName":"Private"}"#;
    j.capture(
        EDITOR,
        [Ok(("metadata".into(), normalized.to_vec()))],
        || Ok(()),
    )?;
    assert_eq!(j.ids().len(), 1);
    assert!(j.verify_entry(&j.head(EDITOR).unwrap(), "metadata", normalized)?);
    Ok(())
}

#[test]
fn registration_outlives_the_installed_page_and_the_relay_receipt() -> io::Result<()> {
    let dir = tempdir()?;
    let mut log = open(dir.path())?;
    let key = "api/file";
    let other = tempdir()?;
    let mut remote = open(other.path())?;
    let offline = save(&mut remote, "api/extra", b"offline")?;
    let first = save(&mut log, key, b"registered")?;
    save(&mut log, key, b"browser")?;
    log.confirm(&log.inventory())?;
    let editor = log.head(SCOPE).unwrap();
    log.attach(EDITOR, Provenance::Editor, Some(&editor))?;
    // An older edit can arrive after enrollment. Clock order cannot
    // reconstruct the set of saves the editor installed.
    receive(&mut log, &remote, &offline)?;
    let later = save(&mut log, key, b"tablet")?;
    log.confirm(&log.inventory())?;
    let stock = log.head(SCOPE).unwrap();
    log.attach(STOCK, Provenance::Stock, Some(&stock))?;

    for bytes in [b"updated".as_slice(), b"another edit"] {
        let next = save(&mut log, key, bytes)?;
        log.confirm(&log.inventory())?;
        for writer in [EDITOR, STOCK] {
            let d = log.delivery(writer, false)?.unwrap();
            log.stage_delivery(&d)?;
            log.finish_delivery(&d, || Ok(()))?;
        }
        let ids = log.log().versions();
        drop(log);
        log = open(dir.path())?;
        assert_eq!(log.log().versions(), ids);
        assert!(log.live_range(SCOPE, &first, &editor));
        assert!(log.live_range(SCOPE, &later, &stock));
        assert!(!log.live_range(SCOPE, &later, &editor));
        assert!(!log.live_range(EDITOR, &first, &editor));
        assert!(!log.live_range(SCOPE, &offline, &editor));
        assert!(log.live_range(SCOPE, &offline, &stock));
        for (writer, origin, before) in [
            (EDITOR, &editor, b"browser".as_slice()),
            (STOCK, &stock, b"tablet"),
        ] {
            assert_eq!(log.attached(writer), Some(origin.as_str()));
            assert!(!log.live_range(SCOPE, &next, origin));
            assert!(log.verify_entry(origin, key, before)?);
            assert!(log.verify_entry(&log.head(writer).unwrap(), key, bytes)?);
            assert!(log.delivery(writer, true)?.is_none());
        }
    }
    Ok(())
}

#[test]
fn registration_can_cover_a_sparse_subset_that_was_never_a_local_prefix() -> io::Result<()> {
    let home = tempdir()?;
    let other = tempdir()?;
    let mut log = open(home.path())?;
    let mut remote = open(other.path())?;
    let local = save(&mut log, "api/local", b"local")?;
    let first = save(&mut remote, "api/first", b"one")?;
    let gap = save(&mut remote, "api/gap", b"two")?;
    let last = save(&mut remote, "api/last", b"three")?;
    let partial = tempdir()?;
    let mut source = open(partial.path())?;
    for id in [&first, &last] {
        receive(&mut source, &remote, id)?;
        receive(&mut log, &remote, id)?;
    }
    let sparse = source.inventory();
    log.confirm(&sparse)?;
    log.attach(EDITOR, Provenance::Editor, Some(&sparse.tag))?;
    receive(&mut log, &remote, &gap)?;
    log.confirm(&log.inventory())?;
    let d = log.delivery(EDITOR, false)?.unwrap();
    log.stage_delivery(&d)?;
    log.finish_delivery(&d, || Ok(()))?;
    drop(log);
    let log = open(home.path())?;
    assert_eq!(log.log().selection(&sparse.tag).unwrap(), sparse.have);
    assert!(log.live_range(SCOPE, &first, &sparse.tag));
    assert!(!log.live_range(SCOPE, &gap, &sparse.tag));
    assert!(!log.live_range(SCOPE, &local, &sparse.tag));
    assert!(log.verify_entry(&log.head(EDITOR).unwrap(), "api/gap", b"two")?);
    Ok(())
}

#[test]
fn resumed_pdf_upgrade_uses_the_verified_source_and_the_installed_catalogue() -> io::Result<()> {
    let before = serde_json::json!({
        "fileType":"pdf","formatVersion":1,"pages":[PAGE],"redirectionPageMap":[0],
        "pageCount":1,"originalPageCount":1,"coverPageNumber":0
    })
    .to_string()
    .into_bytes();
    let after = serde_json::json!({
        "fileType":"pdf","formatVersion":2,"pageCount":1,"coverPageNumber":0,
        "cPages":{"original":{"value":1,"timestamp":"1:1"},
            "uuids":[{"first":OTHER,"second":1}],
            "pages":[{"id":PAGE,"idx":{"value":"ba","timestamp":"1:2"},
                      "redir":{"value":0,"timestamp":"1:2"}}]}
    })
    .to_string()
    .into_bytes();
    for replace in [false, true] {
        let home = tempdir()?;
        let mut log = open(home.path())?;
        save(&mut log, "pdf", b"%PDF-1.7\noriginal")?;
        let old = save(&mut log, "content", &before)?;
        log.attach(STOCK, Provenance::Stock, Some(&old))?;
        if replace {
            save(&mut log, "pdf", b"%PDF-1.7\nother")?;
        }
        save(&mut log, "content", &after)?;
        log.confirm(&log.inventory())?;
        #[cfg(feature = "relay")]
        {
            // A sidecar with the same shape but different bytes has no receipt.
            let bytes = [before.as_slice(), b" "].concat();
            let receipt = log.inventory().tag;
            let count = log.ids().len();
            for (input, allowed) in [(&before, !replace), (&bytes, false)] {
                let result = log.capture_siblings(
                    STOCK,
                    std::iter::once("content"),
                    |_| true,
                    |_| Ok(input.clone()),
                    || Ok(()),
                );
                assert_eq!(
                    matches!(result, Ok(weft_revisions::SiblingCapture::Merged(_))),
                    allowed
                );
                assert_eq!(log.inventory().tag, receipt);
                assert_eq!(log.ids().len(), count);
            }
        }
        let out = log.delivery(STOCK, false)?.unwrap();
        log.stage_delivery(&out)?;
        drop(log);
        let log = open(home.path())?;
        let d = log.delivery(STOCK, true)?.unwrap();
        assert_eq!(
            log.installation_pages(&d, &before, &after).is_some(),
            !replace
        );
        let unverified = |bytes: &[u8]| [bytes, b" "].concat();
        assert!(log
            .installation_pages(&d, &unverified(&before), &after)
            .is_none());
        assert!(log
            .installation_pages(&d, &before, &unverified(&after))
            .is_none());
    }
    Ok(())
}

#[cfg(feature = "relay")]
#[test]
fn delayed_pdf_list_must_precede_the_installed_list_on_the_same_paper() -> io::Result<()> {
    use serde_json::json;
    use weft_revisions::SiblingCapture::Merged;

    let original = json!({"fileType":"pdf","formatVersion":1,"pages":[PAGE],
        "redirectionPageMap":[0],"pageCount":1,"originalPageCount":1,"coverPageNumber":0})
    .to_string()
    .into_bytes();
    let note = |id: &str, pos: &str| {
        json!({"id":id,"idx":{"value":pos,"timestamp":"1:3"},
        "template":{"value":"Blank","timestamp":"1:3"}})
    };
    let first = json!({"fileType":"pdf","formatVersion":2,"pageCount":2,"coverPageNumber":0,
        "cPages":{"original":{"value":1,"timestamp":"1:1"},"uuids":[{"first":OTHER,"second":1}],
        "pages":[{"id":PAGE,"idx":{"value":"ba","timestamp":"1:2"},
                  "redir":{"value":0,"timestamp":"1:2"}},note(OTHER,"bb")]}});
    for case in ["same", "paper", "restamp", "unrelated", "missing"] {
        let home = tempdir()?;
        let mut journal = open(home.path())?;
        save(&mut journal, "pdf", b"%PDF-1.7\noriginal")?;
        if case != "unrelated" {
            save(&mut journal, "content", &original)?;
        }
        if case == "paper" {
            save(&mut journal, "pdf", b"%PDF-1.7\nreplacement")?;
        }
        let installed = save(&mut journal, "content", first.to_string().as_bytes())?;
        journal.confirm(&journal.inventory())?;
        journal.attach(STOCK, Provenance::Stock, Some(&installed))?;
        if case == "unrelated" {
            // The original bytes occur in the journal, but only AFTER B.
            save(&mut journal, "content", &original)?;
        }
        let mut next = first.clone();
        next["pageCount"] = 3.into();
        let pages = next["cPages"]["pages"].as_array_mut().unwrap();
        pages.push(note("00000000-0000-4000-8000-000000000003", "bc"));
        if case == "restamp" {
            pages[1]["idx"]["timestamp"] = "1:4".into();
        }
        if case == "missing" {
            pages.remove(1);
            next["pageCount"] = 2.into();
        }
        save(&mut journal, "content", next.to_string().as_bytes())?;
        let receipt = journal.inventory();
        let count = journal.ids().len();
        drop(journal);
        let mut journal = open(home.path())?;
        let echo = |j: &mut Journal, bytes: &[u8]| {
            j.capture_siblings(
                STOCK,
                std::iter::once("content"),
                |_| true,
                |_| Ok(bytes.to_vec()),
                || Ok(()),
            )
        };
        let pending = echo(&mut journal, &original);
        if case == "same" {
            assert!(matches!(
                pending,
                Ok(weft_revisions::SiblingCapture::Captured)
            ));
        } else {
            assert!(!matches!(pending, Ok(Merged(_))), "{case}");
        }
        journal.confirm(&receipt)?;
        let unknown = [original.as_slice(), b" "].concat();
        assert!(
            !matches!(echo(&mut journal, &unknown), Ok(Merged(_))),
            "{case}"
        );
        for _ in 0..2 {
            assert_eq!(
                matches!(echo(&mut journal, &original), Ok(Merged(_))),
                case == "same",
                "{case}"
            );
            assert_eq!(journal.inventory().tag, receipt.tag);
            assert_eq!(journal.ids().len(), count);
        }
    }
    Ok(())
}

#[test]
fn interrupted_install_preserves_its_target_while_later_changes_arrive() -> io::Result<()> {
    let dir = tempdir()?;
    let mut log = open(dir.path())?;
    let root = save(&mut log, "api/file", b"one")?;
    log.attach(EDITOR, Provenance::Editor, Some(&root))?;
    let target = save(&mut log, "api/file", b"two")?;
    assert!(log.delivery(EDITOR, false)?.is_none());
    log.confirm(&log.inventory())?;
    let d = log.delivery(EDITOR, false)?.unwrap();
    assert!(log.is_confirmed(&target));
    log.stage_delivery(&d)?;
    assert!(log
        .capture(EDITOR, [Ok(("api/file".into(), vec![9]))], || Ok(()))
        .is_err());
    save(&mut log, "api/file", b"three")?;
    log.confirm(&log.inventory())?;
    drop(log);
    let mut log = open(dir.path())?;
    let resumed = log.delivery(EDITOR, true)?.unwrap();
    assert_eq!(resumed.keys, ["api/file"]);
    assert!(log.verify_entry(&resumed.source, "api/file", b"two")?);
    assert!(!resumed.committed);
    assert!(log
        .finish_delivery(&resumed, || Err(io::Error::other("cleanup failed")))
        .is_err());
    drop(log);
    let mut log = open(dir.path())?;
    let cleanup = log.delivery(EDITOR, true)?.unwrap();
    assert!(cleanup.committed);
    assert!(log.cancel_delivery(&cleanup).is_err());
    log.finish_delivery(&cleanup, || Ok(()))?;
    assert!(log.delivery(EDITOR, true)?.is_none());
    assert!(log.verify_entry(&log.head(EDITOR).unwrap(), "api/file", b"two")?);
    let next = log.delivery(EDITOR, false)?.unwrap();
    assert!(log.verify_entry(&next.source, "api/file", b"three")?);
    assert_eq!(log.ids().len(), 3);
    Ok(())
}

#[test]
fn a_pending_native_page_does_not_hold_unrelated_pages() -> io::Result<()> {
    let dir = tempdir()?;
    let mut log = open(dir.path())?;
    let opaque = format!("{PAGE}/ink");
    let known = format!("{OTHER}/ink");
    let first = save(&mut log, "document", b"unrelated")?;
    log.attach(EDITOR, Provenance::Editor, Some(&first))?;
    let future = b"reMarkable .lines file, version=9    ";
    save(&mut log, &opaque, future)?;
    save(&mut log, &known, &ink::empty_page(OTHER).unwrap())?;
    log.confirm(&log.inventory())?;
    let d = log.delivery(EDITOR, false)?.unwrap();
    assert!(log.pending_keys().contains(&opaque));
    assert_eq!(d.keys, std::slice::from_ref(&known));
    log.stage_delivery(&d)?;
    log.finish_delivery(&d, || Ok(()))?;
    drop(log);
    let log = open(dir.path())?;
    let local = log.head(EDITOR).unwrap();
    assert!(log.read(&local, &known)?.is_some());
    assert!(log.read(&local, &opaque)?.is_none());
    assert!(log.verify_entry("", &opaque, future)?);
    assert!(log.delivery(EDITOR, false)?.is_none());
    Ok(())
}

#[test]
fn copy_views_never_claim_an_uninstalled_peer_edit() -> io::Result<()> {
    let dir = tempdir()?;
    let mut log = open(dir.path())?;
    let root = save(&mut log, "api/common", b"common")?;
    log.attach(EDITOR, Provenance::Editor, Some(&root))?;
    log.attach(STOCK, Provenance::Stock, Some(&root))?;
    let remote = save(&mut log, "api/peer", b"peer")?;
    log.capture(
        EDITOR,
        [Ok(("api/local".into(), b"offline".to_vec()))],
        || Ok(()),
    )?;
    let local = log.latest_save("api/local").unwrap();
    log.capture(STOCK, [Ok(("api/stock".into(), b"cloud".to_vec()))], || {
        Ok(())
    })?;
    let stock = log.latest_save("api/stock").unwrap();
    for tip in [
        local.clone(),
        stock.clone(),
        log.head(EDITOR).unwrap(),
        log.head(STOCK).unwrap(),
    ] {
        assert!(log.read(&tip, "api/peer")?.is_none());
    }
    assert!(!log.live_range(SCOPE, &remote, &local));
    assert!(log.read(&stock, "api/local")?.is_none());
    assert!(log.unpublished(EDITOR) && log.unpublished(STOCK));
    log.confirm(&log.inventory())?;
    assert!(!log.unpublished(EDITOR) && !log.unpublished(STOCK));
    assert!(
        log.verify_entry("", "api/local", b"offline")?
            && log.verify_entry("", "api/stock", b"cloud")?
    );
    Ok(())
}

// Synthetic cfc14857 journal under the test key. Two regular saves and a
// tablet copy with an outstanding install. Keep authentic v2 ciphertext
// here so this test needs neither the old writer nor network access.
#[test]
fn import_and_finish_an_offline_v2_install_without_touching_originals() -> io::Result<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let dir = tempdir()?;
    let originals = [
        (".pending-delivery-02020202020202020202020202020202", "AW7kT8KWS5HiMnE8CoeYBRGnxmBKhCEsNke6Q3uAaFBbj5giOMhaNTBEWAf8s++/5lrOza4DTDCKybSHIKJ9Z8Dc5ukHcnjefJYH9uvpS7d+XrxPIcZ8Yjfn9TfAGqzjSD2VP671O85Cc58/Ge5gVOKCzjZiKWjh5rhuO7Qhtd6xvFxP7X+O26HAzi6ZEk5eNaZov1lRk8vLvY3G871fFtiPsD7SHKNAx46KEip94vAvsOSSzLp5sR/ENVZQKvbXq5KJn6aYAcMxZCv2jXA="),
        ("0000000000000000.62fb0a2f69e9f378ea3ebed6e1f871f085c8e10a56b7621580b14a7d095874b0", "AQL4Yrfc/G8eq0AFkIR2ZO69YObEYV+w6TrBGPRsZrY1rqi2y0W9gSloCD/5/RX3JNU6KDYfKPkkmx3FmMa5jMesD6YGprQOCaSpDvIqyty9yjic/dl6gtknvW8I3mWlc4rclPpvzpOIILEZdKGd48Y9uBzem7B2B221k71ftbukCVv6jbaKRA=="),
        ("0000000000000001.864ecaff3cbfe7971a0d3ca982c6796fa8b51eef23ab5fc804e9abf4ef1b1a00", "AcpIxbUJuqGsniu55OgWCEECyTYzKe91MORvkXNVnArPTw7Xhkin43+hPMC3nUuCYjwE+icS898ehnUBRwa8iXS2zRS4YGttSjC/2YlYmc7C1GuY6ekLnId123sUgulTUrpVuzGhURdreuctGK0Hbk9Q1H7R0xFhAdaGaZbggYC+K46bm4C2DqN+fmIakQ=="),
        ("0000000000000002.50facd14461395bb0222259f784842f8293fc29d28f02ab7ae87145bdc0fafdf", "ATqv/qZuq2gi1863HO2L1GpW7hcsHoBxArEPXcn03WmXQ1bpSY30ILpXml3pIUkvoMSDmymn/DdYVfx2TZYpMVppsCpd0eq2brZ02zkc4sPg/eVDQZNQpvRQhhm+CWgZaQ5DHzHFlkigyNUFLX0MPD/HVbw2+k3KmIrLWvEvgG26DUwBEuzIWClmXwGOVanoIoW6+HY5pFKtY1yQbfOUw4rkF/MkR4FX5rKTsuzARuLXRy42jRUx4tvDjFdI8mXEQg/EkqbfhfxbcOU8NY8vcZ4gX3p+ZbTgUM6y+zfnhhwTP74inR6qCyo="),

    ];
    for (name, encoded) in originals {
        fs::write(dir.path().join(name), STANDARD.decode(encoded).unwrap())?;
    }
    assert!(Journal::open(dir.path(), Vault::new(&[1; 16], &[3; 32]).unwrap()).is_err());
    assert!(!dir.path().join("journal.v3").exists());
    let mut j = open(dir.path())?;
    let d = j.delivery(EDITOR, true)?.unwrap();
    assert_eq!(d.keys, ["api/edit"]);
    let active = j.commitment(&d.source).unwrap();
    assert_ne!(active, d.source);
    assert_eq!(j.commitment(active), Some(active));
    assert!(j.verify_entry(&d.parent, "api/edit", b"original")?);
    assert!(j.verify_entry(&d.source, "api/edit", b"undelivered")?);
    j.finish_delivery(&d, || Ok(()))?;
    let ids = j.log().versions();
    drop(j);
    let j = open(dir.path())?;
    assert_eq!(j.log().versions(), ids);
    assert!(j.delivery(EDITOR, true)?.is_none());
    assert!(j.verify_entry(&j.head(EDITOR).unwrap(), "api/edit", b"undelivered")?);
    for (name, encoded) in originals {
        assert_eq!(
            fs::read(dir.path().join(name))?,
            STANDARD.decode(encoded).unwrap()
        );
    }
    Ok(())
}

#[test]
fn repacking_an_object_never_changes_its_commitment_or_skips_verification() -> io::Result<()> {
    let dir = tempdir()?;
    let mut j = open(dir.path())?;
    let source = (0..131072).map(|i| (i % 197) as u8).collect::<Vec<_>>();
    let seed = [11; 32];
    let mut edit = Batch::default();
    edit.put("pdf".into(), None, Some(source.clone())).unwrap();
    let first = j
        .log()
        .prepare(
            weft_revisions::log::WriteContext::new(&seed, 1, (0, 0), 1, 0),
            "edit",
            edit,
        )
        .unwrap();
    let id = &first.save.commitment;
    j.receive(&first.save, &first.objects)?;
    let tag = j.inventory().tag;
    let next = j
        .log()
        .reseal(&seed, 1, &first.save, &first.objects)
        .unwrap();
    assert_eq!(&next.save.commitment, id);
    assert_ne!(first.save.objects, next.save.objects);
    let mut broken = next.objects.clone();
    broken.values_mut().next().unwrap()[20] ^= 1;
    assert!(j.receive(&next.save, &broken).is_err());
    assert_eq!(j.save(id)?.generation, 0);
    j.receive(&next.save, &next.objects)?;
    assert_eq!(j.save(id)?.generation, 1);
    assert_eq!(j.inventory().tag, tag);
    assert_eq!(j.ids().len(), 1);
    drop(j);
    let j = open(dir.path())?;
    assert!(j.verify_entry(id, "pdf", &source)?);
    assert_eq!(j.save(id)?.objects, next.save.objects);
    assert_eq!(j.ids().len(), 1);
    let object = dir.path().join(format!("object-{}", next.save.objects[0]));
    fs::write(&object, b"altered")?;
    assert!(j.package(id).is_err());
    drop(j);
    assert!(open(dir.path()).is_err());
    Ok(())
}

#[test]
fn a_missing_or_changed_source_cannot_erase_original_annotations() -> io::Result<()> {
    let dir = tempdir()?;
    let files = tempdir()?;
    let path = files.path().join("source.pdf");
    let bytes = b"%PDF-1.5\noriginal";
    fs::write(&path, bytes)?;
    let mut j = open(dir.path())?;
    let input = weft_revisions::source_files("pdf", fs::File::open(&path)?)?;
    fs::write(&path, b"%PDF-1.6\nchanged size")?;
    assert!(j.capture(SCOPE, input, || Ok(())).is_err());
    assert_eq!(j.ids().len(), 0);
    fs::write(&path, bytes)?;
    let key = format!("{PAGE}/ink");
    let ink = ink::empty_page(PAGE).unwrap();
    j.capture(
        SCOPE,
        weft_revisions::source_files("pdf", fs::File::open(&path)?)?
            .chain([Ok((key.clone(), ink.clone()))]),
        || Ok(()),
    )?;
    j.attach(EDITOR, Provenance::Editor, None)?;
    let initial = j.initial().unwrap().to_owned();
    j.attach(STOCK, Provenance::Stock, Some(&initial))?;
    let replacement = || [Ok(("pdf".into(), b"unrelated".to_vec()))];
    assert_eq!(
        j.capture(EDITOR, replacement(), || Ok(()))
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    assert_eq!(
        j.capture(STOCK, replacement(), || Ok(()))
            .unwrap_err()
            .kind(),
        io::ErrorKind::WouldBlock
    );
    assert_eq!(
        j.capture(EDITOR, replacement(), || Err(
            io::ErrorKind::Interrupted.into()
        ))
        .unwrap_err()
        .kind(),
        io::ErrorKind::Interrupted
    );
    j.capture(EDITOR, std::iter::empty(), || Ok(()))?;
    assert_eq!(j.ids().len(), 1);
    let installed = j.head(EDITOR).unwrap();
    assert!(j.verify_entry(&installed, "pdf", bytes)?);
    assert!(j.verify_entry(&installed, &key, &ink)?);
    Ok(())
}

#[test]
fn an_offline_page_cannot_overwrite_a_new_page_reusing_its_name() -> io::Result<()> {
    let dir = tempdir()?;
    let mut j = open(dir.path())?;
    let name = format!("{PAGE}/ink");
    let original = ink::empty_page(PAGE).unwrap();
    let replacement = ink::empty_page(OTHER).unwrap();
    let stale = ink::empty_page("00000000-0000-4000-8000-000000000003").unwrap();
    assert_ne!(replacement, stale);
    let first = save(&mut j, &name, &original)?;
    j.attach(EDITOR, Provenance::Editor, Some(&first))?;
    let mut deletion = Batch::default();
    deletion.put(name.clone(), Some(original), None).unwrap();
    j.publish("edit", deletion)?;
    save(&mut j, &name, &replacement)?;
    assert!(j.stale_keys(EDITOR).contains(&name));
    j.capture(
        EDITOR,
        [
            Ok((name.clone(), stale.clone())),
            Ok(("api/elsewhere".into(), b"new".to_vec())),
        ],
        || Ok(()),
    )?;
    let local = j.latest_save("api/elsewhere").unwrap();
    assert_eq!(j.log().changed(&local).unwrap(), ["api/elsewhere"]);
    assert!(j.verify_entry("", &name, &replacement)?);
    assert!(j.verify_entry(&j.head(EDITOR).unwrap(), &name, &stale)?);
    assert!(j.pending_keys().contains(&name));
    j.confirm(&j.inventory())?;
    let d = j.delivery(EDITOR, false)?.unwrap();
    assert!(!d.keys.contains(&name));
    j.stage_delivery(&d)?;
    j.finish_delivery(&d, || Ok(()))?;
    drop(j);
    let mut j = open(dir.path())?;
    assert!(j.unpublished(EDITOR));
    assert!(j.verify_entry(&j.head(EDITOR).unwrap(), &name, &stale)?);
    j.capture(EDITOR, [Ok((name.clone(), replacement))], || Ok(()))?;
    assert!(!j.pending_keys().contains(&name));
    assert_eq!(j.ids().len(), 4);
    Ok(())
}

#[test]
fn conflicting_signed_saves_are_quarantined_and_retire_the_writer() -> io::Result<()> {
    let home = tempdir()?;
    let dir = home.path();
    let mut log = open(dir)?;
    let first = save(&mut log, "api/text", b"first")?;
    log.confirm(&log.inventory())?;
    drop(log);

    // Restore an old backup in place. Even the directory inode is unchanged.
    let journal = dir.join("journal.v3");
    let saves = dir.join("saves.v3");
    let state = fs::read(&journal)?;
    let data = fs::read(&saves)?;
    let mut log = open(dir)?;
    let peer = save(&mut log, "api/text", b"second")?;
    let (other, objects) = log.package(&peer)?;
    drop(log);
    fs::write(journal, state)?;
    fs::write(saves, data)?;
    let mut log = open(dir)?;
    let own = save(&mut log, "api/text", b"another second")?;
    let local = log.save(&own)?;
    assert_eq!((&local.writer, local.seq), (&other.writer, other.seq));
    assert_ne!(local.commitment, other.commitment);

    let evidence = dir.join(format!(".pending-conflict-{}", other.commitment));
    let mut forged = other.clone();
    forged.signature = "0".repeat(128);
    let before = log.progress();
    assert!(log.receive(&forged, &objects).is_err());
    assert_eq!(log.progress(), before);
    assert!(!evidence.exists());
    assert!(log.is_confirmed(&first));
    assert!(log.receive(&other, &objects).is_err());
    assert!(evidence.exists());
    assert!(!log.is_confirmed(&first));
    assert!(!log.contains(&peer));
    assert!(log.matches_entry(&own, "api/text", b"another second"));
    drop(log);

    let mut log = open(dir)?;
    let before = log.progress();
    assert!(log.receive(&other, &objects).is_err());
    assert_eq!(log.progress(), before);
    let next = save(&mut log, "api/independent", b"separate")?;
    let saved = log.save(&next)?;
    assert_ne!(saved.writer, local.writer);
    assert_eq!(saved.seq, 1);
    assert!(log.matches_entry(&own, "api/text", b"another second"));
    Ok(())
}

#[test]
fn observed_files_require_exact_lengths_and_both_guards() -> io::Result<()> {
    use std::cell::Cell;

    let dir = tempdir()?;
    let mut j = open(dir.path())?;
    let initial = save(&mut j, "files", b"inventory")?;
    j.attach(EDITOR, Provenance::Editor, Some(&initial))?;
    let key = format!("{PAGE}/photo.png");
    let input = |bytes: &[u8]| [Ok((key.clone(), bytes.to_vec()))];
    let mut bytes = vec![5; (4 << 20) + 23];
    // A missing file and an empty file are distinct. An exact prefix
    // ending inside a partial last piece is a change in either direction.
    for size in [0, bytes.len(), bytes.len() - 1, bytes.len(), 0] {
        let data = &bytes[..size];
        let n = j.ids().len();
        j.capture(EDITOR, input(data), || Ok(()))?;
        assert_eq!(j.ids().len(), n + 1);
        assert!(j.verify_entry(&j.head(EDITOR).unwrap(), &key, data)?);
        let progress = j.progress();
        for fail in [1, 2] {
            let calls = Cell::new(0);
            let guard = |n| {
                assert_eq!(calls.replace(n), n - 1);
                if n == fail {
                    return Err(io::ErrorKind::Interrupted.into());
                }
                Ok(())
            };
            let result = j.capture_observed(EDITOR, input(data), || guard(1), || guard(2));
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Interrupted);
            assert_eq!(calls.get(), fail);
        }
        j.capture(EDITOR, input(data), || Ok(()))?;
        assert_eq!(j.progress(), progress);
    }
    bytes[0] ^= 1;
    for fail_input in [true, false] {
        let result = j.capture_observed(
            EDITOR,
            input(&bytes),
            || {
                if fail_input {
                    return Err(io::ErrorKind::Interrupted.into());
                }
                Ok(())
            },
            || {
                assert!(!fail_input);
                Err(io::ErrorKind::Interrupted.into())
            },
        );
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Interrupted);
    }
    drop(j);
    let j = open(dir.path())?;
    assert_eq!(j.ids().len(), 6);
    assert!(j.read(&initial, &key)?.is_none());
    assert_eq!(j.read(&j.head(EDITOR).unwrap(), &key)?, Some(vec![]));
    Ok(())
}

#[test]
fn changed_first_byte_still_requires_the_final_authenticated_piece() -> io::Result<()> {
    for (writer, key) in [
        (SCOPE, "pdf".to_owned()),
        (STOCK, format!("{PAGE}/photo.jpg")),
    ] {
        let dir = tempdir()?;
        let mut j = open(dir.path())?;
        let initial = save(&mut j, "files", b"inventory")?;
        if writer == STOCK {
            j.attach(STOCK, Provenance::Stock, Some(&initial))?;
        }
        let mut bytes = vec![6; (4 << 20) + 33];
        let input = |data: &[u8]| [Ok((key.clone(), data.to_vec()))];
        j.capture(writer, input(&bytes), || Ok(()))?;
        let save = j.latest_save(&key).unwrap();
        let pieces = j.log().read_objects(&save, &key).unwrap();
        assert_eq!(pieces.len(), 2);
        let path = dir.path().join(format!("object-{}", pieces[1]));
        let sealed = fs::read(&path)?;
        fs::write(&path, b"corrupted tail")?;
        let progress = j.progress();
        bytes[0] ^= 1;
        assert!(j
            .capture_observed(
                writer,
                input(&bytes),
                || panic!("unverified input"),
                || panic!("unverified commit")
            )
            .is_err());
        bytes[0] ^= 1;
        assert!(j
            .capture(writer, input(&bytes), || panic!("unverified no-op"))
            .is_err());
        assert_eq!(j.progress(), progress);
        fs::write(path, sealed)?;
        drop(j);
        let j = open(dir.path())?;
        assert_eq!(j.ids().len(), 2);
        assert!(j.verify_entry(&j.head(writer).unwrap(), &key, &bytes)?);
    }
    Ok(())
}

#[test]
fn source_comparison_checks_length_bytes_and_io_failures() -> io::Result<()> {
    let dir = tempdir()?;
    let mut j = open(dir.path())?;
    let data = vec![42u8; (64 << 10) + 5];
    let id = save(&mut j, "epub", &data)?;
    assert!(j.verify_source(&id, "epub", data.as_slice())?);
    assert!(!j.verify_source(&id, "epub", &data[..data.len() - 1])?);
    assert!(!j.verify_source(&id, "epub", std::io::repeat(42))?);
    assert!(!j.verify_source(&id, "pdf", data.as_slice())?);
    assert!(!j.verify_source(&id, "epub", std::io::repeat(9))?);
    let mut copy = Vec::new();
    assert!(j.copy_file(&id, "epub", &mut copy)?);
    assert_eq!(copy, data);
    assert_eq!(
        j.copy_file(&id, "epub", &mut [0u8; 10][..])
            .unwrap_err()
            .kind(),
        io::ErrorKind::WriteZero
    );
    Ok(())
}
