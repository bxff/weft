//! Bind the installed service to one approved stock library and pairing.

use std::{
    env, io,
    os::{
        linux::net::SocketAddrExt,
        unix::{
            ffi::OsStrExt,
            net::{SocketAddr, UnixDatagram},
        },
    },
    path::{Path, PathBuf},
};

use serde::Deserialize;

use super::{
    cloud_link::{read_private_file, CloudLink},
    editor_startup, BrokerOptions, StockMigration,
};
use crate::{cloud::CloudConfig, native_capture::LIVE_ROOT, recovery::is_digest};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Profile {
    relay_config: PathBuf,
    relay_config_sha256: String,
    stock_library: PathBuf,
    base_migration: PathBuf,
    base_sha256: String,
    observed_migration: PathBuf,
    observed_sha256: String,
    stock_approval: PathBuf,
    stock_approval_sha256: String,
}

impl Profile {
    pub(crate) fn read(path: &Path) -> io::Result<Self> {
        let profile: Self = serde_json::from_slice(&read_private_file(path)?)?;
        let paths = [
            &profile.relay_config,
            &profile.stock_library,
            &profile.base_migration,
            &profile.observed_migration,
            &profile.stock_approval,
        ];
        if paths.iter().any(|path| !path.is_absolute())
            || !is_digest(&profile.relay_config_sha256)
            || !is_digest(&profile.base_sha256)
            || !is_digest(&profile.observed_sha256)
            || !is_digest(&profile.stock_approval_sha256)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid paired service profile",
            ));
        }
        profile.check_approval()?;
        Ok(profile)
    }

    fn check_approval(&self) -> io::Result<CloudLink> {
        let pairing = read_private_file(&self.relay_config)?;
        if crate::store::sha256_hex(&pairing) != self.relay_config_sha256 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "paired relay configuration has changed",
            ));
        }
        let config: CloudConfig = serde_json::from_slice(&pairing)?;
        crate::stock_intake::relay_url(&config).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid paired relay configuration",
            )
        })?;
        let approval = CloudLink::open(
            &self.stock_approval,
            &self.observed_sha256,
            &self.relay_config,
            &pairing,
        )?;
        if approval.approved_file_sha256() != self.stock_approval_sha256 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "stock cloud approval has changed",
            ));
        }
        Ok(approval)
    }

    fn migration(&self) -> StockMigration {
        StockMigration {
            base: self.base_migration.clone(),
            base_sha256: self.base_sha256.clone(),
            observed: self.observed_migration.clone(),
            observed_sha256: self.observed_sha256.clone(),
        }
    }

    pub(crate) fn check_installation(&self) -> io::Result<()> {
        if crate::dbus::Profile::detect(Path::new("/usr/bin/rm-sync"))?
            != crate::dbus::Profile::Current
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "unsupported stock sync interface",
            ));
        }
        self.check_approval()?
            .verify_stock_binary(Path::new("/usr/bin/rm-sync"))?;
        super::StockLibrary::open(&self.stock_library, Path::new(LIVE_ROOT))?;
        super::retained_document_ids(&self.migration())?;
        Ok(())
    }

    pub(crate) async fn start(self) -> super::ObserveResult {
        if !crate::stock_service_excluded() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "stock sync must be masked and inactive",
            )
            .into());
        }
        let stock = Path::new("/usr/bin/rm-sync");
        self.check_approval()?.verify_stock_binary(stock)?;
        let _editor_writer = editor_startup::writer_lease()?;
        let options = BrokerOptions {
            publish_pages: true,
            working_copy: Some(&self.stock_library),
            migration: Some(self.migration()),
            recover_to_relay: true,
            create_in_editor: true,
            create_in_stock: true,
            stage_editor_pages: false,
            publish_live_editor: true,
            publish_stock_ink: true,
            cloud_approval: Some(&self.stock_approval),
            ready: Some(Ready::open(
                self.relay_config_sha256,
                self.stock_approval_sha256,
            )?),
        };
        super::observe(stock, Path::new(LIVE_ROOT), &self.relay_config, options).await
    }
}

pub(crate) struct Ready {
    socket: UnixDatagram,
    pairing_sha256: String,
    approval_sha256: String,
}

impl Ready {
    fn open(pairing_sha256: String, approval_sha256: String) -> io::Result<Self> {
        let Some(path) = env::var_os("NOTIFY_SOCKET") else {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "paired profile needs a supervised service",
            ));
        };
        let address = if let Some(name) = path.as_bytes().strip_prefix(b"@") {
            SocketAddr::from_abstract_name(name)?
        } else {
            SocketAddr::from_pathname(Path::new(&path))?
        };
        let socket = UnixDatagram::unbound()?;
        socket.connect_addr(&address)?;
        Ok(Self {
            socket,
            pairing_sha256,
            approval_sha256,
        })
    }

    pub(super) fn confirms_pairing(&self, bytes: &[u8]) -> bool {
        crate::store::sha256_hex(bytes) == self.pairing_sha256
    }

    pub(super) fn confirms_approval(&self, approval: &CloudLink) -> bool {
        approval.approved_file_sha256() == self.approval_sha256
    }

    pub(super) fn notify(self) -> io::Result<()> {
        self.socket
            .send(b"READY=1\nSTATUS=Paired sync is running")?;
        Ok(())
    }
}
