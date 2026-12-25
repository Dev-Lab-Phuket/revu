use std::{
    future::{Future, poll_fn},
    task::Poll,
};

use super::{CheckOutput, progress::Progress};

pub(super) const MAX_CHECKS: usize = 8;

pub(super) async fn run<T, F: Future<Output = CheckOutput>>(
    output: &mut CheckOutput,
    items: impl ExactSizeIterator<Item = T>,
    progress: &Progress,
    label: &'static str,
    check: impl Fn(T) -> F,
) {
    let total = items.len();
    progress.set(label, Some((0, total)));
    let mut jobs = items
        .enumerate()
        .map(|(index, item)| (index, Box::pin(check(item))));
    let mut active: Vec<_> = jobs.by_ref().take(MAX_CHECKS).collect();
    let mut results = Vec::with_capacity(total);
    // Poll borrowed checks in place: a free slot can take the next job even if
    // an earlier job is slow. Report in input order, not completion order.
    while !active.is_empty() {
        let (slot, index, result) = poll_fn(|cx| {
            for (slot, (index, future)) in active.iter_mut().enumerate() {
                if let Poll::Ready(result) = future.as_mut().poll(cx) {
                    return Poll::Ready((slot, *index, result));
                }
            }
            Poll::Pending
        })
        .await;
        drop(active.swap_remove(slot));
        active.extend(jobs.next());
        results.push((index, result));
        progress.set(label, Some((results.len(), total)));
    }
    results.sort_unstable_by_key(|(index, _)| *index);
    for (_, result) in results {
        output.append(result.outcome);
    }
}
