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
//! event, and it is tried again for the triggers that could not be started, for ten minutes at the
//! most: a shortage that lasts must not wedge the log either.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::watch;
use tracing::{error, info, warn};

use adi_events::{EventRecord, Events, LoggedEvent};

use crate::fire::NotFired;
use crate::listing::newly_broken;
use crate::{Firing, SUBSCRIBER, Trigger, Triggers};

/// A callback handed every event this dispatcher catches up on, beside the triggers it fires.
///
/// It runs on the dispatch tick, so an observer must return promptly: hand the event to a worker,
/// don't do the work here.
pub type EventObserver = Arc<dyn Fn(&EventRecord) + Send + Sync>;

/// How often the log is polled. Short, because event latency is user-visible ("I created a task,
/// did my hook run?"), and polling with nothing new is a single cheap, indexed query.
const TICK: Duration = Duration::from_secs(1);

/// How long an event waits for the triggers that this machine cannot start. Everything behind it
/// in the log waits with it, so there is an end to it.
const HOLD_FOR: Duration = Duration::from_secs(10 * 60);

/// What the pause between two attempts at a waiting event grows to. An attempt resolves the
/// trigger's secrets anew, and that can mean a request to an OAuth provider each time.
const LONGEST_PAUSE: Duration = Duration::from_secs(30);

/// The most events one tick will catch up on. A log that grew while the app was down is caught up
/// a slice at a time rather than spawning thousands of processes at once; the remainder waits for
/// the next tick, exactly as it would if it had just now been appended.
const MAX_PER_TICK: usize = 200;

/// What has already been done about the event the cursor is on, for another attempt to leave out.
///
/// Every step is noted here before it is logged. On a full disk the log line is what has panicked,
/// and the next pass goes by this. A restart does not have it, and delivers the event from the
/// start, like any other that was not acked.
#[derive(Debug)]
struct Unfinished {
    seq: u64,
    /// The triggers that are not to be tried again: they started, or they are broken.
    settled: BTreeSet<String>,
    /// Since when this machine has been unable to start one of the others.
    held_since: Option<Instant>,
}

/// Catches up on the event log and fires matching event triggers. Cheap to clone behind an `Arc`;
/// hold one for as long as events should be delivered, and [`stop`](Self::stop) it on the way out.
pub struct EventDispatcher {
    triggers: Triggers,
    events: Events,
    /// Told about every event this dispatcher catches up on, so something other than a trigger
    /// can react to one without reading the log itself. `None` for a dispatcher nobody is
    /// listening in on.
    observer: Option<EventObserver>,
    /// The broken triggers the log has been told about.
    told: Mutex<BTreeSet<String>>,
    /// `None` while the cursor is on an event that has not been looked at yet.
    unfinished: Mutex<Option<Unfinished>>,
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

