//! Delivers platform events to the [event triggers](crate::KIND_EVENT) subscribed to them.
//!
//! Publishers ([`adi_events`]) append event records to a shared, durable log; this dispatcher is
//! one [`SUBSCRIBER`] of that log, catching up from its own cursor every tick and, for each event,
//! firing every enabled `event` trigger whose patterns match — handing the event's payload over as
//! `ADI_PAYLOAD` and its name as `ADI_EVENT`. It is the event-side twin of
//! [`Supervisor`](crate::Supervisor): the supervisor keeps *background* triggers alive, the
//! dispatcher launches *event* triggers on demand. Both run inside the app.
//!
//! Delivery is at-least-once, including across a restart: this dispatcher's cursor is itself a row
//! in the log's own database, so an app that was down for an hour catches up from exactly where it
//! left off rather than from "now". An event with no subscriber is still acked (nothing to retry
//! it for), a fire that fails to spawn is logged and the event is still acked (a permanently broken
//! code block must not wedge the whole log), and a burst is spread across ticks so a backlog can't
//! fork-bomb the machine. A trigger whose manifest does not load misses the events of that time for
//! the same reason: one half-edited file must not hold up every other trigger.
//!
//! The one failure an event does wait out is this machine's own. Having no disk, memory, processes
//! or descriptors left says nothing about the trigger, and it passes. So the cursor stays on the
//! event, and it is tried again for the triggers that could not be started. A shortage that lasts
//! must not wedge the log either, so each event has ten minutes from when it was published, or from
//! when the shortage began if that was later. Those behind it wait in the same ten minutes, not in
//! ten more of their own, and delivery falls no further behind than that.
//!
//! The [observer](EventObserver) waits for none of this, so it has a cursor of its own,
//! [`OBSERVER`]. What it wakes is runs awaiting an event. An event it hears of late would wake a run
//! that only began to wait after it was published, and that run's wait would be spent on it.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::watch;
use tracing::{error, info, warn};

use adi_config::now_unix;
use adi_events::{EventRecord, Events, LoggedEvent};

use crate::fire::NotFired;
use crate::listing::newly_broken;
use crate::{Firing, OBSERVER, SUBSCRIBER, Trigger, Triggers};

/// A callback told of every event within a tick of it reaching the log, ahead of the triggers and
/// whether or not they can be started.
///
/// It runs on the dispatch tick, so an observer must return promptly: hand the event to a worker,
/// don't do the work here.
pub type EventObserver = Arc<dyn Fn(&EventRecord) + Send + Sync>;

/// How often the log is polled. Short, because event latency is user-visible ("I created a task,
/// did my hook run?"), and polling with nothing new is a few cheap, indexed queries.
const TICK: Duration = Duration::from_secs(1);

/// How long an event waits for the triggers that this machine cannot start, counted as
/// [`Now::waited`] does. Everything behind it in the log waits with it, so there is an end to it.
const HOLD_FOR: Duration = Duration::from_secs(10 * 60);

/// What the pause between two attempts at a waiting event grows to. An attempt resolves the
/// trigger's secrets anew, and that can mean a request to an OAuth provider each time.
const LONGEST_PAUSE: Duration = Duration::from_secs(30);

/// The most events one tick will catch up on. A log that grew while the app was down is caught up
/// a slice at a time rather than spawning thousands of processes at once; the remainder waits for
/// the next tick, exactly as it would if it had just now been appended.
const MAX_PER_TICK: usize = 200;

/// Both clocks at the start of a pass: this process's own, which nobody sets, and the one that
/// events are stamped by.
#[derive(Debug, Clone, Copy)]
struct Now {
    instant: Instant,
    unix: u64,
}

impl Now {
    /// How long `event` has waited for this machine, which has been short of something for
    /// `short_for`. That is since it was published, or since the shortage began if that was later:
    /// an event can be hours old when the app starts, and nobody tried it in that time.
    fn waited(self, event: &EventRecord, short_for: Duration) -> Duration {
        // `None` is an event from before the clock was set back. By its own time it would be held
        // until the clock is past that again, which can take days.
        let age = self.unix.checked_sub(event.emitted_at);
        age.map_or(short_for, |age| short_for.min(Duration::from_secs(age)))
    }
}

/// What the passes so far have done and found out, for the next one to go by.
///
/// Every step is noted here before it is logged. On a full disk the log line is what has panicked,
/// and the pass ended there. A restart does not have this, and delivers the event that the cursor
/// is on from the start, like any other that was not acked.
#[derive(Debug, Default)]
struct Progress {
    /// The last event the observer was told of, which is not to be told again if its ack failed.
    observed: Option<u64>,
    /// `None` while the cursor is on an event that has not been looked at yet.
    unfinished: Option<Unfinished>,
    /// Since when this machine has been unable to start triggers. A trigger that starts does not end
    /// it, only a log that is caught up with: where every event takes a few attempts, each would
    /// otherwise get ten minutes of its own again.
    short_since: Option<Instant>,
}

/// What has already been done about the event the cursor is on, for another attempt to leave out.
#[derive(Debug)]
struct Unfinished {
    seq: u64,
    /// The triggers that are not to be tried again: they started, or they are broken.
    settled: BTreeSet<String>,
    /// When to try the others again, once this machine could not start one of them.
    retry_at: Option<Instant>,
}

/// Catches up on the event log and fires matching event triggers. Cheap to clone behind an `Arc`;
/// hold one for as long as events should be delivered, and [`stop`](Self::stop) it on the way out.
pub struct EventDispatcher {
    triggers: Triggers,
    events: Events,
    /// Told about every event, so something other than a trigger can react to one without reading
    /// the log itself. `None` for a dispatcher nobody is listening in on.
    observer: Option<EventObserver>,
    /// The broken triggers the log has been told about.
    told: Mutex<BTreeSet<String>>,
    progress: Mutex<Progress>,
    /// Stops the dispatch loop.
    shutdown: watch::Sender<bool>,
    /// Flipped once the loop has exited, so [`stop`](Self::stop) can await a clean end.
    done: watch::Sender<bool>,
}

