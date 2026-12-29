//! An R3 live frame carries a turn and epoch but no Gateway view. Keep just
//! the active baseline identity on the authenticated link, never its content.
use super::{Binding, Exchange, Lease, Mutex, R, Value, decimal, s};
use std::collections::VecDeque;

const MAX_CUTS: usize = 64;

#[derive(Default)]
pub(in crate::transport) struct LiveCuts(Mutex<VecDeque<Cut>>);

struct Cut {
    generation: std::sync::Weak<()>,
    session: String,
    binding: String,
    view: String,
    details: bool,
    epoch: String,
    turn: String,
    attempt: String,
    after: u64,
}

impl Cut {
    fn same_view(&self, b: &Binding, lease: &Lease, details: bool) -> bool {
        self.binding == b.binding
            && self.session == b.session
            && self.view == b.view
            && self.generation.ptr_eq(&lease.generation())
            && self.details == details
    }

    fn matches(&self, x: &Exchange, b: &Binding, lease: &Lease, details: bool) -> bool {
        self.same_view(b, lease, details)
            && x.body["epoch"] == self.epoch
            && decimal(&x.body["after"]) == Some(self.after)
    }
}

impl LiveCuts {
    pub(super) fn check(&self, x: &Exchange, b: &Binding, lease: &Lease, details: bool) -> R<()> {
        self.0
            .lock()
            .map_err(|_| "gateway_unavailable")?
            .iter()
            .any(|c| c.matches(x, b, lease, details))
            .then_some(())
            .ok_or("stale_cursor")
    }

    pub(super) fn accept(
        &self,
        x: &Exchange,
        b: &Binding,
        lease: &Lease,
        details: bool,
        result: &Value,
    ) -> R<()> {
        let mut cuts = self.0.lock().map_err(|_| "gateway_unavailable")?;
        if x.op == "live.baseline" {
            let after = decimal(&result["after"]).ok_or("adaptation_incomplete")?;
            if let Some(previous) = cuts
                .iter()
                .find(|c| c.same_view(b, lease, details) && result["epoch"] == c.epoch)
            {
                if result["turn_id"] != previous.turn || result["attempt_id"] != previous.attempt {
                    return Err("adaptation_incomplete");
                }
                if after < previous.after {
                    return Err("stale_cursor");
                }
            }
            cuts.retain(|c| c.binding != b.binding);
            if result["active"] == true {
                // Eviction is safe: a later pull must establish a fresh baseline.
                if cuts.len() == MAX_CUTS {
                    cuts.pop_front();
                }
                cuts.push_back(Cut {
                    generation: lease.generation(),
                    session: b.session.clone(),
                    binding: b.binding.clone(),
                    view: b.view.clone(),
                    details,
                    epoch: s(result, "epoch"),
                    turn: s(result, "turn_id"),
                    attempt: s(result, "attempt_id"),
                    after,
                });
            }
            return Ok(());
        }
        // A concurrent baseline or completed pull may have replaced the cut
        // while the connector was waiting. Do not advance its replacement.
        let i = cuts
            .iter()
            .position(|c| c.matches(x, b, lease, details))
            .ok_or("stale_cursor")?;
        if result["rebaseline_required"] == true {
            cuts.remove(i);
        } else {
            let cut = &mut cuts[i];
            let frames = result["frames"].as_array().ok_or("adaptation_incomplete")?;
            if frames
                .iter()
                .any(|frame| frame["turn_id"] != cut.turn || frame["attempt_id"] != cut.attempt)
            {
                return Err("adaptation_incomplete");
            }
            cut.after = decimal(&result["next"]).ok_or("adaptation_incomplete")?;
        }
        Ok(())
    }
}