    /// Start the dispatcher with someone listening in: `observer` is handed every drained event
    /// alongside the triggers it fires. This is how the app wakes [awaiting
    /// runs](adi_events) on an event without a second drainer racing this one for records.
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
                unfinished: Mutex::default(),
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
            let pause = tokio::task::spawn_blocking(move || dispatcher.dispatch_pending())
                .await
                .unwrap_or_else(|e| {
                    warn!(error = %e, "dispatching caught-up events failed");
                    TICK
                });
            tokio::select! {
                () = tokio::time::sleep(pause) => {}
                _ = rx.changed() => break,
            }
            if *rx.borrow_and_update() {
                break;
            }
        }
        let _ = self.done.send(true);
    }

    /// Catch up on up to [`MAX_PER_TICK`] events past this dispatcher's own cursor and fire the
    /// event triggers each one matches. Returns how long to wait before the next pass.
    ///
    /// Every caught-up event is acked whether or not it had a subscriber (an unsubscribed event is
    /// simply dropped) — acked one at a time, right after it is handled, so a crash partway through
    /// a batch replays only what that crash actually missed. The pass ends at an event that is not
    /// handled yet: see [`deliver`](Self::deliver).
    fn dispatch_pending(&self) -> Duration {
        self.dispatch(
            Instant::now(),
            |trigger, event| {
                self.triggers
                    .fire_event(trigger, &event.name, Some(event.payload.as_bytes()))
            },
            |seq| self.events.ack(SUBSCRIBER, seq),
        )
    }

    /// [`dispatch_pending`](Self::dispatch_pending), with what a test cannot make happen passed in:
    /// the time, and a machine on which `fire` and `ack` fail.
    fn dispatch(
        &self,
        now: Instant,
        fire: impl Fn(&str, &EventRecord) -> std::result::Result<Firing, NotFired>,
        ack: impl Fn(u64) -> adi_events::Result<()>,
    ) -> Duration {
        let caught_up = match self.events.catch_up(SUBSCRIBER, MAX_PER_TICK) {
            Ok(caught_up) => caught_up,
            Err(e) => {
                warn!(error = %e, "couldn't catch up on the event log");
                return TICK;
            }
        };
        if caught_up.is_empty() {
            return TICK;
        }

        // The enabled event triggers, loaded once for this batch. A read failure leaves the
        // cursor where it was so these events are retried next tick rather than silently skipped.
        // The observer hears nothing before this either: it would be told of the same events again
        // on every tick that fails.
        let listing = match self.triggers.list_tolerant() {
            Ok(listing) => listing,
            Err(e) => {
                warn!(error = %e, "couldn't read triggers; leaving the cursor where it was");
                return TICK;
            }
        };
        {
            let mut told = self.told.lock().unwrap_or_else(PoisonError::into_inner);
            for b in newly_broken(&listing.broken, &mut told) {
                warn!(trigger = %b.name, error = %b.reason(), "this trigger's manifest does not load; events will pass it by until the file is fixed");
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
            if let Some(pause) = self.deliver(ev, &subscribers, now, &fire, &ack) {
                return pause;
            }
        }
        TICK
    }

    /// Tell the observer of `ev`, fire those of `subscribers` that it matches, and ack it.
    ///
    /// A fire that fails is logged and never retried, unless this machine is what failed it: `ev`
    /// is then held for that trigger, up to [`HOLD_FOR`]. While it is held, or its ack fails, this
    /// returns how long to wait before the next attempt, which does only what is left to do.
    fn deliver(
        &self,
        ev: &LoggedEvent,
        subscribers: &[Trigger],
        now: Instant,
        fire: &impl Fn(&str, &EventRecord) -> std::result::Result<Firing, NotFired>,
        ack: &impl Fn(u64) -> adi_events::Result<()>,
    ) -> Option<Duration> {
        let event = &ev.record.name;
        let mut unfinished = self
            .unfinished
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let begun = match &mut *unfinished {
            Some(begun) if begun.seq == ev.seq => begun,
            other => {
                let begun = other.insert(Unfinished {
                    seq: ev.seq,
                    settled: BTreeSet::new(),
                    held_since: None,
                });
                // Whoever is listening in hears about the event whether or not a trigger wanted it:
                // an awaiting run is subscribed to the *bus*, not to anyone's trigger.
                if let Some(observer) = self.observer.as_ref() {
                    observer(&ev.record);
                }
                begun
            }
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
                    warn!(trigger = %t.name, event = %event, error = %e, "event trigger failed to fire");
                }
                Err(NotFired::Machine(e)) => {
                    refused.push(&t.name);
                    shortage = Some(e);
                }
            }
        }

        let mut pause = TICK;
        if let Some(e) = &shortage {
            let is_news = begun.held_since.is_none();
            let held_for = now.saturating_duration_since(*begun.held_since.get_or_insert(now));
            if is_news {
                warn!(triggers = %refused.join(", "), event = %event, seq = ev.seq, error = %e, limit = ?HOLD_FOR, "this machine cannot start these event triggers now; holding the event, and all that follow it");
            }
            pause = held_for.clamp(TICK, LONGEST_PAUSE);
            if held_for < HOLD_FOR {
                return Some(pause);
            }
        }
        if let Err(e) = ack(ev.seq) {
            warn!(error = %e, "couldn't advance the event dispatcher's cursor");
            return Some(pause);
        }

        let was_held = begun.held_since.is_some();
        *unfinished = None;
        if let Some(e) = &shortage {
            error!(triggers = %refused.join(", "), event = %event, seq = ev.seq, error = %e, "this machine still cannot start these event triggers; they miss the event");
        } else if was_held {
            info!(event = %event, seq = ev.seq, "the event is no longer held");
        }
        None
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

    type Failure = Box<dyn Fn() -> Error>;

    /// A dispatcher with the machine under it in the test's hands: no process is started, and the
    /// test says which fires and acks fail.
    struct Rig {
        store: Triggers,
        bus: Events,
        dispatcher: Arc<EventDispatcher>,
        /// The payload of each event the observer was told of.
        heard: Arc<Mutex<Vec<String>>>,
        /// Each trigger that started, and the payload it was given.
        fired: RefCell<Vec<String>>,
        failing: RefCell<BTreeMap<&'static str, Failure>>,
        acks_fail: Cell<bool>,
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
            let heard = Arc::new(Mutex::new(Vec::new()));
            let listener = Arc::clone(&heard);
            let observer: EventObserver = Arc::new(move |record: &EventRecord| {
                listener.lock().expect("heard").push(record.payload.clone());
            });
            Self {
                bus: Events::with_config(store.config().clone()),
                dispatcher: EventDispatcher::new(store.clone(), Some(observer)).0,
                store,
                heard,
                fired: RefCell::default(),
                failing: RefCell::default(),
                acks_fail: Cell::new(false),
            }
        }

        fn emit(&self, payload: &str) {
            self.bus.emit("test.items.created", payload).expect("emit");
        }

        fn fail(&self, trigger: &'static str, with: impl Fn() -> Error + 'static) {
            self.failing.borrow_mut().insert(trigger, Box::new(with));
        }

        fn mend(&self, trigger: &str) {
            self.failing.borrow_mut().remove(trigger);
        }

        fn pass(&self, now: Instant) -> Duration {
            self.dispatcher.dispatch(
                now,
                |trigger, event| {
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
                |seq| {
                    if self.acks_fail.get() {
                        return Err(adi_config::Error::Io(ErrorKind::StorageFull.into()).into());
                    }
                    self.bus.ack(SUBSCRIBER, seq)
                },
            )
        }

        /// The payload of each event that is not acked yet.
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

    const SECOND: Duration = Duration::from_secs(1);

    /// A full disk says nothing about the trigger it stopped, so the event waits for that one. The
    /// others, and whoever is listening in, still get it once.
    #[test]
    fn an_event_waits_for_a_trigger_that_a_full_disk_stopped() {
        let rig = Rig::new("held", &["backup", "notify", "sync"]);
        rig.emit("e1");
        rig.emit("e2");
        rig.fail("notify", disk_full);

        let start = Instant::now();
        for seconds in 0..3 {
            rig.pass(start + SECOND * seconds);
            assert_eq!(rig.waiting(), ["e1", "e2"]);
            assert_eq!(rig.heard(), ["e1"]);
            assert_eq!(*rig.fired.borrow(), ["backup e1", "sync e1"]);
        }

        rig.mend("notify");
        rig.fired.take();
        rig.pass(start + SECOND * 3);
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.heard(), ["e1", "e2"]);
        assert_eq!(
            *rig.fired.borrow(),
            ["notify e1", "backup e2", "notify e2", "sync e2"]
        );
    }

    /// What is wrong with the trigger itself will be wrong the next time too. The event does not
    /// wait for it, and does not come back to it while it waits for another.
    #[test]
    fn an_event_does_not_wait_for_a_trigger_that_is_broken() {
        let rig = Rig::new("broken-trigger", &["broken", "notify"]);
        let now = Instant::now();
        for kind in [ErrorKind::NotFound, ErrorKind::PermissionDenied] {
            rig.fail("broken", move || Error::Io(kind.into()));
            rig.emit("e1");
            rig.pass(now);
            assert!(rig.waiting().is_empty(), "{kind}");
        }

        rig.fail("notify", disk_full);
        rig.emit("e2");
        rig.pass(now);
        assert_eq!(rig.waiting(), ["e2"]);
        rig.mend("broken");
        rig.mend("notify");
        rig.pass(now);
        assert_eq!(*rig.fired.borrow(), ["notify e1", "notify e1", "notify e2"]);
    }

    /// A disk that stays full does not hold up for good what is behind the event, least of all what
    /// has no use for the trigger.
    #[test]
    fn an_event_is_given_up_in_the_end_and_the_ones_behind_it_get_their_turn() {
        let rig = Rig::new("given-up", &["notify"]);
        save_event_trigger(&rig.store, "audit", "true", &["test.other.*"]);
        rig.emit("e1");
        rig.bus.emit("test.other.created", "other").expect("emit");
        rig.emit("e2");
        rig.fail("notify", disk_full);

        let start = Instant::now();
        let almost = HOLD_FOR.saturating_sub(SECOND);
        rig.pass(start);
        rig.pass(start + almost);
        assert_eq!(rig.waiting(), ["e1", "other", "e2"]);
        rig.pass(start + HOLD_FOR);
        assert_eq!(rig.waiting(), ["e2"]);

        // Which has as long to wait as the first one had.
        rig.pass(start + HOLD_FOR + almost);
        assert_eq!(rig.waiting(), ["e2"]);
        rig.mend("notify");
        rig.pass(start + HOLD_FOR * 2);
        assert_eq!(*rig.fired.borrow(), ["audit other", "notify e2"]);
        assert_eq!(rig.heard(), ["e1", "other", "e2"]);
    }

    /// The disk that has no room for a payload may have none for the cursor either, and then the
    /// same event comes up again with nothing left to do about it.
    #[test]
    fn an_event_whose_ack_fails_is_not_delivered_again() {
        let rig = Rig::new("unacked", &["notify"]);
        rig.emit("e1");
        rig.emit("e2");
        rig.acks_fail.set(true);
        let now = Instant::now();
        for _ in 0..3 {
            rig.pass(now);
            assert_eq!(rig.heard(), ["e1"]);
            assert_eq!(*rig.fired.borrow(), ["notify e1"]);
        }

        rig.acks_fail.set(false);
        rig.pass(now);
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.heard(), ["e1", "e2"]);
        assert_eq!(*rig.fired.borrow(), ["notify e1", "notify e2"]);
    }

    /// Giving an event up is for the good of the ones behind it. They gain nothing by it while the
    /// cursor cannot be moved.
    #[test]
    fn an_event_is_not_given_up_while_its_ack_fails() {
        let rig = Rig::new("unacked-held", &["notify"]);
        rig.emit("e1");
        rig.fail("notify", disk_full);
        rig.acks_fail.set(true);
        let start = Instant::now();
        for held_for in [Duration::ZERO, HOLD_FOR, HOLD_FOR * 2] {
            rig.pass(start + held_for);
        }

        rig.mend("notify");
        rig.acks_fail.set(false);
        rig.pass(start + HOLD_FOR * 3);
        assert!(rig.waiting().is_empty());
        assert_eq!(*rig.fired.borrow(), ["notify e1"]);
    }

    /// On a full disk it has been the log line about a failure that panicked, so a pass can end
    /// anywhere.
    #[test]
    fn a_pass_that_panics_is_taken_up_where_it_ended() {
        let rig = Rig::new("panic", &["backup", "notify"]);
        rig.emit("e1");
        rig.fail("notify", || panic!("failed printing to stderr"));
        let now = Instant::now();
        catch_unwind(AssertUnwindSafe(|| rig.pass(now))).expect_err("the pass should panic");

        rig.mend("notify");
        rig.pass(now);
        assert!(rig.waiting().is_empty());
        assert_eq!(rig.heard(), ["e1"]);
        assert_eq!(*rig.fired.borrow(), ["backup e1", "notify e1"]);
    }

    #[test]
    fn a_held_event_is_tried_less_often_the_longer_it_waits() {
        let rig = Rig::new("pause", &["notify"]);
        rig.emit("e1");
        rig.fail("notify", disk_full);
        let start = Instant::now();
        for (held_for, pause) in [(0, 1), (1, 1), (7, 7), (30, 30), (300, 30)] {
            assert_eq!(rig.pass(start + SECOND * held_for), SECOND * pause);
        }
        rig.mend("notify");
        assert_eq!(rig.pass(start + SECOND * 330), TICK);
    }

    /// What this thread logs while `f` runs: each line's level, message and fields.
    fn logged(f: impl FnOnce()) -> Vec<String> {
        struct Line(String);
        impl tracing::field::Visit for Line {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                use std::fmt::Write as _;
                let _ = write!(self.0, " {}={value:?}", field.name());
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

        // A second dispatcher, which hears nothing. With only one registered, `tracing` settles
        // whether a line is wanted by asking the thread that reaches it first, so a test on
        // another thread, with no subscriber, could switch the line off for this one too.
        let _second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::new());
        let lines = Arc::new(Mutex::new(Vec::new()));
        tracing::subscriber::with_default(Lines(Arc::clone(&lines)), f);
        lines.lock().expect("lines").clone()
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
            let start = Instant::now();
            let mut lines = logged(|| {
                for seconds in 0..5 {
                    rig.pass(start + SECOND * seconds);
                }
                if outcome == "delivered" {
                    rig.mend("notify");
                    rig.mend("sync");
                }
                rig.pass(start + HOLD_FOR);
            });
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
