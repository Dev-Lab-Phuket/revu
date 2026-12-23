use super::*;

fn page(head: &str, base: &str, nodes: Vec<Value>, info: Value) -> Value {
    json!({"data":{"repository":{"pullRequest":{"headRefOid":head,"baseRefOid":base,"reviewThreads":{"nodes":nodes,"pageInfo":info}}}}})
}
fn thread(id: &str, comment: Value, next: Value) -> Value {
    json!({"id":id,"path":"original.rs","line":10,"startLine":8,"originalLine":5,"originalStartLine":3,"isResolved":true,"diffSide":"RIGHT","comments":{"nodes":[comment],"pageInfo":next}})
}
const DONE: &str = r#"{"hasNextPage":false,"endCursor":null}"#;
fn end() -> Value {
    serde_json::from_str(DONE).unwrap()
}
fn more(cursor: &str) -> Value {
    json!({"hasNextPage":true,"endCursor":cursor})
}
fn scripted() -> Fake {
    Fake::new(
        r#"
n=1; if [ -f count ]; then n=$(( $(/bin/cat count) + 1 )); fi
printf '%s' "$n" > count
/bin/cat > "request-$n"
if [ -f "sleep-$n" ]; then exec /bin/sleep 30; fi
/bin/cat "response-$n""#,
    )
}
fn respond(fake: &Fake, count: usize, value: Value) {
    fs::write(fake.path(&format!("response-{count}")), value.to_string()).unwrap();
}
fn request(fake: &Fake, count: usize) -> Value {
    serde_json::from_str(&fs::read_to_string(fake.path(&format!("request-{count}"))).unwrap())
        .unwrap()
}

#[test]
fn providers_vcs_thread_views_preserve_markers_replies_and_root_anchors() {
    let h = "a".repeat(40);
    let b = "b".repeat(40);
    let fp = "c".repeat(40);
    let root = json!({"id":"root","body":format!("text\n\n<!-- revu:{fp} -->"),"originalCommit":{"oid":b},"path":"original.rs","createdAt":"2026-01-02T03:04:05Z","author":{"__typename":"Bot","login":"revu[bot]"}});
    let reply = json!({"id":"reply","body":"a reply","originalCommit":{"oid":h},"originalLine":888,"path":"wrong.rs","createdAt":"2026-01-02T03:05:05Z"});
    let fake = scripted();
    let mut marked = thread("marked", root.clone(), more("ignored-comment-cursor"));
    marked["comments"]["nodes"]
        .as_array_mut()
        .unwrap()
        .push(reply.clone());
    respond(&fake, 1, page(&h, &b, vec![marked], more("next-thread")));
    respond(
        &fake,
        2,
        page(
            &h,
            &b,
            vec![thread("unmarked", reply.clone(), end())],
            end(),
        ),
    );
    let result: MarkedThreads = run(fake.gh.list_threads(&reference())).unwrap();
    assert_eq!(result.status, "partial");
    assert_eq!(result.notes, ["comment page cap reached"]);
    assert_eq!(result.threads.len(), 1);
    let found = &result.threads[0];
    assert_eq!(found.fingerprint.as_deref(), Some(fp.as_str()));
    assert_eq!(found.line, Some(8));
    assert!(found.resolved);
    assert_eq!(found.comments[1].id, "reply");
    assert_eq!(result.head_sha.as_deref(), Some(h.as_str()));
    assert_eq!(request(&fake, 2)["variables"]["after"], "next-thread");
    assert_eq!(fake.calls().lines().count(), 2);

    // A thread repeated across pages, or a push between them, is not a settled view.
    for (head, id, listed, notes) in [
        (&h, "other", 2, vec![]),
        (&h, "marked", 1, vec!["threads changed while listing"]),
        (&b, "other", 2, vec!["head changed"]),
    ] {
        let fake = scripted();
        let marked = |id| thread(id, root.clone(), end());
        respond(&fake, 1, page(&h, &b, vec![marked("marked")], more("next")));
        let mut next = marked(id);
        if id == "marked" {
            // An overlapping copy must not even be considered for comment caps.
            next["comments"]["pageInfo"] = more("ignored");
        }
        respond(&fake, 2, page(head, &b, vec![next], end()));
        let result = run(fake.gh.list_threads(&reference())).unwrap();
        assert_eq!(
            result.status,
            if notes.is_empty() { "ok" } else { "partial" }
        );
        assert_eq!(result.head_sha.as_deref(), Some(h.as_str()));
        assert_eq!(result.threads.len(), listed);
        assert_eq!(result.notes, notes);
        assert!(
            request(&fake, 1)["query"]
                .as_str()
                .unwrap()
                .contains("headRefOid")
        );
    }

    let fake = scripted();
    respond(
        &fake,
        1,
        page(
            &h,
            &b,
            vec![thread("marked", root, more("comment-cursor"))],
            more("thread-cursor"),
        ),
    );
    respond(
        &fake,
        2,
        page(&h, &b, vec![thread("unmarked", reply, end())], end()),
    );
    respond(&fake, 3, page(&h, &b, vec![], end()));
    let result = run(fake.gh.list_all_threads(&reference(), None)).unwrap();
    assert!(result.complete, "{:?}", result.reasons);
    assert_eq!(
        result
            .threads
            .iter()
            .map(|t| t.id.as_str())
            .collect::<Vec<_>>(),
        ["marked", "unmarked"]
    );
    let t = &result.threads[0];
    assert_eq!(t.original_commit.as_deref(), Some(b.as_str()));
    assert_eq!(t.file.as_deref(), Some("original.rs"));
    assert_eq!(
        (t.line, t.start_line, t.original_line, t.original_start_line),
        (Some(10), Some(8), Some(5), Some(3))
    );
    assert!(t.resolved);
    assert_eq!(
        t.comments.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        ["root"]
    );
    assert_eq!(result.threads[1].fingerprint, None);
    assert!(
        request(&fake, 1)["query"]
            .as_str()
            .unwrap()
            .contains("comments(first: 1)")
    );
    assert_eq!(request(&fake, 2)["variables"]["after"], "thread-cursor");
    assert!(request(&fake, 3)["variables"]["after"].is_null());
    assert_eq!(fake.calls().lines().count(), 3);
}

