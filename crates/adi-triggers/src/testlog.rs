//! What a test's thread logs, for the tests of what the log is told.

use std::fmt::Write as _;
use std::sync::{Arc, Mutex};

use tracing::Dispatch;
use tracing::subscriber::{DefaultGuard, NoSubscriber};

/// Keeps the lines this thread logs, until it is dropped.
pub(crate) struct Captured {
    lines: Arc<Mutex<Vec<String>>>,
    _this_thread: DefaultGuard,
    /// A second dispatcher, which hears nothing. With only one registered, `tracing` settles
    /// whether a line is wanted by asking the thread that reaches it first, so a test on another
    /// thread, with no subscriber, could switch the line off for this one too.
    _second: Dispatch,
}

impl Captured {
    pub(crate) fn start() -> Self {
        let second = Dispatch::new(NoSubscriber::new());
        let lines = Arc::new(Mutex::new(Vec::new()));
        Self {
            _this_thread: tracing::subscriber::set_default(Lines(Arc::clone(&lines))),
            lines,
            _second: second,
        }
    }

    /// Each line's level, message and fields.
    pub(crate) fn lines(&self) -> Vec<String> {
        self.lines.lock().expect("lines").clone()
    }
}

struct Lines(Arc<Mutex<Vec<String>>>);

impl tracing::Subscriber for Lines {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        metadata.is_event()
    }
    fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _span: &tracing::span::Id, _of: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        let mut line = Line(event.metadata().level().to_string());
        event.record(&mut line);
        self.0.lock().expect("lines").push(line.0);
    }
    fn enter(&self, _span: &tracing::span::Id) {}
    fn exit(&self, _span: &tracing::span::Id) {}
}

struct Line(String);

impl tracing::field::Visit for Line {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        let _ = write!(self.0, " {}={value:?}", field.name());
    }
}
