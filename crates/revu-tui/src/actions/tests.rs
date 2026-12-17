use super::*;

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
