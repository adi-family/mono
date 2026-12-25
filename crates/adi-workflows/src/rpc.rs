//! The wire protocol between the Rust host and one attempt's `bun` process — line-delimited
//! JSON, one request per `ctx` checkpoint, read off the child's stdout; one reply per request,
//! written to its stdin. See `@adi/workflows`' own `createCtx` doc for the TS side of this same
//! contract, and [`crate::attempt`] for who drives it.
//!
//! The harness is not alone on that stdout: see [`HarnessLines`].
//!
//! `JSON.stringify` leaves out a key whose value is `undefined`, a function or a symbol, and a
//! request that does not parse here fails the run. So everything a workflow may leave out has a
//! default, and so has the `value` of a step: one that only acts returns nothing. The fields
//! without a default are those a request means nothing without.

use serde::Deserialize;
use serde_json::Value;

/// How every request begins. `JSON.stringify` keeps the order in which an object got its keys, and
/// `type` is the first one the harness gives it.
const OPENING: &str = r#"{"type":""#;

/// One line read off an attempt's stdout — either a checkpoint asking for a reply, or one of the
/// three terminal facts that end the attempt with no reply expected.
#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
pub enum Request {
    #[serde(rename = "step")]
    Step { key: String },
    #[serde(rename = "step_save")]
    StepSave {
        key: String,
        #[serde(default)]
        value: Value,
    },
    #[serde(rename = "task")]
    Task {
        key: String,
        title: String,
        #[serde(default)]
        agent: Option<String>,
        #[serde(default)]
        person: Option<String>,
        #[serde(default)]
        instructions: Option<String>,
        #[serde(default)]
        input: Option<Value>,
        #[serde(default, rename = "outputSchema")]
        output_schema: Option<Value>,
        #[serde(default, rename = "timeoutMs")]
        timeout_ms: Option<u64>,
        #[serde(default)]
        project: Option<String>,
        #[serde(default)]
        cwd: Option<String>,
    },
    #[serde(rename = "run")]
    Run {
        key: String,
        workflow: String,
        #[serde(default)]
        input: Option<Value>,
    },
    #[serde(rename = "waitFor")]
    WaitFor {
        key: String,
        event: String,
        #[serde(default, rename = "where")]
        where_clause: Option<serde_json::Map<String, Value>>,
        #[serde(default, rename = "timeoutMs")]
        timeout_ms: Option<u64>,
    },
    #[serde(rename = "sleep")]
    Sleep { key: String, until: i64 },
    #[serde(rename = "ask")]
    Ask {
        key: String,
        person: String,
        text: String,
    },
    /// Terminal: the workflow body returned.
    #[serde(rename = "result")]
    Result { value: Value },
    /// Terminal: an uncaught error (a bad `input`/`output`, a reused key, a plain exception).
    #[serde(rename = "error")]
    Error { message: String },
    /// Terminal: an uncaught `TaskGaveUp`.
    #[serde(rename = "gave_up")]
    GaveUp { reason: String },
    /// Terminal: a checkpoint has nothing resolved yet.
    #[serde(rename = "suspend")]
    Suspend {},
}

impl Request {
    /// Whether this line ends the attempt (true) or is a checkpoint awaiting a reply (false).
    #[must_use]
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Request::Result { .. }
                | Request::Error { .. }
                | Request::GaveUp { .. }
                | Request::Suspend {}
        )
    }
}

/// Finds the harness's requests among whatever else is on an attempt's stdout.
///
/// The harness keeps what a workflow prints off that stdout, but not what a program prints that the
/// workflow starts with it. This can be anything, and some of it looks just like a request:
/// `claude --output-format stream-json` ends with a `{"type":"result",…}`. So the harness begins
/// each request with a mark of its own. Its first line says what the mark is, and goes out before
/// the workflow is loaded.
#[derive(Debug, Default)]
pub struct HarnessLines {
    mark: Option<String>,
}

/// The first line of a harness that marks its requests.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Announcement {
    #[serde(rename = "requestMark")]
    mark: String,
}

impl HarnessLines {
    /// The request on `line`, or `None` if there is none. It need not be at the start, because a
    /// program can leave its last line open.
    pub fn request_on<'a>(&mut self, line: &'a str) -> Option<&'a str> {
        if let Some(mark) = &self.mark {
            return line.split_once(mark.as_str()).map(|(_, request)| request);
        }
        if let Ok(Announcement { mark }) = serde_json::from_str(line) {
            self.mark = Some(mark);
            return None;
        }
        unmarked_request_on(line)
    }
}

/// What passes for the request on `line` when the harness marks none, because an older build has
/// seeded it or its client: the first object that this host can read as one, or else the first that
/// looks like one. The harness may be waiting for a reply to that.
fn unmarked_request_on(line: &str) -> Option<&str> {
    let mut objects = line.match_indices(OPENING).map(|(at, _)| &line[at..]);
    objects
        .clone()
        .find(|object| serde_json::from_str::<Request>(object).is_ok())
        .or_else(|| objects.next())
}

#[cfg(test)]
mod tests {
    use super::*;

    const STEP: &str = r#"{"type":"step","key":"a"}"#;
    /// One that this host cannot read. The harness waits for a reply to it all the same.
    const UNREADABLE: &str = r#"{"type":"levitate","key":"a"}"#;

    #[test]
    fn once_there_is_a_mark_only_what_follows_it_is_a_request() {
        let mut lines = HarnessLines::default();
        assert_eq!(lines.request_on("{\"requestMark\":\"m-1\"}\n"), None);
        for printed in ["", "pushed", STEP, UNREADABLE, r#"{"requestMark":"m-2"}"#] {
            assert_eq!(lines.request_on(printed), None, "{printed}");
            for request in [STEP, UNREADABLE] {
                let line = format!("{printed}m-1{request}");
                assert_eq!(lines.request_on(&line), Some(request), "{line}");
            }
        }
    }

    #[test]
    fn without_a_mark_a_request_is_told_by_its_looks() {
        let mut lines = HarnessLines::default();
        for (line, request) in [
            (STEP, Some(STEP)),
            (UNREADABLE, Some(UNREADABLE)),
            ("pushed", None),
            ("", None),
            (&format!("99%{STEP}"), Some(STEP)),
            (&format!("{UNREADABLE}{STEP}"), Some(STEP)),
        ] {
            assert_eq!(lines.request_on(line), request, "{line}");
        }
    }

    /// Whether the outer one can be read or not.
    #[test]
    fn an_object_inside_a_request_is_not_taken_for_one() {
        let task = r#"{"type":"task","key":"a","title":"t","input":{"type":"suspend"}}"#;
        let untitled = task.replace(r#""title":"t","#, "");
        for request in [task, &untitled] {
            let mut lines = HarnessLines::default();
            assert_eq!(lines.request_on(request), Some(request));
        }
    }

    /// The first is what reaches the host of `{type, key, value: undefined}`. The harness never
    /// sends the second, but `claude --output-format stream-json` prints one like it.
    #[test]
    fn a_line_without_a_value_can_save_a_step_but_not_end_a_run() {
        let step = serde_json::from_str(r#"{"type":"step_save","key":"a"}"#);
        assert!(
            matches!(&step, Ok(Request::StepSave { value, .. }) if value.is_null()),
            "{step:?}"
        );
        let result = serde_json::from_str::<Request>(r#"{"type":"result","result":"the report"}"#);
        assert!(result.is_err(), "{result:?}");
    }
}