/// Hand-written because an [`EventObserver`] is a closure, which has nothing to print.
impl std::fmt::Debug for EventDispatcher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EventDispatcher")
            .field("triggers", &self.triggers)
            .field("events", &self.events)
            .field("observed", &self.observer.is_some())
            .finish_non_exhaustive()
    }
}

impl EventDispatcher {
    /// Start delivering events to `triggers`' event subscribers: spawns the dispatch loop and
    /// returns immediately.
    ///
    /// # Panics
    /// If called outside a tokio runtime.
    #[must_use]
    pub fn start(triggers: Triggers) -> Arc<Self> {
        let (dispatcher, rx) = Self::new(triggers, None);
        Self::spawn_loop(&dispatcher, rx);
        dispatcher
    }

    /// Spawn the dispatch loop under [`adi_events::supervise`]: a panic anywhere in it starts it
    /// again a second later and is recorded, instead of ending event delivery for the life of the
    /// process with the cursor quietly falling behind — which is what a full disk did on
    /// 2026-11-24, when the warning about the failed read was itself what panicked.
    fn spawn_loop(dispatcher: &Arc<Self>, rx: watch::Receiver<bool>) {
        let store = dispatcher.events.clone();
        let dispatcher = Arc::clone(dispatcher);
        tokio::spawn(adi_events::supervise::task(
            store,
            "event-dispatcher",
            move || Arc::clone(&dispatcher).run_loop(rx.clone()),
            || tokio::time::sleep(adi_events::supervise::RESTART_PAUSE),
        ));
    }

    /// Start the dispatcher with someone listening in: `observer` is told of every event, without
    /// waiting for a trigger to start. This is how the app wakes [awaiting runs](adi_events) on an
    /// event without a second drainer racing this one for records.
    ///
    /// # Panics
    /// If called outside a tokio runtime.
    #[must_use]
    pub fn start_watched(triggers: Triggers, observer: EventObserver) -> Arc<Self> {
        let (dispatcher, rx) = Self::new(triggers, Some(observer));
        Self::spawn_loop(&dispatcher, rx);
        dispatcher
    }

    /// A dispatcher that delivers nothing: for hosts that only need to satisfy the interface
    /// (tests, tools that mutate trigger definitions without owning event delivery).
    #[must_use]
    pub fn inert(triggers: Triggers) -> Arc<Self> {
        Self::new(triggers, None).0
    }

    /// The shared state plus the shutdown receiver the loop watches. Touches no runtime.
    fn new(
        triggers: Triggers,
        observer: Option<EventObserver>,
    ) -> (Arc<Self>, watch::Receiver<bool>) {
        let events = Events::with_config(triggers.config().clone());
        let (shutdown, rx) = watch::channel(false);
        let (done, _) = watch::channel(false);
        (
            Arc::new(Self {
                triggers,
                events,
                observer,
                told: Mutex::default(),
                progress: Mutex::default(),
                shutdown,
                done,
            }),
            rx,
        )
    }

    /// Signal the loop to stop, without waiting.
    pub fn shutdown(&self) {
        let _ = self.shutdown.send(true);
    }

    /// Stop the dispatch loop and wait for it to actually exit, up to `grace`. Unlike the
    /// supervisor there are no child processes to reap — fired event triggers are detached, own
    /// their lifetime, and are the same one-off launches a manual ▶ Fire produces.
    pub async fn stop(&self, grace: Duration) {
        let mut done = self.done.subscribe();
        if self.shutdown.send(true).is_err() {
            return;
        }
        let _ = tokio::time::timeout(grace, done.changed()).await;
    }

    /// The dispatch loop: catch up and deliver, then wait for the next tick or shutdown.
    async fn run_loop(self: Arc<Self>, mut rx: watch::Receiver<bool>) {
        loop {
            // Catching up on the log, reading the triggers and firing what matches is all disk
            // work (and, for a match, a spawned process). At one tick a second it would otherwise
            // hold an async worker every second, for as long as the app is up.
            let dispatcher = Arc::clone(&self);
            if let Err(e) = tokio::task::spawn_blocking(move || dispatcher.dispatch_pending()).await
            {
                warn!(error = %e, "dispatching caught-up events failed");
            }
            tokio::select! {
                () = tokio::time::sleep(TICK) => {}
                _ = rx.changed() => break,
            }
            if *rx.borrow_and_update() {
                break;
            }
        }
        let _ = self.done.send(true);
    }

    /// Tell the observer what is new, then catch up on up to [`MAX_PER_TICK`] events past this
    /// dispatcher's own cursor and fire the event triggers each one matches.
    ///
    /// Every caught-up event is acked whether or not it had a subscriber (an unsubscribed event is
    /// simply dropped) — acked one at a time, right after it is handled, so a crash partway through
    /// a batch replays only what that crash actually missed. The pass ends at an event that is not
    /// handled yet: see [`deliver`](Self::deliver).
    fn dispatch_pending(&self) {
        self.dispatch(
            Now {
                instant: Instant::now(),
                unix: now_unix(),
            },
            |trigger, event| {
                self.triggers
                    .fire_event(trigger, &event.name, Some(event.payload.as_bytes()))
            },
            |subscriber, seq| self.events.ack(subscriber, seq),
        );
    }

