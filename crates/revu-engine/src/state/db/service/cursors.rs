use super::super::{
    StateDb,
    transactions::{TransactionError, pr_number, repo, stamp},
};
use rusqlite::params;

pub struct CommandCursor<'a> {
    pub since: &'a str,
    pub since_id: &'a str,
}

fn decimal(id: &str) -> Result<&str, TransactionError> {
    if id.is_empty() || id.len() > 255 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(TransactionError::Invalid(
            "invalid command cursor ID".into(),
        ));
    }
    Ok(id)
}

impl StateDb {
    pub fn initialize_command_cutoff(
        &self,
        repository: &str,
        pr: i64,
        cursor: CommandCursor<'_>,
        after_id: &str,
        at: &str,
    ) -> Result<(), TransactionError> {
        self.conn.execute(
            "INSERT INTO prs(repo,number,updated_at,commands_since,commands_since_id,commands_after_id)
             VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(repo,number) DO UPDATE SET
             updated_at=excluded.updated_at, commands_since=COALESCE(prs.commands_since,excluded.commands_since),
             commands_since_id=COALESCE(prs.commands_since_id,excluded.commands_since_id),
             commands_after_id=COALESCE(prs.commands_after_id,excluded.commands_after_id)",
            params![repo(repository)?, pr_number(pr)?, stamp(Some(at))?, stamp(Some(cursor.since))?, decimal(cursor.since_id)?, decimal(after_id)?],
        )?;
        Ok(())
    }

    pub fn advance_command_cursor(
        &self,
        repository: &str,
        pr: i64,
        cursor: CommandCursor<'_>,
        expected: Option<CommandCursor<'_>>,
        at: &str,
    ) -> Result<bool, TransactionError> {
        let (expected_since, expected_id) = match expected {
            Some(expected) => (
                Some(stamp(Some(expected.since))?),
                Some(decimal(expected.since_id)?),
            ),
            None => (None, None),
        };
        Ok(self.conn.execute(
            "UPDATE prs SET commands_since=?3, commands_since_id=?4, updated_at=?5 WHERE repo=?1 AND number=?2
             AND (?6 IS NULL OR (commands_since=?6 AND commands_since_id=?7))
             AND (commands_since IS NULL OR commands_since<?3 OR (commands_since=?3 AND
                  (commands_since_id IS NULL OR length(commands_since_id)<length(?4) OR
                  (length(commands_since_id)=length(?4) AND commands_since_id<?4))))",
            params![repo(repository)?, pr_number(pr)?, stamp(Some(cursor.since))?, decimal(cursor.since_id)?, stamp(Some(at))?, expected_since, expected_id],
        )? == 1)
    }
}
