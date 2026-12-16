//! Read-only Actions downloads. Bound both the transfer and the extraction.

use std::{
    collections::BTreeMap,
    fs::OpenOptions,
    io::{self, Cursor, Read, Write},
    path::Path,
};

use revu_core::provenance::is_safe_repo_relative_path;
use zip::ZipArchive;

use super::{
    ARTIFACT_COUNT_LIMIT, ARTIFACT_ENTRY_LIMIT, ARTIFACT_FILE_LIMIT, ARTIFACT_TOTAL_LIMIT,
    ArtifactStatus, Gh, GhError, MAX_ACTIONS_LIST_BYTES, Request, slurp,
};

const MAX_ARCHIVE_BYTES: usize = 8_000_000;

impl Gh {
    pub(super) async fn download_run_artifact(
        &self,
        repo: &str,
        run: &str,
        name: &str,
        destination: &Path,
    ) -> Result<ArtifactStatus, GhError> {
        let endpoint = format!("repos/{repo}/actions/runs/{run}/artifacts");
        let args = [
            "api",
            &endpoint,
            "--method",
            "GET",
            "-f",
            &format!("name={name}"),
            "-f",
            "per_page=100",
            "--paginate",
            "--slurp",
        ];
        let mut request = Request::new(&args, Some(repo));
        request.output_limit = Some(MAX_ACTIONS_LIST_BYTES);
        let raw = self.exec(request).await?;
        let mut seen = 0;
        let mut total = 0;
        for page in slurp(&raw)? {
            total = total.max(
                page["total_count"]
                    .as_u64()
                    .ok_or(GhError::Malformed("artifact count"))?,
            );
            let artifacts = page["artifacts"]
                .as_array()
                .ok_or(GhError::Malformed("artifacts"))?;
            seen += artifacts.len() as u64;
            for row in artifacts {
                if row["name"].as_str() != Some(name) || row["expired"].as_bool() != Some(false) {
                    continue;
                }
                let id = super::rest_id(&row["id"])?;
                // Derive the URL from validated repository and artifact IDs. Do
                // not pass a response-controlled URL to the authenticated CLI.
                let endpoint = format!("repos/{repo}/actions/artifacts/{id}/zip");
                let args = ["api", &endpoint];
                let mut request = Request::new(&args, Some(repo));
                request.output_limit = Some(MAX_ARCHIVE_BYTES);
                let bytes = match self.exec_bytes(request).await {
                    Ok(bytes) => bytes,
                    Err(error @ GhError::OutputLimit) => return Err(error),
                    Err(_) => return Ok(ArtifactStatus::Pending),
                };
                extract(&bytes, destination)?;
                return Ok(ArtifactStatus::Ok);
            }
        }
        Ok(if seen >= total {
            ArtifactStatus::Missing
        } else {
            ArtifactStatus::Pending
        })
    }
}

fn extract(bytes: &[u8], destination: &Path) -> Result<(), GhError> {
    let invalid = |_| GhError::Malformed("artifact ZIP");
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(invalid)?;
    if archive.len() > ARTIFACT_ENTRY_LIMIT {
        return Err(GhError::OutputLimit);
    }
    let mut reports = BTreeMap::new();
    for index in 0..archive.len() {
        let file = archive.by_index_raw(index).map_err(invalid)?;
        if file.is_dir() || file.is_symlink() {
            continue;
        }
        let name = file.name().map_err(invalid)?;
        if file.enclosed_name().is_none()
            || !is_safe_repo_relative_path(&name)
            || name.split('/').any(|part| part.is_empty() || part == ".")
        {
            return Err(GhError::Malformed("artifact path"));
        }
        let key = name.encode_utf16().collect::<Vec<_>>();
        if reports.insert(key, index).is_some() {
            return Err(GhError::Malformed("duplicate artifact path"));
        }
    }
    // Use flat, ordered names in the private destination: archive paths never
    // become filesystem paths. The parser only needs each report's contents.
    let mut total = 0_u64;
    for (order, index) in reports.into_values().take(ARTIFACT_COUNT_LIMIT).enumerate() {
        let mut file = archive.by_index(index).map_err(invalid)?;
        let path = destination.join(format!("{order:02}.report"));
        let mut out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|_| GhError::Failed("artifact staging failed"))?;
        let size = file.size();
        let cap = ARTIFACT_FILE_LIMIT.min(ARTIFACT_TOTAL_LIMIT.saturating_sub(total));
        if size > cap {
            // The existing parser accounts for omitted oversized reports via
            // metadata; no decompression or actual disk allocation is needed.
            out.set_len(size.min(ARTIFACT_TOTAL_LIMIT + 1))
                .map_err(|_| GhError::Failed("artifact staging failed"))?;
            total = total.saturating_add(size);
            continue;
        }
        let n = io::copy(&mut (&mut file).take(cap + 1), &mut out)
            .map_err(|_| GhError::Malformed("artifact report"))?;
        if n != size || n > cap {
            return Err(GhError::Malformed("artifact report size"));
        }
        out.flush()
            .map_err(|_| GhError::Failed("artifact staging failed"))?;
        total += n;
    }
    Ok(())
}
