//! Custom agent assignment is scoped to the eligible files of each chunk.

use crate::{
    input::chunk::ReviewChunk,
    rules::custom_agents::{ResolvedCustomAgent, matches_custom_agent},
};

pub struct CustomAgentTask<'a> {
    pub chunk: &'a ReviewChunk,
    pub chunk_index: usize,
    pub agent: &'a ResolvedCustomAgent,
    pub sample: usize,
}

pub fn plan_custom_agent_tasks<'a>(
    chunks: &'a [ReviewChunk],
    agents: &'a [ResolvedCustomAgent],
) -> Vec<CustomAgentTask<'a>> {
    chunks
        .iter()
        .enumerate()
        .flat_map(|(chunk_index, chunk)| {
            agents
                .iter()
                .filter(move |agent| {
                    !chunk.input.hunks.is_empty()
                        && matches_custom_agent(agent, &chunk.input.changed_files)
                })
                .map(move |agent| CustomAgentTask {
                    chunk,
                    chunk_index,
                    agent,
                    sample: 0,
                })
        })
        .collect()
}