#[test]
fn providers_vcs_all_threads_incomplete_pages_probe_and_abort() {
    let h = "a".repeat(40);
    let b = "b".repeat(40);
    let other = "d".repeat(40);
    for (mode, reason, expected_requests, retained) in [
        ("missing", "missing cursor", 1, 1),
        ("repeat", "repeated cursor", 2, 1),
        ("fail", "api error", 2, 1),
        ("invalid", "malformed node", 1, 1),
        ("newhead", "head changed", 2, 1),
        ("newbase", "base changed", 2, 1),
        ("badprobe", "malformed response", 2, 1),
        ("failedprobe", "api error", 2, 1),
        ("empty", "", 2, 0),
        ("cap", "page cap reached", 100, 1),
    ] {
        let fake = scripted();
        let node = thread("first", json!({"id":"root","body":"unmarked"}), end());
        let nodes = match mode {
            "empty" => vec![],
            "invalid" => vec![node, Value::Null],
            _ => vec![node],
        };
        let info = match mode {
            "missing" => json!({"hasNextPage":true}),
            "repeat" | "fail" | "cap" => more("first"),
            _ => end(),
        };
        respond(&fake, 1, page(&h, &b, nodes, info));
        match mode {
            "repeat" => respond(&fake, 2, page(&h, &b, vec![], more("first"))),
            "newhead" => respond(&fake, 2, page(&other, &b, vec![], end())),
            "newbase" => respond(&fake, 2, page(&h, &other, vec![], end())),
            "badprobe" => respond(&fake, 2, page("bad", &b, vec![], end())),
            "empty" => respond(&fake, 2, page(&h, &b, vec![], end())),
            "cap" => {
                for n in 2..=100 {
                    respond(&fake, n, page(&h, &b, vec![], more(&n.to_string())));
                }
            }
            _ => (),
        }
        let result = run(fake.gh.list_all_threads(&reference(), None)).unwrap();
        assert_eq!(result.complete, reason.is_empty(), "{mode}");
        if !reason.is_empty() {
            assert_eq!(result.reasons, [reason], "{mode}");
        }
        assert_eq!(result.threads.len(), retained, "{mode}");
        assert_eq!(fake.calls().lines().count(), expected_requests, "{mode}");
    }
    let fake = scripted();
    let cancellation = Cancellation::default();
    cancellation.cancel();
    assert_eq!(
        run(fake.gh.list_all_threads(&reference(), Some(&cancellation)))
            .unwrap()
            .reasons,
        ["aborted"]
    );
    assert!(fake.calls().is_empty());
    respond(&fake, 1, page(&h, &b, vec![], more("next")));
    fs::write(fake.path("sleep-2"), "").unwrap();
    let can = Cancellation::default();
    let pr = reference();
    let (result, ()) = run(async {
        tokio::join!(fake.gh.list_all_threads(&pr, Some(&can)), async {
            for _ in 0..200 {
                if fake.path("request-2").exists() {
                    can.cancel();
                    return;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("second page never requested");
        })
    });
    assert_eq!(result.unwrap().reasons, ["aborted"]);
    assert_eq!(fake.calls().lines().count(), 2);
}