    /// [`dispatch_pending`](Self::dispatch_pending), with what a test cannot make happen passed in:
    /// the time, and a machine on which `fire` and `ack` fail.
    fn dispatch(
        &self,
        now: Now,
        fire: impl Fn(&str, &EventRecord) -> std::result::Result<Firing, NotFired>,
        ack: impl Fn(&str, u64) -> adi_events::Result<()>,
    ) {
        let mut progress = self.progress.lock().unwrap_or_else(PoisonError::into_inner);
        let heard_to = match self.observe(&mut progress, &ack) {
            Ok(heard_to) => heard_to,
            Err(e) => {
                warn!(error = %e, "couldn't catch up on the event log");
                return;
            }
        };
        let retry_at = progress.unfinished.as_ref().and_then(|held| held.retry_at);
        if retry_at.is_some_and(|at| now.instant < at) {
            return;
        }

        let mut caught_up = match self.events.catch_up(SUBSCRIBER, MAX_PER_TICK) {
            Ok(caught_up) => caught_up,
            Err(e) => {
                warn!(error = %e, "couldn't catch up on the event log");
                return;
            }
        };
        if caught_up.is_empty() {
            progress.short_since = None;
            return;
        }
        // The triggers must not get ahead of the observer. After a restart it goes on from the
        // further of the two cursors, and would never hear of an event that only they were given.
        caught_up.retain(|ev| ev.seq <= heard_to);

        // The enabled event triggers, loaded once for this batch. A read failure leaves the
        // cursor where it was so these events are retried next tick rather than silently skipped.
        let listing = match self.triggers.list_tolerant() {
            Ok(listing) => listing,
            Err(e) => {
                warn!(error = %e, "couldn't read triggers; leaving the cursor where it was");
                return;
            }
        };
        {
            let mut told = self.told.lock().unwrap_or_else(PoisonError::into_inner);
            for b in newly_broken(&listing.broken, &mut told) {
                warn!(trigger = %b.name, error = %b.error.reason(), "this trigger's manifest does not load; events will pass it by until the file is fixed");
            }
        }
        let subscribers: Vec<Trigger> = listing
            .triggers
            .into_iter()
            .filter(|t| {
                t.manifest.enabled
                    && t.manifest.is_event()
                    && !t.manifest.code.trim().is_empty()
                    && !t.manifest.events.is_empty()
            })
            .collect();

        for ev in &caught_up {
            if !Self::deliver(ev, &subscribers, now, &mut progress, &fire, &ack) {
                return;
            }
        }
    }

    /// Tell the observer of the events it has not heard of, whatever the triggers are waiting for.
    /// Returns how far into the log it has heard now.
    fn observe(
        &self,
        progress: &mut Progress,
        ack: &impl Fn(&str, u64) -> adi_events::Result<()>,
    ) -> adi_events::Result<u64> {
        let Some(observer) = &self.observer else {
            return Ok(u64::MAX);
        };
        // What the triggers are past counts as heard. A build in which the observer had no cursor
        // yet told it of those, and this one must not tell it of the whole log again.
        let triggers = self.events.cursor(SUBSCRIBER)?;
        let mut heard_to = self.events.cursor(OBSERVER)?.max(triggers);
        for ev in self.events.after(heard_to, MAX_PER_TICK)? {
            let is_news = progress.observed.replace(ev.seq) != Some(ev.seq);
            if is_news {
                observer(&ev.record);
            }
            heard_to = ev.seq;
            if let Err(e) = ack(OBSERVER, ev.seq) {
                if is_news {
                    warn!(error = %e, seq = ev.seq, "couldn't advance the event observer's cursor; will retry");
                }
                break;
            }
        }
        Ok(heard_to)
    }

