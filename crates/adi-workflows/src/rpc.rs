//! The wire protocol between the Rust host and one attempt's `bun` process — line-delimited
//! JSON, one request per `ctx` checkpoint, read off the child's stdout; one reply per request,
//! written to its stdin. See `@adi/workflows`' own `createCtx` doc for the TS side of this same
//! contract, and [`crate::attempt`] for who drives it.
//!
//! `JSON.stringify` leaves out a key whose value is `undefined`, a function or a symbol, and a
//! request that does not parse here fails the run. So everything a workflow may leave out has a
//! default, and so has the `value` of a step: one that only acts returns nothing. The fields
//! without a default are those a request means nothing without.

use serde::Deserialize;
use serde_json::Value;

/// How every request begins. `JSON.stringify` keeps the order in which an object got its keys, and
/// `type` is the first one the harness gives it.
const OPENING: &[u8] = br#"{"type":""#;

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
    /// The request on one line of the child's stdout, or `None` if there is none.
    ///
    /// The harness keeps what a workflow prints off its stdout, but not what a program prints that
    /// the workflow starts with that same stdout. Such a program may also leave its last line open,
    /// and then the next request begins in the middle of a line.
    ///
    /// # Errors
    /// There is a request on the line, but not one this host can read. The harness waits for the
    /// reply all the same.
    pub fn read(line: &[u8]) -> serde_json::Result<Option<Self>> {
        let mut unreadable = None;
        for (at, opening) in line.windows(OPENING.len()).enumerate() {
            if opening != OPENING {
                continue;
            }
            match serde_json::from_slice(&line[at..]) {
                Ok(request) => return Ok(Some(request)),
                Err(e) => unreadable = unreadable.or(Some(e)),
            }
        }
        unreadable.map_or(Ok(None), Err)
    }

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_is_told_from_what_a_program_printed_around_it() {
        let step = Some("Step { key: \"a\" }");
        for (line, expected) in [
            (r#"{"type":"step","key":"a"}"#, step),
            ("pushed", None),
            ("", None),
            (r#"99%{"type":"step","key":"a"}"#, step),
            (r#"{"type":"module"}{"type":"step","key":"a"}"#, step),
        ] {
            let request = Request::read(format!("{line}\n").as_bytes()).expect(line);
            let shown = request.map(|request| format!("{request:?}"));
            assert_eq!(shown.as_deref(), expected, "{line}");
        }
    }

    /// Whether the outer one can be read or not.
    #[test]
    fn an_object_inside_a_request_is_not_taken_for_one() {
        let task = r#"{"type":"task","key":"a","title":"t","input":{"type":"suspend"}}"#;
        assert!(matches!(
            Request::read(task.as_bytes()),
            Ok(Some(Request::Task { .. }))
        ));
        let untitled = task.replace(r#""title":"t","#, "");
        let error = Request::read(untitled.as_bytes()).expect_err("it has no title");
        assert!(error.to_string().contains("title"), "{error}");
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
