use super::*;
use crate::store::{
    ensure_session, insert_entry, install_snapshot_head, install_snapshot_tail, limit,
    matches_entry, progress, project, refresh_busy, sqlite_cursor, update_progress,
    validate_metadata, validate_payload, validate_session_id,
};
use rovewire_protocol::session::{validate_increment, validate_snapshot_page};
use rusqlite::{TransactionBehavior, params};

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum SourceError {
    #[error("reconnect required")]
    Offline,
    #[error("the source requires snapshot recovery")]
    SnapshotRequired,
    #[error("{0}")]
    Failed(String),
}

/// Authenticated read-side operations for one executor/requester relationship.
pub trait SyncSource {
    fn events_after(
        &mut self,
        session_id: &str,
        saved_cursor: u64,
        max: usize,
    ) -> std::result::Result<EventBatch, SourceError>;

    fn ack_cursor(&mut self, session_id: &str, cursor: u64)
    -> std::result::Result<(), SourceError>;

    /// One bounded, resumable snapshot page. Resume with
    /// `after_cursor = snapshot_page.next_cursor` while `has_more` is true.
    fn snapshot_page(
        &mut self,
        session_id: &str,
        after_cursor: u64,
        max: usize,
    ) -> std::result::Result<SnapshotPage, SourceError>;

    fn get_detail(
        &mut self,
        session_id: &str,
        detail_ref: &str,
    ) -> std::result::Result<DetailPayload, SourceError>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PullReport {
    pub confirmed_cursor: u64,
    pub latest_cursor: u64,
    pub inserted: usize,
    pub duplicates: usize,
}

impl PullReport {
    pub fn has_more(self) -> bool {
        self.confirmed_cursor < self.latest_cursor
    }
}

pub(super) struct Flight<'a> {
    active: &'a Mutex<HashSet<String>>,
    session_id: &'a str,
}

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        self.active
            .lock()
            .expect("session gate poisoned")
            .remove(self.session_id);
    }
}

impl Replica {
    pub(super) fn start_flight<'a>(&'a self, session_id: &'a str) -> Result<Flight<'a>> {
        validate_session_id(session_id)?;
        let mut active = self.active.lock().expect("session gate poisoned");
        if active.len() >= MAX_IN_FLIGHT_SESSIONS || !active.insert(session_id.to_owned()) {
            return Err(ReplicaError::Busy);
        }
        Ok(Flight {
            active: &self.active,
            session_id,
        })
    }

    /// Read the saved cursor, fetch at most one batch, commit it, then acknowledge.
    pub fn pull(
        &self,
        source: &mut dyn SyncSource,
        session_id: &str,
        max: usize,
    ) -> Result<PullReport> {
        let _flight = self.start_flight(session_id)?;
        self.pull_in_flight(source, session_id, limit(max))
    }

    /// Explicit repair/bootstrap. The retained prefix is installed page by page
    /// and the first suffix is pulled once the watermark is reached.
    pub fn recover_snapshot(
        &self,
        source: &mut dyn SyncSource,
        session_id: &str,
        max: usize,
    ) -> Result<PullReport> {
        let _flight = self.start_flight(session_id)?;
        self.bootstrap(source, session_id)?;
        self.pull_in_flight(source, session_id, limit(max))
    }

    /// Install every snapshot page in order. Each page is validated before it
    /// reaches the store and each install is one serialized transaction, so an
    /// interrupted bootstrap leaves a contiguous prefix whose cursor is the
    /// last installed entry — never a hole and never a partial page.
    fn bootstrap(&self, source: &mut dyn SyncSource, session_id: &str) -> Result<()> {
        let confirmed = self.confirmed_cursor(session_id)?;
        let mut after_cursor = 0;
        let mut watermark: Option<u64> = None;
        let mut tasks: Option<Vec<TaskView>> = None;
        loop {
            let page = source.snapshot_page(session_id, after_cursor, SNAPSHOT_PAGE_ENTRIES)?;
            validate_page(session_id, &page, after_cursor, tasks.as_deref())?;
            match watermark {
                None => {
                    if page.snapshot_cursor < confirmed {
                        return Err(ReplicaError::Invalid(
                            "snapshot would regress the confirmed cursor",
                        ));
                    }
                }
                Some(previous) if page.snapshot_cursor < previous => {
                    return Err(ReplicaError::Invalid(
                        "snapshot watermark regressed between pages",
                    ));
                }
                Some(_) => {}
            }
            watermark = Some(page.snapshot_cursor);
            tasks.get_or_insert_with(|| page.tasks.clone());
            {
                let mut conn = self.db()?;
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if after_cursor == 0 {
                    install_snapshot_head(&tx, &page)?;
                } else {
                    install_snapshot_tail(&tx, &page)?;
                }
                tx.commit()?;
            }
            after_cursor = page.next_cursor;
            if !page.has_more {
                return Ok(());
            }
        }
    }

    fn pull_in_flight(
        &self,
        source: &mut dyn SyncSource,
        session_id: &str,
        max: usize,
    ) -> Result<PullReport> {
        let (saved, pending) = progress(&*self.db()?, session_id)?;
        if pending {
            self.acknowledge(source, session_id, saved)?;
        }
        let batch = source.events_after(session_id, saved, max)?;
        validate_batch(session_id, saved, max, &batch)?;
        let report = self.apply_batch(session_id, saved, &batch)?;
        if !batch.entries.is_empty() {
            self.acknowledge(source, session_id, report.confirmed_cursor)?;
        }
        Ok(report)
    }