    /// Fire those of `subscribers` that `ev` matches, and ack it. Returns whether that is done, for
    /// the pass to go on to the next event.
    ///
    /// A fire that fails is logged and never retried, unless this machine is what failed it: `ev`
    /// is then held for that trigger, up to [`HOLD_FOR`]. Another attempt at an event that is held,
    /// or whose ack failed, does only what is left to do.
    fn deliver(
        ev: &LoggedEvent,
        subscribers: &[Trigger],
        now: Now,
        progress: &mut Progress,
        fire: &impl Fn(&str, &EventRecord) -> std::result::Result<Firing, NotFired>,
        ack: &impl Fn(&str, u64) -> adi_events::Result<()>,
    ) -> bool {
        let event = &ev.record.name;
        let begun = match &mut progress.unfinished {
            Some(begun) if begun.seq == ev.seq => begun,
            other => other.insert(Unfinished {
                seq: ev.seq,
                settled: BTreeSet::new(),
                retry_at: None,
            }),
        };

        // The project this event names, read once from its payload — a subscriber restricted by
        // `trigger_on` fires only for a project in its allowlist (an empty allowlist, the default,
        // fires for every project).
        let project = crate::payload_project(ev.record.payload.as_bytes());
        let mut refused: Vec<&str> = Vec::new();
        let mut shortage = None;
        for t in subscribers {
            let matches_name = t
                .manifest
                .events
                .iter()
                .any(|pattern| adi_events::matches(pattern, event));
            if !matches_name
                || !t.manifest.allows_project(project.as_deref())
                || begun.settled.contains(&t.name)
            {
                continue;
            }
            match fire(&t.name, &ev.record) {
                Ok(firing) => {
                    begun.settled.insert(t.name.clone());
                    info!(trigger = %t.name, event = %event, pid = firing.pid, "event trigger fired");
                }
                Err(NotFired::Trigger(e)) => {
                    begun.settled.insert(t.name.clone());
                    warn!(trigger = %t.name, event = %event, error = %e.reason(), "event trigger failed to fire");
                }
                Err(NotFired::Machine(e)) => {
                    refused.push(&t.name);
                    shortage = Some(e);
                }
            }
        }

        if let Some(e) = &shortage {
            let short_since = *progress.short_since.get_or_insert(now.instant);
            let short_for = now.instant.saturating_duration_since(short_since);
            let retry_at = now.instant + short_for.clamp(TICK, LONGEST_PAUSE);
            let is_news = begun.retry_at.replace(retry_at).is_none();
            if now.waited(&ev.record, short_for) < HOLD_FOR {
                if is_news {
                    warn!(triggers = %refused.join(", "), event = %event, seq = ev.seq, error = %e, limit = ?HOLD_FOR, "this machine cannot start these event triggers now; holding the event, and all later ones for every trigger");
                }
                return false;
            }
        }
        if let Err(e) = ack(SUBSCRIBER, ev.seq) {
            warn!(error = %e, "couldn't advance the event dispatcher's cursor");
            return false;
        }

        let was_held = begun.retry_at.is_some();
        progress.unfinished = None;
        if let Some(e) = &shortage {
            error!(triggers = %refused.join(", "), event = %event, seq = ev.seq, error = %e, "this machine still cannot start these event triggers; they miss the event");
        } else if was_held {
            info!(event = %event, seq = ev.seq, "the event is no longer held");
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;
    use std::io::ErrorKind;
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::path::PathBuf;

    use super::*;
    use adi_events::Event;
    use serde::Serialize;

    use crate::testlog::Captured;
    use crate::trigger::{KIND_EVENT, RUNTIME_SH};
    use crate::{Error, TriggerManifest};

    #[derive(Serialize)]
    struct ItemCreated {
        id: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        project: Option<&'static str>,
    }

    impl Event for ItemCreated {
        const NAME: &'static str = "test.items.created";
    }

    #[derive(Serialize)]
    struct OtherEvent {}

    impl Event for OtherEvent {
        const NAME: &'static str = "test.other.created";
    }

    /// A record as the test wrote it, so that it can say when the event was published.
    #[derive(Serialize)]
    struct Recorded(EventRecord);

    impl Event for Recorded {
        const NAME: &'static str = "test.recorded";

        fn to_record(&self) -> adi_events::Result<EventRecord> {
            Ok(self.0.clone())
        }
    }

    fn scratch(tag: &str) -> Triggers {
        let root = std::env::temp_dir().join(format!(
            "adi-triggers-dispatch-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Triggers::with_config(adi_config::Config::with_root(root))
    }

    fn save_event_trigger(store: &Triggers, name: &str, code: &str, patterns: &[&str]) {
        store
            .save(
                name,
                TriggerManifest {
                    kind: KIND_EVENT.into(),
                    runtime: RUNTIME_SH.into(),
                    code: code.into(),
                    events: patterns.iter().map(|s| (*s).to_string()).collect(),
                    ..TriggerManifest::default()
                },
            )
            .expect("save");
    }

    async fn wait_until(mut pred: impl FnMut() -> bool) -> bool {
        for _ in 0..300 {
            if pred() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    /// The core contract: an emitted event whose name matches a trigger's pattern fires that
    /// trigger with the payload (as `ADI_PAYLOAD`) and the concrete name (as `ADI_EVENT`).
    #[tokio::test]
    async fn a_matching_event_fires_its_subscriber() {
        let store = scratch("match");
        save_event_trigger(
            &store,
            "on-item",
            "printf '%s|%s' \"$ADI_EVENT\" \"$ADI_PAYLOAD\"",
            &["test.items.*"],
        );
        let bus = Events::with_config(store.config().clone());

        let dispatcher = EventDispatcher::start(store.clone());
        let event = ItemCreated {
            id: "t1",
            project: None,
        };
        let record = event.to_record().expect("item-created record");
        let expected = format!("{}|{}", record.name, record.payload);
        bus.emit_event(&event).expect("emit");

        assert!(
            wait_until(|| store.read_log("on-item").as_deref() == Some(expected.as_str())).await,
            "the subscriber should have fired with event name and payload"
        );
        // The event was acked — this dispatcher's cursor caught up with it.
        assert!(bus.catch_up(SUBSCRIBER, 10).expect("catch up").is_empty());

        dispatcher.stop(Duration::from_secs(2)).await;
    }

    /// A manifest somebody left half-edited is that one trigger's problem: the event still reaches
    /// every other trigger and whoever is listening in, and the cursor does not wait for the file.
    #[tokio::test]
    async fn a_manifest_that_does_not_load_holds_up_nobody_elses_events() {
        let store = scratch("broken");
        save_event_trigger(
            &store,
            "on-item",
            "printf '%s' \"$ADI_PAYLOAD\"",
            &["test.items.*"],
        );
        std::fs::write(store.dir().join("bad.toml"), "kind = \"").expect("write bad");
        let bus = Events::with_config(store.config().clone());

        let heard = Arc::new(Mutex::new(Vec::new()));
        let listener = Arc::clone(&heard);
        let observer: EventObserver = Arc::new(move |record: &EventRecord| {
            listener.lock().expect("heard").push(record.name.clone());
        });
        let (dispatcher, _rx) = EventDispatcher::new(store.clone(), Some(observer));

        let event = ItemCreated {
            id: "t1",
            project: None,
        };
        let payload = event.to_record().expect("record").payload;
        bus.emit_event(&event).expect("emit");
        dispatcher.dispatch_pending();

        assert_eq!(*heard.lock().expect("heard"), [ItemCreated::NAME]);
        assert!(
            bus.catch_up(SUBSCRIBER, 10).expect("catch up").is_empty(),
            "the cursor should have moved past the event"
        );
        assert!(
            wait_until(|| store.read_log("on-item").as_deref() == Some(payload.as_str())).await,
            "the trigger whose manifest is fine should have fired"
        );
        let _ = std::fs::remove_dir_all(store.config().root());
    }

    /// An event nobody subscribes to is caught up on and acked, not left to pile up.
    #[tokio::test]
    async fn an_unsubscribed_event_is_dropped() {
        let store = scratch("nosub");
        save_event_trigger(&store, "on-item", "true", &["test.items.*"]);
        let bus = Events::with_config(store.config().clone());

        let dispatcher = EventDispatcher::start(store.clone());
        bus.emit_event(&OtherEvent {}).expect("emit");

        assert!(
            wait_until(|| bus.catch_up(SUBSCRIBER, 10).expect("catch up").is_empty()).await,
            "the unmatched event should be caught up on and dropped"
        );
        assert!(
            store.read_log("on-item").is_none(),
            "the non-matching subscriber must not have fired"
        );

        dispatcher.stop(Duration::from_secs(2)).await;
    }

    /// A `trigger_on` allowlist gates delivery by the event payload's `project`: the trigger fires
    /// for an in-list project, stays silent for one outside the list, and stays silent for an event
    /// that names no project at all.
    #[tokio::test]
    async fn trigger_on_gates_delivery_by_payload_project() {
        let store = scratch("triggeron");
        store
            .save(
                "on-alpha",
                TriggerManifest {
                    kind: KIND_EVENT.into(),
                    runtime: RUNTIME_SH.into(),
                    code: "printf '%s' \"$ADI_PAYLOAD\"".into(),
                    events: vec!["test.items.*".into()],
                    trigger_on: vec!["alpha".into()],
                    ..TriggerManifest::default()
                },
            )
            .expect("save");
        let bus = Events::with_config(store.config().clone());
        let dispatcher = EventDispatcher::start(store.clone());

        // An item in a different project must not fire it, and neither must one naming no project.
        bus.emit_event(&ItemCreated {
            id: "t1",
            project: Some("beta"),
        })
        .expect("emit beta");
        bus.emit_event(&ItemCreated {
            id: "t2",
            project: None,
        })
        .expect("emit none");
        assert!(
            wait_until(|| bus.catch_up(SUBSCRIBER, 10).expect("catch up").is_empty()).await,
            "both non-matching events should be caught up on"
        );
        assert!(
            store.read_log("on-alpha").is_none(),
            "a project-restricted trigger must not fire for another project or an unattributed event"
        );

        // An item in the allowed project fires it, with its payload intact.
        let event = ItemCreated {
            id: "t3",
            project: Some("alpha"),
        };
        let record = event.to_record().expect("item-created record");
        bus.emit_event(&event).expect("emit alpha");
        assert!(
            wait_until(|| store.read_log("on-alpha").as_deref() == Some(record.payload.as_str()))
                .await,
            "the trigger should fire for an item in its allowed project"
        );

        dispatcher.stop(Duration::from_secs(2)).await;
    }

    /// A pattern that doesn't match is skipped even when other subscribers do fire.
    #[tokio::test]
    async fn only_matching_patterns_fire() {
        let store = scratch("selective");
        save_event_trigger(&store, "items-only", "printf hit", &["test.items.*"]);
        save_event_trigger(&store, "other-only", "printf hit", &["test.other.**"]);
        let bus = Events::with_config(store.config().clone());

        let dispatcher = EventDispatcher::start(store.clone());
        bus.emit_event(&ItemCreated {
            id: "t1",
            project: None,
        })
        .expect("emit");

        assert!(
            wait_until(|| store.read_log("items-only").as_deref() == Some("hit")).await,
            "the items subscriber should fire"
        );
        // Give the other subscriber every chance to (wrongly) fire before asserting it didn't.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            store.read_log("other-only").is_none(),
            "a non-matching pattern must not fire"
        );

        dispatcher.stop(Duration::from_secs(2)).await;
    }

    /// "App-down replay": events appended while no dispatcher is running at all (not merely one
    /// that hasn't gotten to them yet) are still fired once a dispatcher starts — and a dispatcher
    /// that starts *again* later (a fresh [`EventDispatcher`] instance, exactly what a restarted
    /// app constructs) resumes from the cursor the log kept, not from whatever is newest.
    #[tokio::test]
    async fn events_appended_with_no_dispatcher_running_are_caught_up_on_a_later_start() {
        let store = scratch("app-down");
        save_event_trigger(
            &store,
            "on-item",
            "printf '%s' \"$ADI_PAYLOAD\"",
            &["test.items.*"],
        );
        let bus = Events::with_config(store.config().clone());

        // The "app" is down: nothing is draining the log while this is appended.
        let first_event = ItemCreated {
            id: "t1",
            project: None,
        };
        let first_payload = first_event.to_record().expect("record").payload;
        bus.emit_event(&first_event)
            .expect("emit while nothing was running");
        assert!(
            store.read_log("on-item").is_none(),
            "nothing could have fired yet"
        );

        // The app "starts" — a dispatcher that has never run before on this store.
        let first = EventDispatcher::start(store.clone());
        assert!(
            wait_until(|| store.read_log("on-item").as_deref() == Some(first_payload.as_str()))
                .await,
            "the backlog from before the dispatcher existed should still fire"
        );
        first.stop(Duration::from_secs(2)).await;

        // The app "restarts": a second, independent `EventDispatcher` for the same store. A fresh
        // event appended now must fire exactly once, through the cursor the log — not this
        // process — remembers.
        let second_event = ItemCreated {
            id: "t2",
            project: None,
        };
        let second_payload = second_event.to_record().expect("record").payload;
        bus.emit_event(&second_event)
            .expect("emit after the restart");
        let second = EventDispatcher::start(store.clone());
        assert!(
            wait_until(|| store.read_log("on-item").as_deref() == Some(second_payload.as_str()))
                .await,
            "a fresh dispatcher instance must pick up where the log's cursor left off, not replay \
             the first event again"
        );
        second.stop(Duration::from_secs(2)).await;

        // And the original event from before either dispatcher existed was not re-delivered —
        // acking is durable across the restart too, not just catching up.
        assert_eq!(
            bus.cursor(SUBSCRIBER).expect("cursor"),
            2,
            "both events were acked exactly once each"
        );
    }

    type Failure<E> = Box<dyn Fn() -> E>;

    /// A dispatcher with the machine under it in the test's hands: no process is started, and the
    /// test says what time it is, and which fires and acks fail. It gives a time as how long that is
    /// after the test began.
    struct Rig {
        store: Triggers,
        bus: Events,
        dispatcher: Arc<EventDispatcher>,
        began: Now,
        /// The payload of each event the observer was told of.
        heard: Arc<Mutex<Vec<String>>>,
        /// Each trigger that started, and the payload it was given.
        fired: RefCell<Vec<String>>,
        /// How often one was to be started.
        attempts: Cell<usize>,
        failing: RefCell<BTreeMap<&'static str, Failure<Error>>>,
        /// The cursors that cannot be moved.
        stuck: RefCell<BTreeMap<&'static str, Failure<adi_events::Error>>>,
    }

    impl Drop for Rig {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.store.config().root());
        }
    }

    impl Rig {
        /// `triggers` all subscribe to what [`emit`](Self::emit) publishes.
        fn new(tag: &str, triggers: &[&str]) -> Self {
            let store = scratch(tag);
            for name in triggers {
                save_event_trigger(&store, name, "true", &["test.items.*"]);
            }
            let heard = Arc::default();
            Self {
                bus: Events::with_config(store.config().clone()),
                dispatcher: Self::dispatcher(&store, &heard),
                store,
                began: Now {
                    instant: Instant::now(),
                    unix: now_unix(),
                },
                heard,
                fired: RefCell::default(),
                attempts: Cell::default(),
                failing: RefCell::default(),
                stuck: RefCell::default(),
            }
        }

        fn dispatcher(store: &Triggers, heard: &Arc<Mutex<Vec<String>>>) -> Arc<EventDispatcher> {
            let listener = Arc::clone(heard);
            let observer: EventObserver = Arc::new(move |record: &EventRecord| {
                listener.lock().expect("heard").push(record.payload.clone());
            });
            EventDispatcher::new(store.clone(), Some(observer)).0
        }

        /// Go on with what a restarted app has: the store, and nothing the last one remembered.
        fn restart(&mut self) {
            self.dispatcher = Self::dispatcher(&self.store, &self.heard);
        }

        /// Publish an event as the test begins.
        fn emit(&self, payload: &str) {
            self.emit_at(Duration::ZERO, ItemCreated::NAME, payload);
        }

        fn emit_at(&self, at: Duration, name: &str, payload: &str) {
            let record = EventRecord {
                name: name.into(),
                payload: payload.into(),
                emitted_at: self.began.unix + at.as_secs(),
            };
            self.bus.emit_event(&Recorded(record)).expect("emit");
        }

        fn fail(&self, trigger: &'static str, with: impl Fn() -> Error + 'static) {
            self.failing.borrow_mut().insert(trigger, Box::new(with));
        }

        fn mend(&self, trigger: &str) {
            self.failing.borrow_mut().remove(trigger);
        }

        fn stick(&self, cursor: &'static str, with: impl Fn() -> adi_events::Error + 'static) {
            self.stuck.borrow_mut().insert(cursor, Box::new(with));
        }

        fn pass(&self, at: Duration) {
            self.dispatcher.dispatch(
                Now {
                    instant: self.began.instant + at,
                    unix: self.began.unix + at.as_secs(),
                },
                |trigger, event| {
                    self.attempts.set(self.attempts.get() + 1);
                    if let Some(failure) = self.failing.borrow().get(trigger) {
                        return Err(failure().into());
                    }
                    let fired = format!("{trigger} {}", event.payload);
                    self.fired.borrow_mut().push(fired);
                    Ok(Firing {
                        pid: 1,
                        log: PathBuf::new(),
                    })
                },
                |cursor, seq| {
                    if let Some(failure) = self.stuck.borrow().get(cursor) {
                        return Err(failure());
                    }
                    self.bus.ack(cursor, seq)
                },
            );
        }

        /// The payload of each event that the triggers are not done with.
        fn waiting(&self) -> Vec<String> {
            let events = self.bus.catch_up(SUBSCRIBER, 10).expect("catch up");
            events.into_iter().map(|ev| ev.record.payload).collect()
        }

        fn heard(&self) -> Vec<String> {
            self.heard.lock().expect("heard").clone()
        }
    }

    fn disk_full() -> Error {
        Error::Io(ErrorKind::StorageFull.into())
    }

    fn cursor_not_written() -> adi_events::Error {
        adi_config::Error::Io(ErrorKind::StorageFull.into()).into()
    }

    const SECOND: Duration = Duration::from_secs(1);

    /// When an event is tried for the last time that is still held after it. The next attempt is a
    /// whole pause later, and there it is given up.
    const LAST_HELD: Duration = HOLD_FOR.saturating_sub(LONGEST_PAUSE);

    /// A full disk says nothing about the trigger it stopped, so the event waits for that one. The
    /// others still get it once.
    #[test]
    fn an_event_waits_for_a_trigger_that_a_full_disk_stopped() {
        let rig = Rig::new("held", &["backup", "notify", "sync"]);
        rig.emit("e1");
        rig.emit("e2");
        rig.fail("notify", disk_full);

        for seconds in 0..3 {
            rig.pass(SECOND * seconds);
            assert_eq!(rig.waiting(), ["e1", "e2"]);
            assert_eq!(*rig.fired.borrow(), ["backup e1", "sync e1"]);
        }

        rig.mend("notify");
        rig.fired.take();
        rig.pass(SECOND * 4);
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.heard(), ["e1", "e2"]);
        assert_eq!(
            *rig.fired.borrow(),
            ["notify e1", "backup e2", "notify e2", "sync e2"]
        );
    }

    /// An agent that begins to await an event while others are held must not be woken by one of
    /// those. So the observer hears of each as it is published, and a restart does not repeat it.
    #[test]
    fn an_observer_is_told_at_once_and_once_whatever_is_held() {
        let mut rig = Rig::new("observed", &["notify"]);
        rig.fail("notify", disk_full);
        rig.emit("e1");
        for seconds in 0..5 {
            rig.pass(SECOND * seconds);
            assert_eq!(rig.heard(), ["e1"]);
        }

        // Between two attempts at e1, which are four seconds apart by now.
        rig.emit("e2");
        rig.pass(SECOND * 5);
        assert_eq!(rig.heard(), ["e1", "e2"]);

        rig.restart();
        rig.emit("e3");
        rig.pass(SECOND * 6);
        assert_eq!(rig.heard(), ["e1", "e2", "e3"]);
        assert_eq!(rig.waiting(), ["e1", "e2", "e3"]);

        rig.mend("notify");
        rig.pass(SECOND * 7);
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.heard(), ["e1", "e2", "e3"]);
        assert_eq!(*rig.fired.borrow(), ["notify e1", "notify e2", "notify e3"]);
    }

    /// The first start after an update finds a log that the observer has no cursor on.
    #[test]
    fn an_observer_is_not_told_again_of_what_an_older_build_delivered() {
        let rig = Rig::new("older-build", &["notify"]);
        rig.emit("e1");
        rig.emit("e2");
        rig.bus.ack(SUBSCRIBER, 1).expect("ack");
        rig.pass(Duration::ZERO);
        assert_eq!(rig.heard(), ["e2"]);
        assert_eq!(*rig.fired.borrow(), ["notify e2"]);
        // One that stayed behind would keep every later event from being cleared out of the log.
        assert_eq!(rig.bus.cursor(OBSERVER).expect("cursor"), 2);
    }

    /// A store whose triggers cannot be read ends the pass before any of them gets the event, and
    /// that is every second until somebody sees to it.
    #[test]
    fn an_observer_is_told_once_while_the_triggers_cannot_be_read() {
        let rig = Rig::new("unreadable", &[]);
        rig.emit("e1");
        std::fs::write(rig.store.dir(), "").expect("a file where the directory belongs");
        for seconds in 0..3 {
            rig.pass(SECOND * seconds);
            assert_eq!(rig.heard(), ["e1"]);
            assert_eq!(rig.waiting(), ["e1"]);
        }

        std::fs::remove_file(rig.store.dir()).expect("remove the file");
        save_event_trigger(&rig.store, "notify", "true", &["test.items.*"]);
        rig.pass(SECOND * 3);
        assert_eq!(rig.heard(), ["e1"]);
        assert_eq!(*rig.fired.borrow(), ["notify e1"]);
    }

    /// What is wrong with the trigger itself will be wrong the next time too. The event does not
    /// wait for it, and does not come back to it while it waits for another.
    #[test]
    fn an_event_does_not_wait_for_a_trigger_that_is_broken() {
        let rig = Rig::new("broken-trigger", &["broken", "notify"]);
        for kind in [ErrorKind::NotFound, ErrorKind::PermissionDenied] {
            rig.fail("broken", move || Error::Io(kind.into()));
            rig.emit("e1");
            rig.pass(Duration::ZERO);
            assert!(rig.waiting().is_empty(), "{kind}");
        }

        rig.fail("notify", disk_full);
        rig.emit("e2");
        rig.pass(Duration::ZERO);
        assert_eq!(rig.waiting(), ["e2"]);
        rig.mend("broken");
        rig.mend("notify");
        rig.pass(SECOND);
        assert_eq!(*rig.fired.borrow(), ["notify e1", "notify e1", "notify e2"]);
    }

    /// A manifest can break after all of them were read for this pass and before its trigger is
    /// fired. What the log is told of it then must not quote the file either.
    #[test]
    fn a_fire_that_a_manifest_stops_is_logged_without_quoting_the_file() {
        let rig = Rig::new("broken-since", &["notify"]);
        let store = rig.store.clone();
        rig.fail("notify", move || {
            let broken = "kind = \"event\"\n[extra]\ntoken = \"hunter2\n";
            std::fs::write(store.dir().join("notify.toml"), broken).expect("break the manifest");
            store.get("notify").expect_err("it should not load")
        });
        rig.emit("e1");

        let log = Captured::start();
        rig.pass(Duration::ZERO);
        let lines = log.lines();
        assert_eq!(lines.len(), 1, "{lines:#?}");
        assert!(lines[0].contains("notify.toml"), "{lines:#?}");
        assert!(!lines[0].contains("hunter2"), "{lines:#?}");
    }

    /// A disk that stays full does not hold up for good what is behind the event, least of all what
    /// has no use for the trigger. The ones behind it have been waiting as well, and do not get ten
    /// more minutes each: at that rate a busy log would never be caught up with.
    #[test]
    fn an_event_is_given_up_in_the_end_and_the_ones_behind_it_get_their_turn() {
        let rig = Rig::new("given-up", &["notify"]);
        save_event_trigger(&rig.store, "audit", "true", &["test.other.*"]);
        rig.fail("notify", disk_full);
        rig.emit("e1");
        rig.emit_at(Duration::ZERO, OtherEvent::NAME, "other");
        rig.emit("e2");
        rig.emit_at(HOLD_FOR / 2, ItemCreated::NAME, "e3");

        rig.pass(Duration::ZERO);
        rig.pass(LAST_HELD);
        assert_eq!(rig.waiting(), ["e1", "other", "e2", "e3"]);
        rig.pass(HOLD_FOR);
        assert_eq!(rig.waiting(), ["e3"]);

        // Which was published five minutes later, and is given up five minutes later.
        rig.pass(HOLD_FOR / 2 + LAST_HELD);
        assert_eq!(rig.waiting(), ["e3"]);
        rig.pass(HOLD_FOR / 2 + HOLD_FOR);
        assert!(rig.waiting().is_empty());
        assert_eq!(*rig.fired.borrow(), ["audit other"]);
    }

    /// An event that is hours old when the app starts was not tried in that time. One from before
    /// the clock was set back must not be held until the clock is there again.
    #[test]
    fn an_event_has_ten_minutes_whatever_time_it_carries() {
        let hours = SECOND * 3600 * 5;
        for (tag, published, start) in [
            ("hours-old", Duration::ZERO, hours),
            ("to-come", hours, Duration::ZERO),
        ] {
            let rig = Rig::new(tag, &["notify"]);
            rig.fail("notify", disk_full);
            rig.emit_at(published, ItemCreated::NAME, "e1");
            rig.pass(start);
            rig.pass(start + LAST_HELD);
            assert_eq!(rig.waiting(), ["e1"], "{tag}");
            rig.pass(start + HOLD_FOR);
            assert!(rig.waiting().is_empty(), "{tag}");
        }
    }

    /// A machine that is short of something can still start a trigger now and then. If that ended
    /// the shortage, the next event would have ten minutes from there, and so on.
    #[test]
    fn a_shortage_is_over_when_the_log_is_caught_up_with() {
        let rig = Rig::new("on-and-off", &["notify"]);
        save_event_trigger(&rig.store, "audit", "true", &["test.other.*"]);
        rig.fail("notify", disk_full);
        rig.fail("audit", disk_full);
        rig.emit("e1");
        rig.emit_at(Duration::ZERO, OtherEvent::NAME, "other");
        rig.pass(Duration::ZERO);
        rig.mend("notify");
        rig.pass(LAST_HELD);
        assert_eq!(*rig.fired.borrow(), ["notify e1"]);
        assert_eq!(rig.waiting(), ["other"]);
        rig.pass(HOLD_FOR);
        assert!(rig.waiting().is_empty());

        // The next one begins with the first event it stops, here one that waited for the app.
        rig.pass(HOLD_FOR + SECOND);
        rig.emit_at(HOLD_FOR * 2, OtherEvent::NAME, "other");
        rig.pass(HOLD_FOR * 3);
        assert_eq!(rig.waiting(), ["other"]);
    }

    /// The disk that has no room for a payload may have none for a cursor either, and then the same
    /// event comes up again with nothing left to do about it.
    #[test]
    fn an_event_whose_ack_fails_is_not_delivered_again() {
        for stuck in [&[OBSERVER][..], &[SUBSCRIBER], &[OBSERVER, SUBSCRIBER]] {
            let rig = Rig::new("unacked", &["notify"]);
            rig.emit("e1");
            rig.emit("e2");
            for &cursor in stuck {
                rig.stick(cursor, cursor_not_written);
            }
            let log = Captured::start();
            for seconds in 0..3 {
                rig.pass(SECOND * seconds);
            }
            // Not at every attempt, which is once a second for as long as the disk is full.
            let mut lines = log.lines();
            lines.retain(|line| line.contains("observer's cursor"));
            assert!(lines.len() < 3, "{stuck:?}: {lines:#?}");

            rig.stuck.take();
            rig.pass(SECOND * 3);
            assert!(rig.waiting().is_empty(), "{stuck:?}");
            assert_eq!(rig.heard(), ["e1", "e2"], "{stuck:?}");
            let fired = rig.fired.borrow();
            assert_eq!(*fired, ["notify e1", "notify e2"], "{stuck:?}");
        }
    }

    /// Giving an event up is for the good of the ones behind it. They gain nothing by it while the
    /// cursor cannot be moved.
    #[test]
    fn an_event_is_not_given_up_while_its_ack_fails() {
        let rig = Rig::new("unacked-held", &["notify"]);
        rig.emit("e1");
        rig.fail("notify", disk_full);
        rig.stick(SUBSCRIBER, cursor_not_written);
        for held_for in [Duration::ZERO, HOLD_FOR, HOLD_FOR * 2] {
            rig.pass(held_for);
        }

        rig.mend("notify");
        rig.stuck.take();
        rig.pass(HOLD_FOR * 3);
        assert!(rig.waiting().is_empty());
        assert_eq!(*rig.fired.borrow(), ["notify e1"]);
    }

    /// On a full disk it has been the log line about a failure that panicked, so a pass can end
    /// anywhere.
    #[test]
    fn a_pass_that_panics_is_taken_up_where_it_ended() {
        let rig = Rig::new("panic", &["backup", "notify"]);
        rig.emit("e1");
        let ends = |at| {
            catch_unwind(AssertUnwindSafe(|| rig.pass(at))).expect_err("the pass should panic");
        };
        rig.stick(OBSERVER, || panic!("failed printing to stderr"));
        ends(Duration::ZERO);
        rig.stuck.take();
        rig.fail("notify", || panic!("failed printing to stderr"));
        ends(SECOND);

        rig.mend("notify");
        rig.pass(SECOND * 2);
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.heard(), ["e1"]);
        assert_eq!(*rig.fired.borrow(), ["backup e1", "notify e1"]);
    }

