Review focus: security only.

Scope: injection (SQL, shell, template, header), missing or wrong authorization checks, secrets or credentials in code, unsafe deserialization, SSRF, path traversal, insecure defaults introduced by this change.

Out of scope: style, general correctness, theoretical issues with no reachable path in this codebase.

Every finding must use `kind`: `security` and exact `source`: `security`.