    fn acknowledge(
        &self,
        source: &mut dyn SyncSource,
        session_id: &str,
        cursor: u64,
    ) -> Result<()> {
        source.ack_cursor(session_id, cursor)?;
        self.db()?.execute(
            "UPDATE sessions SET ack_pending = 0 WHERE session_id = ? AND cursor = ?",
            params![session_id, sqlite_cursor(cursor)?],
        )?;
        Ok(())
    }

    fn apply_batch(&self, session_id: &str, saved: u64, batch: &EventBatch) -> Result<PullReport> {
        let mut conn = self.db()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let report = write_batch(&tx, session_id, saved, batch)?;
        tx.commit()?;
        Ok(report)
    }
}

fn write_batch(
    tx: &rusqlite::Transaction<'_>,
    session_id: &str,
    saved: u64,
    batch: &EventBatch,
) -> Result<PullReport> {
    let (current, _) = progress(tx, session_id)?;
    if current != saved {
        return Err(ReplicaError::Busy);
    }
    ensure_session(tx, session_id)?;
    let mut report = PullReport {
        confirmed_cursor: current,
        latest_cursor: batch.latest_cursor,
        inserted: 0,
        duplicates: 0,
    };
    for entry in &batch.entries {
        if entry.session_cursor <= current {
            if !matches_entry(tx, entry)? {
                return Err(ReplicaError::Invalid(
                    "redelivery conflicts with saved history",
                ));
            }
            report.duplicates += 1;
            continue;
        }
        insert_entry(tx, entry)?;
        project(tx, entry)?;
        report.inserted += 1;
        report.confirmed_cursor = entry.session_cursor;
    }
    if report.inserted != 0 {
        refresh_busy(tx, session_id)?;
    }
    if !batch.entries.is_empty() {
        update_progress(tx, session_id, report.confirmed_cursor)?;
    }
    Ok(report)
}

fn validate_entries(session_id: &str, after: u64, entries: &[SessionLogEntry]) -> Result<()> {
    validate_increment(entries, session_id, after).map_err(|_| {
        ReplicaError::Invalid("invalid event schema, session, ordering or host envelope")
    })?;
    for entry in entries {
        sqlite_cursor(entry.session_cursor)?;
        validate_payload(entry)?;
    }
    Ok(())
}

fn validate_batch(session_id: &str, saved: u64, max: usize, batch: &EventBatch) -> Result<()> {
    sqlite_cursor(batch.latest_cursor)?;
    if batch.entries.len() > max {
        return Err(ReplicaError::Invalid("event batch exceeds requested limit"));
    }
    if let Some(first) = batch.entries.first() {
        if first.session_cursor == 0 || first.session_cursor > saved + 1 {
            return Err(ReplicaError::Invalid("event batch starts after a gap"));
        }
        validate_entries(session_id, first.session_cursor - 1, &batch.entries)?;
    }
    let last = batch
        .entries
        .last()
        .map_or(saved, |entry| entry.session_cursor);
    if batch.latest_cursor < saved.max(last)
        || (batch.entries.is_empty() && batch.latest_cursor != saved)
    {
        return Err(ReplicaError::Invalid(
            "event batch watermark is inconsistent",
        ));
    }
    Ok(())
}

/// Validate one snapshot page against the frozen paging contract before it is
/// installed: cursors `(after_cursor, next_cursor]`, the watermark they came
/// from, the page bound and the repeated Task/Attempt history.
fn validate_page(
    session_id: &str,
    page: &SnapshotPage,
    after_cursor: u64,
    previous: Option<&[TaskView]>,
) -> Result<()> {
    validate_metadata(session_id, &page.session)?;
    validate_snapshot_page(
        &page.log,
        session_id,
        after_cursor,
        page.next_cursor,
        page.snapshot_cursor,
        page.has_more,
    )
    .map_err(|_| {
        ReplicaError::Invalid("invalid snapshot page ordering, watermark or continuation")
    })?;
    if page.log.len() > SNAPSHOT_PAGE_ENTRIES {
        return Err(ReplicaError::Invalid(
            "snapshot page exceeds the requested limit",
        ));
    }
    if page.has_more && page.next_cursor == after_cursor {
        return Err(ReplicaError::Invalid("snapshot page made no progress"));
    }
    validate_entries(session_id, after_cursor, &page.log)?;
    let mut tasks = HashSet::new();
    let mut attempts = HashSet::new();
    for task in &page.tasks {
        if task.task_id.is_empty() || !tasks.insert(&task.task_id) {
            return Err(ReplicaError::Invalid(
                "invalid or duplicate snapshot task ID",
            ));
        }
        for attempt in &task.attempts {
            if attempt.attempt_id.is_empty() || !attempts.insert(&attempt.attempt_id) {
                return Err(ReplicaError::Invalid(
                    "invalid or duplicate snapshot attempt ID",
                ));
            }
        }
    }
    // Task/Attempt history is repeated on every page: it must not change
    // while the retained prefix is being assembled.
    if previous.is_some_and(|previous| previous != page.tasks.as_slice()) {
        return Err(ReplicaError::Invalid(
            "snapshot task history changed between pages",
        ));
    }
    Ok(())
}

#[cfg(test)]
#[path = "sync_tests.rs"]
mod tests;
