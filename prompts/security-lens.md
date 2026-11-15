Security lens: authn/authz on new entry points; injection into shell, SQL, HTML, or paths; secrets in code/logs; SSRF and unvalidated URLs; unsafe deserialization; weak crypto; and non-constant-time secret comparison.

The lenses wrapper has eight lines. Before `<!-- /lenses -->`, add exactly `security: checked, none` or `security: checked, <finding ids>`.

Report security findings with exact `kind`: `security` and exact `source`: `correctness`.