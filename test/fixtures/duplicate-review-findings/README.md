# Synthetic duplicate finding fixtures

Source files, finding prose, fingerprints, comment IDs and revision placeholders were newly authored for offline regression coverage. No application source or review transcript was copied or renamed. The source is complete from line 1, with SHA-256 byte digests in cases.json.

Five findings describe three invented parcel-processing defects: queue index drift (two findings), failure masked by pending notes (one finding), and an omitted size collection (two findings). Mocked equivalence judgments reduce five candidates to three, including cache-backed and runner-backed eligibility. The four negative cases retain different causes, remedies, suggestions and objects.

All eligibility, contributors and decisions are synthetic. These fixtures establish immutable payload, complete source, bounded pair preparation and output plumbing contracts; they do not establish historical eligibility, measured model accuracy or live review recall.