    #[test]
    fn a_held_event_is_tried_less_often_the_longer_it_waits() {
        let rig = Rig::new("pause", &["notify"]);
        rig.emit("e1");
        rig.fail("notify", disk_full);
        let mut tried = Vec::new();
        for second in 0..100 {
            let before = rig.attempts.get();
            rig.pass(SECOND * second);
            if rig.attempts.get() > before {
                tried.push(second);
            }
        }
        assert_eq!(tried, [0, 1, 2, 4, 8, 16, 32, 62, 92]);
    }

    /// An event can be tried for ten minutes, and the log is told twice: when that starts, and how
    /// it ended.
    #[test]
    fn a_held_event_takes_two_lines_of_the_log_however_long_it_waits() {
        for (outcome, level) in [("delivered", "INFO"), ("given-up", "ERROR")] {
            let rig = Rig::new(outcome, &["notify", "sync"]);
            rig.emit("e1");
            rig.fail("notify", disk_full);
            rig.fail("sync", disk_full);
            let log = Captured::start();
            for seconds in 0..5 {
                rig.pass(SECOND * seconds);
            }
            if outcome == "delivered" {
                rig.mend("notify");
                rig.mend("sync");
            }
            rig.pass(HOLD_FOR);
            let mut lines = log.lines();
            lines.retain(|line| !line.contains("event trigger fired"));

            assert_eq!(lines.len(), 2, "{lines:#?}");
            assert!(lines[0].starts_with("WARN"), "{lines:#?}");
            assert!(lines[1].starts_with(level), "{lines:#?}");
            assert!(lines.iter().all(|line| line.contains("test.items.created")));
            assert!(lines[0].contains("notify, sync"), "{lines:#?}");
            assert_eq!(lines[1].contains("notify, sync"), outcome == "given-up");
        }
    }
}
