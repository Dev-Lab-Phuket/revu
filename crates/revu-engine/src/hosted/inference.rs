//! Checkout-free, tool-free bundled review with controller-side metering.

use std::{sync::Arc, time::Duration};

use revu_core::types::Finding;
use tokio_util::sync::CancellationToken;

use super::{
    admission::InferenceConfig,
    contracts::{
        BoxFuture, HostedError, HostedInference, HostedResult, MAX_DIFF_BYTES, MeteredReview,
        WorkerEvidence,
    },
};
use crate::runner::{
    contracts::{RunMeta, RunOptions, Runner, Transport},
    direct::{DirectRunner, HOSTED_COMPLETION_TOKENS, hosted_request_token_bound},
};

mod output;
mod transport;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const REVIEWER: &str = "reviewer";
const VERIFIER: &str = "verifier";
// Candidate count and field byte caps bound additional verifier input, including
// both levels of JSON escaping (see output::verifier_prompt).
const VERIFIER_CANDIDATE_TOKENS: u64 = 160 * 1024;
const BUDGET: HostedError = HostedError("hosted inference exceeds the configured spend bound");
const ACCOUNTING: HostedError = HostedError("hosted inference usage is missing or uncertain");
const FAILED: HostedError = HostedError("hosted inference did not complete");

pub struct DirectHostedInference {
    endpoint: url::Url,
    model: String,
    rates: Rates,
    per_run: u64,
    transport: Arc<dyn Transport>,
}

#[derive(Clone, Copy)]
struct Rates {
    input: u64,
    output: u64,
}

impl Rates {
    fn microusd(self, input: u64, output: u64) -> Option<u64> {
        let input = u128::from(self.input).checked_mul(u128::from(input))?;
        let output = u128::from(self.output).checked_mul(u128::from(output))?;
        u64::try_from(input.checked_add(output)?.div_ceil(1_000_000)).ok()
    }

    fn charge(self, meta: &RunMeta) -> Option<u64> {
        if !meta.usage_complete {
            return None;
        }
        self.microusd(
            meta.usage
                .input
                .checked_add(meta.usage.cache_read)?
                .checked_add(meta.usage.cache_write)?,
            meta.usage.output.checked_add(meta.usage.reasoning)?,
        )
    }
}

impl DirectHostedInference {
    pub fn new(config: &InferenceConfig) -> HostedResult<Self> {
        config.validate()?;
        let endpoint = config.endpoint().clone();
        let model = config.model().to_owned();
        let transport =
            transport::MeteredChat::new(endpoint.clone(), model.clone(), config.read_api_key()?)?;
        Ok(Self {
            endpoint,
            model,
            rates: Rates {
                input: config.input_microusd_per_million_tokens(),
                output: config.output_microusd_per_million_tokens(),
            },
            per_run: config.per_run_microusd(),
            transport: Arc::new(transport),
        })
    }

    fn projection(&self, diff: &str) -> HostedResult<Projection> {
        if diff.is_empty() || diff.len() > MAX_DIFF_BYTES {
            return Err(HostedError(
                "hosted inference requires a bounded nonempty diff",
            ));
        }
        let review_prompt = output::review_prompt(diff);
        let review =
            hosted_request_token_bound(&self.model, REVIEWER, &review_prompt).ok_or(BUDGET)?;
        let verify =
            hosted_request_token_bound(&self.model, VERIFIER, &output::verifier_prompt(diff, &[]))
                .and_then(|bound| bound.checked_add(VERIFIER_CANDIDATE_TOKENS))
                .ok_or(BUDGET)?;
        let reserved = self
            .rates
            .microusd(review, HOSTED_COMPLETION_TOKENS)
            .and_then(|n| n.checked_add(self.rates.microusd(verify, HOSTED_COMPLETION_TOKENS)?))
            .filter(|&amount| amount > 0 && amount <= self.per_run)
            .ok_or(BUDGET)?;
        Ok(Projection {
            review_prompt,
            verify,
            reserved,
        })
    }

    async fn execute(
        &self,
        evidence: &WorkerEvidence,
        cancel: &CancellationToken,
        actual: &mut Option<u64>,
    ) -> HostedResult<Vec<Finding>> {
        if !evidence.run.is_valid() || cancel.is_cancelled() {
            return Err(FAILED);
        }
        // The coordinator compares this evidence against its independent source scope
        // and durably reserves this projection before calling review.
        let projection = self.projection(&evidence.diff)?;
        let mut runner =
            DirectRunner::hosted_chat(self.endpoint.clone(), &self.model, self.transport.clone());
        let text = self
            .turn(
                &mut runner,
                REVIEWER,
                &projection.review_prompt,
                cancel,
                actual,
            )
            .await?;
        if actual.is_some_and(|amount| amount > projection.reserved) {
            return Err(BUDGET);
        }
        let mut findings = output::candidates(&text)?;
        if !findings.is_empty() {
            let prompt = output::verifier_prompt(&evidence.diff, &findings);
            if !hosted_request_token_bound(&self.model, VERIFIER, &prompt)
                .is_some_and(|n| n <= projection.verify)
            {
                return Err(BUDGET);
            }
            let text = self
                .turn(&mut runner, VERIFIER, &prompt, cancel, actual)
                .await?;
            output::verify(&text, &mut findings)?;
        }
        if cancel.is_cancelled() {
            return Err(FAILED);
        }
        if actual.is_some_and(|amount| amount > projection.reserved) {
            return Err(BUDGET);
        }
        Ok(findings)
    }

    async fn turn(
        &self,
        runner: &mut DirectRunner,
        agent: &str,
        prompt: &str,
        cancel: &CancellationToken,
        actual: &mut Option<u64>,
    ) -> HostedResult<String> {
        let run = runner
            .run(RunOptions {
                model: &self.model,
                agent,
                prompt,
                max_turns: Some(1),
                tool_budget: Some(0),
                timeout: REQUEST_TIMEOUT,
                // A tool-free turn is already final. Never retry a possibly charged call.
                finalize_on_limit: false,
                transport_retries: false,
                telemetry: None,
                write_scope: None,
                cache_key: None,
                variant: None,
                cancel,
            })
            .await;
        let meta = match &run {
            Ok(success) => &success.meta,
            Err(failure) => &failure.meta,
        };
        *actual = actual.and_then(|sum| sum.checked_add(self.rates.charge(meta)?));
        if actual.is_none() {
            return Err(ACCOUNTING);
        }
        let success = run.map_err(|_| FAILED)?;
        if success.meta.steps != 1 || success.meta.limit.is_some() {
            return Err(FAILED);
        }
        Ok(success.text)
    }
}

struct Projection {
    review_prompt: String,
    verify: u64,
    reserved: u64,
}

impl HostedInference for DirectHostedInference {
    fn reserve_microusd(&self, diff: &str) -> HostedResult<u64> {
        Ok(self.projection(diff)?.reserved)
    }

    fn review<'a>(
        &'a self,
        evidence: &'a WorkerEvidence,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, MeteredReview> {
        Box::pin(async move {
            let mut actual_microusd = Some(0);
            let result = self.execute(evidence, &cancel, &mut actual_microusd).await;
            MeteredReview {
                result,
                actual_microusd,
            }
        })
    }
}

#[cfg(test)]
mod tests;
