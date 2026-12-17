use super::*;
use std::{cell::RefCell, rc::Rc};

#[test]
fn tui_actions_dismissed_ask_cannot_claim_a_later_view_and_quit_drains_once() {
    let signals = Rc::new(RefCell::new(Vec::new()));
    let make = |label| {
        let signals = Rc::clone(&signals);
        move || signals.borrow_mut().push(label)
    };
    let mut actions = Actions::default();
    let stale = actions.start(Kind::Ask, make("dismissed ask")).unwrap();
    actions.dismiss(stale);
    assert_eq!(*signals.borrow(), ["dismissed ask"]);
    let rerun = actions.start(Kind::Rerun, make("rerun cancelled")).unwrap();
    assert!(
        actions
            .start(Kind::Rerun, make("duplicate rerun"))
            .is_none()
    );
    let write = actions.start(Kind::Write, make("write cancelled")).unwrap();
    let settled = actions.finish(
        stale,
        &Receipt::Committed {
            value: "late",
            refresh: None,
        },
    );
    assert_eq!(
        settled,
        Settlement {
            display: false,
            refresh: false
        }
    );
    assert!(actions.quit());
    assert!(!actions.quit());
    assert_eq!(*signals.borrow(), ["dismissed ask", "rerun cancelled"]);
    assert!(!actions.close_ready());
    actions.finish(rerun, &Receipt::<()>::Aborted("cancelled".into()));
    actions.finish(write, &Receipt::<()>::Pending);
    assert!(!actions.close_ready());
    actions.finish(
        write,
        &Receipt::Committed {
            value: (),
            refresh: Some(Refresh::Learnings("owner/repo".into())),
        },
    );
    assert!(actions.close_ready());
}

#[test]
fn tui_actions_unicode_question_limit_and_empty_form() {
    let mut question = Question::default();
    question.push(' ');
    assert_eq!(question.submit(), Err("question required"));
    question.backspace();
    for _ in 0..MAX_QUESTION {
        assert!(question.push('🦀'));
    }
    assert!(!question.push('x'));
    question.backspace();
    assert_eq!(question.text().chars().count(), MAX_QUESTION - 1);
    assert!(question.push('x'));
    assert!(question.submit().unwrap().ends_with('x'));
}
