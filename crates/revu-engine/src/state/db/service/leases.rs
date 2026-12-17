use super::super::{
    StateDb,
    transactions::{TransactionError, provider_id, stamp},
};
use super::{LEASE_STALE, earlier};
use rusqlite::params;

impl StateDb {
    pub fn acquire_service_lease(
        &self,
        name: &str,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        Ok(self.conn.execute(
            "INSERT INTO service_leases(name,owner,renewed_at) VALUES (?1,?2,?3)
             ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, renewed_at=excluded.renewed_at
             WHERE service_leases.renewed_at<=?4",
            params![
                provider_id(name, "service lease name")?,
                provider_id(owner, "service lease owner")?,
                at,
                cutoff
            ],
        )? == 1)
    }

    pub fn renew_service_lease(
        &self,
        name: &str,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        Ok(self.conn.execute(
            "UPDATE service_leases SET renewed_at=?3 WHERE name=?1 AND owner=?2 AND renewed_at>?4 AND renewed_at<=?3",
            params![name, owner, at, cutoff],
        )? == 1)
    }

    pub fn owns_service_lease(
        &self,
        name: &str,
        owner: &str,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let at = stamp(Some(at))?;
        let cutoff = earlier(&at, LEASE_STALE)?;
        Ok(self.conn.query_row("SELECT EXISTS(SELECT 1 FROM service_leases WHERE name=?1 AND owner=?2 AND renewed_at>?3 AND renewed_at<=?4)", params![name,owner,cutoff,at],|r|r.get(0))?)
    }

    pub fn release_service_lease(&self, name: &str, owner: &str) -> Result<bool, TransactionError> {
        Ok(self.conn.execute(
            "DELETE FROM service_leases WHERE name=?1 AND owner=?2",
            params![name, owner],
        )? == 1)
    }
}
